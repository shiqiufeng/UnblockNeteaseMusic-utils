const axios = require('axios');
const logger = require('./logger');

const RESOLVE_TIMEOUT_MS = 8000;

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

// 非网易源：这些曲库里没有网易 ID，只能按各自平台的 id 直接换直链。
const SUPPORTED_SOURCES = ['qq'];

/**
 * QQ 音乐 songmid → 直链。
 *
 * 走 vkey.GetVkeyServer/CgiGetVkey。需要注意三点：
 *
 * 1. **filename 的拼法**：`M500` + songmid + mediaMid + `.mp3`。
 *    mediaMid（strMediaMid）和 songmid 不一定相同 —— 例如晴天
 *    songmid=0039MnYb0qxYhV 而 media_mid=003Qui1q2u1Zho，拼错会拿到空 purl。
 * 2. **无登录态时 purl 为空**：实测未配 QQ_COOKIE 时接口返回
 *    `retcode 104009 / msg "invalidq"`，midurlinfo[].purl 是空串。
 *    这种情况下如实返回失败原因，不能假装拿到了链接。
 * 3. 拿到了相对路径（以 `/` 开头）要拼上 sip 里的域名。
 *
 * @param {string} songmid
 * @param {string} [mediaMid] 留空则用 songmid
 * @param {string} [uin] QQ 号，登录态下才有意义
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

    // purl 可能是相对路径，要拼 sip 域名
    let url = purl;
    if (!/^https?:\/\//i.test(purl)) {
      const sip = (body.sip && body.sip[0]) || 'https://dl.stream.qqmusic.qq.com/';
      url = sip.replace(/\/?$/, '/') + purl.replace(/^\//, '');
    }

    return {
      url,
      quality: 'full',
      // M500 是 128kbps mp3 的档位标识
      bitrate: 128,
      format: 'mp3',
    };
  } catch (error) {
    logger.error(`qq resolve failed for ${mid}: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * 按来源解析可播放直链。
 *
 * @param {string} source 平台名（qq）
 * @param {string} id 该平台的歌曲 id（QQ 的 songmid）
 * @param {{mediaId?: string, uin?: string}} [options]
 * @returns {Promise<{ok: boolean, url?: string, source?: string, quality?: string, bitrate?: number|null, format?: string, message?: string}>}
 */
async function resolveBySource(source, id, options = {}) {
  const name = String(source || '').trim().toLowerCase();
  if (!name) {
    return { ok: false, message: 'Missing source parameter' };
  }
  if (!SUPPORTED_SOURCES.includes(name)) {
    return {
      ok: false,
      message: `Unsupported source "${name}"; supported: ${SUPPORTED_SOURCES.join(', ')}`,
    };
  }
  if (!id) {
    return { ok: false, message: 'Missing id parameter' };
  }

  if (name === 'qq') {
    const uin = options.uin || (process.env.QQ_UIN || '').trim() || null;
    const resolved = await resolveQQ(id, options.mediaId, uin);
    if (!resolved) {
      const hasCookie = Boolean(process.env.QQ_COOKIE || process.env.NEW_QQ_COOKIE);
      return {
        ok: false,
        message: hasCookie
          ? `QQ 音乐未能取到直链（songmid ${id}），该曲可能需要会员或已下架`
          : `QQ 音乐直链需要登录态：当前未配置 QQ_COOKIE，vkey 接口返回空 purl。` +
            `在环境变量里配置 QQ_COOKIE（浏览器登录 y.qq.com 后复制完整 Cookie，` +
            `需含 uin / qqmusic_key / qqrefresh_token）后即可播放。`,
      };
    }
    return {
      ok: true,
      url: resolved.url,
      source: 'qq',
      quality: resolved.quality,
      bitrate: resolved.bitrate,
      format: resolved.format,
    };
  }

  return { ok: false, message: `Unsupported source "${name}"` };
}

module.exports = {
  resolveBySource,
  resolveQQ,
  SUPPORTED_SOURCES,
  RESOLVE_TIMEOUT_MS,
};
