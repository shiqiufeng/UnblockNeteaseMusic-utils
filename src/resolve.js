const axios = require('axios');
const logger = require('./logger');

const RESOLVE_TIMEOUT_MS = 8000;
// 搜索 + 取链的总预算；超过就换下一个源，避免某个源卡住拖死整个请求
const SOURCE_TIMEOUT_MS = 6000;
const SEARCH_TIMEOUT_MS = 6000;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

// QQ 音乐 vkey 接口必须带 origin/referer 到 y.qq.com
const QQ_HEADERS = {
  ...HEADERS,
  Origin: 'https://y.qq.com',
  Referer: 'https://y.qq.com/',
};

const KUWO_SEARCH_HEADERS = {
  ...HEADERS,
  Referer: 'http://www.kuwo.cn/',
};

/**
 * 出链的第三方源，顺序即尝试优先级。
 *
 * bodian 走 bd-api.kuwo.cn（酷我开放接口，320k mp3 / 2000k flac），
 * kuwo 走 mobi.kuwo.cn；两者曲库同源，bodian 的码率更高，所以排前面。
 */
const TRACK_SOURCES = ['bodian', 'kuwo'];

// QQ 直链（vkey）仅作最后兜底，需要 QQ_COOKIE
const SUPPORTED_SOURCES = ['qq'];

// 纯函数（归一化 / 打分 / 挑最佳匹配）放在零依赖模块里，
// 这样 CI 在没执行 npm install 时也能跑单元测试。
const {
  normalizeText,
  normalizeArtist,
  stripVersionSuffix,
  splitArtists,
  scoreCandidate,
  pickBestTrack,
  buildTrackInfo,
  ACCEPT_THRESHOLD,
} = require('./resolve-parse');

// ---------------------------------------------------------------------------
// 酷我搜索（第三方源的入口）
// ---------------------------------------------------------------------------

/**
 * 用酷我综合搜索查候选曲目。
 *
 * 用 `rformat=json&searchapi=6&mobi=1` 这组参数时返回的是**合法 JSON**，
 * 可以直接 axios 解析；换成不带 searchapi 的老参数才会返回单引号 JS 字面量。
 *
 * @param {string} keyword
 * @returns {Promise<Array<{rid: string, name: string, artist: string, duration: number, album: string}>>}
 */
async function searchKuwoCandidates(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) {
    return [];
  }
  const url =
    'http://search.kuwo.cn/r.s?&correct=1&vipver=1&stype=comprehensive&encoding=utf8' +
    '&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=' +
    encodeURIComponent(kw);

  const hosts = ['http://search.kuwo.cn', 'https://search.kuwo.cn'];
  for (const host of hosts) {
    try {
      const response = await axios.get(host + url.slice(url.indexOf('/r.s')), {
        headers: KUWO_SEARCH_HEADERS,
        timeout: SEARCH_TIMEOUT_MS,
        responseType: 'text',
        transformResponse: [(data) => data],
      });
      const payload = JSON.parse(String(response.data || '{}'));
      const musicPage =
        (payload.content && payload.content[1] && payload.content[1].musicpage) || null;
      const list = (musicPage && musicPage.abslist) || [];
      return list.map((item) => ({
        rid: String(item.MUSICRID || '').replace(/^MUSIC_/i, ''),
        name: String(item.SONGNAME || item.NAME || ''),
        artist: String(item.ARTIST || ''),
        duration: Number(item.DURATION || 0) * 1000,
        album: String(item.ALBUM || ''),
      })).filter((item) => item.rid && item.name);
    } catch (error) {
      logger.error(
        `kuwo candidate search failed (${host}): ${(error && error.message) || error}`
      );
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// provider track：rid -> 直链
// ---------------------------------------------------------------------------

/** 惰性加载 provider：某个源缺依赖时不至于让整个模块加载失败。 */
function loadProvider(name) {
  try {
    return require(`@unblockneteasemusic/server/src/provider/${name}`);
  } catch (error) {
    logger.error(`provider ${name} unavailable: ${(error && error.message) || error}`);
    return null;
  }
}

/** 给 Promise 套超时，超时返回 null 而不是抛错。 */
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      logger.error(`${label} timed out after ${ms}ms`);
      resolve(null);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([
    Promise.resolve(promise).catch((error) => {
      logger.error(`${label} failed: ${(error && error.message) || error}`);
      return null;
    }),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 按元数据从第三方曲库取直链。
 *
 * 流程：自己搜酷我 → 自己严格匹配（阈值 60）→ 用 provider 的 track(rid) 取链。
 * 全程**不需要网易 ID，也不需要 QQ / 任何登录态**。
 *
 * @param {{keyword?: string, name?: string, artists?: any, duration?: number}} options
 * @returns {Promise<{url: string, source: string, matched: object} | null>}
 */
async function resolveByMeta(options = {}) {
  const info = buildTrackInfo(options);
  if (!info.name && !info.keyword) {
    return null;
  }

  const candidates = await searchKuwoCandidates(info.keyword || info.name);
  if (candidates.length === 0) {
    logger.error(`no kuwo candidate for "${info.keyword}"`);
    return null;
  }

  const matched = pickBestTrack(candidates, info);
  if (!matched) {
    logger.error(
      `no confident match for "${info.keyword}" ` +
        `(${candidates.length} candidates, all below threshold ${ACCEPT_THRESHOLD})`
    );
    return null;
  }

  for (const sourceName of TRACK_SOURCES) {
    const provider = loadProvider(sourceName);
    if (!provider || typeof provider.track !== 'function') {
      continue;
    }
    const startedAt = Date.now();
    const url = await withTimeout(
      provider.track(matched.rid),
      SOURCE_TIMEOUT_MS,
      `provider ${sourceName} track`
    );
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      logger.info(
        `resolved "${matched.name}" by ${sourceName}: ${url.slice(0, 70)} ` +
          `(${Date.now() - startedAt}ms, score ${matched.score})`
      );
      return { url, source: sourceName, matched };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// QQ vkey（仅兜底）
// ---------------------------------------------------------------------------

/**
 * QQ 音乐 songmid → 直链（vkey 接口，需要登录态）。
 *
 * @param {string} songmid
 * @param {string} [mediaMid] 留空则用 songmid
 * @param {string} [uin] QQ 号
 * @returns {Promise<{url: string, quality: string, bitrate: number|null, format: string} | null>}
 */
async function resolveQQ(songmid, mediaMid, uin) {
  const mid = String(songmid || '').trim();
  if (!mid) {
    return null;
  }
  const media = String(mediaMid || mid).trim();
  const filename = `M500${mid}${media}.mp3`;

  const data = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid: String(Math.floor(Math.random() * 10000000)),
        loginflag: 1,
        filename: [filename],
        songmid: [mid],
        songtype: [0],
        uin: String(uin || '0'),
        platform: '20',
      },
    },
  };

  try {
    const response = await axios.get(
      'https://u.y.qq.com/cgi-bin/musicu.fcg?data=' + encodeURIComponent(JSON.stringify(data)),
      { headers: QQ_HEADERS, timeout: RESOLVE_TIMEOUT_MS }
    );
    const payload = response.data || {};
    const body = (payload.req_0 && payload.req_0.data) || {};
    const info = (body.midurlinfo && body.midurlinfo[0]) || {};
    const purl = String(info.purl || '').trim();

    if (!purl) {
      logger.error(
        `qq resolve returned empty purl for ${mid}: ` +
          `retcode=${body.retcode || 'n/a'} msg=${body.msg || 'n/a'}`
      );
      return null;
    }

    let url = purl;
    if (!/^https?:\/\//i.test(purl)) {
      const sip = (body.sip && body.sip[0]) || 'https://dl.stream.qqmusic.qq.com/';
      url = sip.replace(/\/?$/, '/') + purl.replace(/^\//, '');
    }

    return { url, quality: 'full', bitrate: 128, format: 'mp3' };
  } catch (error) {
    logger.error(`qq resolve failed for ${mid}: ${(error && error.message) || error}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 按来源解析可播放直链。
 *
 * 主链路是「元数据 → 第三方曲库」：QQ / 网易只用来**搜到这首歌**，
 * 音频一律从 bodian / kuwo 取，因此不需要 QQ 登录态，也不受会员限制。
 * QQ 的 sourceId 只在第三方全部未命中时作为最后的兜底（需 QQ_COOKIE）。
 *
 * @param {string} source 搜索来源（qq / netease），只影响兜底分支
 * @param {string} id 该平台的歌曲 id（可空）
 * @param {object} [options] 元数据：name / artists / duration / keyword / mediaId / uin
 * @returns {Promise<{ok: boolean, url?: string, source?: string, quality?: string, bitrate?: number|null, format?: string, matched?: object, message?: string}>}
 */
async function resolveBySource(source, id, options = {}) {
  const name = String(source || '').trim().toLowerCase();
  if (!name) {
    return { ok: false, message: 'Missing source parameter' };
  }

  // 1) 优先按元数据去第三方曲库取链
  const meta = await resolveByMeta({
    keyword: options.keyword,
    name: options.name,
    artists: options.artists,
    duration: options.duration,
  });
  if (meta) {
    return {
      ok: true,
      url: meta.url,
      source: meta.source,
      // 第三方源给的是完整音频（实测 4~13MB）
      quality: 'full',
      bitrate: null,
      format: 'mp3',
      matched: {
        rid: meta.matched.rid,
        name: meta.matched.name,
        artist: meta.matched.artist,
        score: meta.matched.score,
      },
    };
  }

  // 2) 第三方都没命中时才考虑 QQ 直链兜底
  if (name === 'qq' && id) {
    const uin = options.uin || (process.env.QQ_UIN || '').trim() || null;
    const resolved = await resolveQQ(id, options.mediaId, uin);
    if (resolved) {
      return {
        ok: true,
        url: resolved.url,
        source: 'qq',
        quality: resolved.quality,
        bitrate: resolved.bitrate,
        format: resolved.format,
      };
    }
    const hasCookie = Boolean(process.env.QQ_COOKIE || process.env.NEW_QQ_COOKIE);
    return {
      ok: false,
      message: hasCookie
        ? `第三方曲库（${TRACK_SOURCES.join('/')}）没找到这首歌，QQ 直链也未取到（songmid ${id}）`
        : `第三方曲库（${TRACK_SOURCES.join('/')}）没找到这首歌，QQ 直链兜底需要 QQ_COOKIE。` +
          `请确认歌名与歌手准确。`,
    };
  }

  return {
    ok: false,
    message: `第三方曲库（${TRACK_SOURCES.join('/')}）没找到这首歌，请确认歌名与歌手准确`,
  };
}

module.exports = {
  resolveBySource,
  resolveByMeta,
  resolveQQ,
  buildTrackInfo,
  searchKuwoCandidates,
  pickBestTrack,
  scoreCandidate,
  normalizeText,
  normalizeArtist,
  stripVersionSuffix,
  splitArtists,
  TRACK_SOURCES,
  SUPPORTED_SOURCES,
  ACCEPT_THRESHOLD,
  RESOLVE_TIMEOUT_MS,
  SOURCE_TIMEOUT_MS,
};
