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
 * provider 兜底源，顺序即尝试优先级。
 *
 * 注意：这两个都只是**兜底**。主路径是自己直连 mobi（见 resolveKuwoDirect）。
 * bodian 走 bd-api.kuwo.cn，码率档位更高，但它的 track() 依赖一次内部的
 * 「广告预请求」，不带预请求直接打接口会返回 **402** —— 本地偶尔能过，
 * Vercel 上必挂，所以不能当主路径。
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
// rid -> 直链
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

/** 低于这个码率判定为「试听片段」而不是完整音频。 */
const PREVIEW_BITRATE_THRESHOLD = 32;

/**
 * 无法直接播放的加密容器。
 *
 * 酷我有些曲目只给 `mflac` / `mgg`（加密 FLAC/OGG），content-type 是
 * application/octet-stream，浏览器 owner 解不开 —— 拿到也放不了，必须跳过。
 */
const ENCRYPTED_FORMATS = ['mflac', 'mgg', 'mmp4', 'm4a.enc'];

/**
 * 复用 UNM SDK 的酷我加密（三重 DES），把 mobi 查询串加密成 base64。
 * 拿不到时返回 null，由调用方跳过这条路径。
 */
function loadKuwoCipher() {
  try {
    const direct = require('@unblockneteasemusic/server/src/kwDES');
    if (direct && typeof direct.encryptQuery === 'function') {
      return direct;
    }
  } catch (error) {
    /* 继续尝试下一路径 */
  }
  try {
    const crypto = require('@unblockneteasemusic/server/src/crypto');
    if (crypto && crypto.kuwoapi && typeof crypto.kuwoapi.encryptQuery === 'function') {
      return crypto.kuwoapi;
    }
  } catch (error) {
    /* 两种都不可用时降级 */
  }
  return null;
}

/**
 * 直连 mobi 接口取直链，**并校验码率**。
 *
 * 为什么不直接用 provider 的 track()：
 * 1. `bodian` 的 track 依赖一次内部的「广告预请求」（sendAdFreeRequest），
 *    不带这个预请求直接打 bd-api 会返回 **402**。本地偶尔能过、Vercel 上必挂。
 * 2. provider 只取 url 不校验 bitrate，而酷我对**非中国大陆 IP 会降级**：
 *    同一个 rid，香港/国内给 2000k flac（几十 MB），美东只给 `bitrate=6`
 *    （16KB，约 3 秒）。不校验就会把片段当整首播出去。
 *
 * 所以这里自己请求 + 自己判码率，拿到 preview 就继续试下一个档位。
 *
 * @param {string} rid 酷我音乐 id
 * @returns {Promise<{url: string, bitrate: number|null, format: string, quality: string} | null>}
 */
async function resolveKuwoDirect(rid) {
  const id = String(rid || '').trim();
  if (!id) {
    return null;
  }
  const cipher = loadKuwoCipher();
  if (!cipher) {
    logger.error('kuwo cipher unavailable, cannot build mobi query');
    return null;
  }

  // 从高码率往下试。
  //
  // 只试 mp3：`flac|mp3` 会拿到 2000~4000k 的 FLAC，实测「起风了」有 109MB，
  // 而且部分曲目返回的是 `mflac`（加密 FLAC，content-type 是
  // application/octet-stream），浏览器根本放不了。mp3 档位稳定给
  // 128~320k 的普通 mp3，几 MB、边下边播顺畅，才是这里需要的。
  const formats = ['mp3', '128kmp3'];

  for (const format of formats) {
    const query =
      'user=0&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk' +
      '&p2p=1&type=convert_url2&sig=0&format=' + format + '&rid=' + id;
    try {
      const response = await axios.get(
        'http://mobi.kuwo.cn/mobi.s?f=kuwo&q=' + cipher.encryptQuery(query),
        {
          headers: { 'User-Agent': 'okhttp/3.10.0' },
          timeout: RESOLVE_TIMEOUT_MS,
          responseType: 'text',
          transformResponse: [(data) => data],
        }
      );
      const body = String(response.data || '').trim();
      const urlMatch = body.match(/url=(https?:\/\/[^\s]+)/);
      if (!urlMatch) {
        logger.error(`kuwo mobi (${format}) returned no url: ${body.slice(0, 100)}`);
        continue;
      }
      const bitrateMatch = body.match(/bitrate=(\d+)/);
      const bitrate = bitrateMatch ? Number(bitrateMatch[1]) : null;
      const formatMatch = body.match(/^format=(\w+)/m) || body.match(/format=(\w+)/);
      const actualFormat = formatMatch ? formatMatch[1] : 'mp3';

      if (bitrate !== null && bitrate < PREVIEW_BITRATE_THRESHOLD) {
        logger.error(
          `kuwo mobi returned preview only (bitrate=${bitrate}) for ${id}; ` +
            `this server's IP is likely rate-limited by kuwo`
        );
        continue;
      }

      // 加密容器浏览器解不开，跳过并试下一个档位
      if (ENCRYPTED_FORMATS.includes(String(actualFormat).toLowerCase())) {
        logger.error(
          `kuwo mobi returned encrypted ${actualFormat} for ${id}, not playable in browser`
        );
        continue;
      }

      return {
        url: urlMatch[1],
        bitrate,
        format: actualFormat,
        quality: 'full',
      };
    } catch (error) {
      logger.error(`kuwo mobi (${format}) failed: ${(error && error.message) || error}`);
    }
  }

  return null;
}

/**
 * provider 兜底取链（主要给 bodian 用）。
 *
 * 只在直连 mobi 失败时才走这里 —— bodian 的 320k/flac 档位更高，
 * 但它依赖内部广告预请求，跨地域不稳定，所以不能作为主路径。
 *
 * @param {string} sourceName
 * @param {string} rid
 * @returns {Promise<string | null>}
 */
async function resolveByProvider(sourceName, rid) {
  const provider = loadProvider(sourceName);
  if (!provider || typeof provider.track !== 'function') {
    return null;
  }
  const url = await withTimeout(
    provider.track(rid),
    SOURCE_TIMEOUT_MS,
    `provider ${sourceName} track`
  );
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * 按元数据从第三方曲库取直链。
 *
 * 流程：自己搜酷我 → 自己严格匹配（阈值 60）→ rid 换直链（校验码率）。
 * 全程**不需要网易 ID，也不需要 QQ / 任何登录态**。
 *
 * @param {{keyword?: string, name?: string, artists?: any, duration?: number}} options
 * @returns {Promise<{url: string, source: string, bitrate: number|null, format: string, matched: object} | null>}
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

  // 主路径：直连 mobi，自带码率校验（避免把 3 秒片段当整首）
  const startedAt = Date.now();
  const direct = await withTimeout(
    resolveKuwoDirect(matched.rid),
    SOURCE_TIMEOUT_MS,
    'kuwo mobi direct'
  );
  if (direct && direct.url) {
    logger.info(
      `resolved "${matched.name}" via kuwo mobi: ${direct.url.slice(0, 70)} ` +
        `(bitrate ${direct.bitrate}, ${Date.now() - startedAt}ms, score ${matched.score})`
    );
    return { ...direct, source: 'kuwo', matched };
  }

  // 兜底：provider（bodian 码率更高，但依赖内部预请求，跨地域可能 402）
  for (const sourceName of TRACK_SOURCES) {
    const url = await resolveByProvider(sourceName, matched.rid);
    if (url) {
      logger.info(
        `resolved "${matched.name}" by provider ${sourceName}: ${url.slice(0, 70)} ` +
          `(score ${matched.score})`
      );
      return { url, source: sourceName, bitrate: null, format: 'mp3', matched };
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
      quality: meta.quality || 'full',
      // 只有直连 mobi 才有准确码率；provider 兜底时未知
      bitrate: meta.bitrate === undefined ? null : meta.bitrate,
      format: meta.format || 'mp3',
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
  resolveKuwoDirect,
  resolveQQ,
  searchKuwoCandidates,
  buildTrackInfo,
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
