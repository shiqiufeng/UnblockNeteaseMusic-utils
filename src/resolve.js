const axios = require('axios');
const logger = require('./logger');

const RESOLVE_TIMEOUT_MS = 8000;

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Referer: 'http://www.kuwo.cn/',
};

// 非网易源：这些曲库里没有网易 ID，只能按各自平台的 id 直接换直链。
// 目前实测可用的是酷我（周杰伦等网易无版权歌曲的主要来源）。
const SUPPORTED_SOURCES = ['kuwo'];

// mobi 接口要求 okhttp UA，换别的会被拒
const MOBI_HEADERS = { 'User-Agent': 'okhttp/3.10.0' };

// 酷我客户端参数（UNM 一直在用的那套），corp/source 不对会拿不到链接
const MOBI_TEMPLATE =
  'user=0&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk' +
  '&p2p=1&type=convert_url2&sig=0&format=';

/**
 * 复用 UNM SDK 自带的三重 DES 实现，把 mobi 的查询串加密成 base64。
 * 拿不到时返回 null，由调用方降级到 anti.s（只有试听片段）。
 * @returns {{encryptQuery: (query: string) => string} | null}
 */
function loadKuwoCipher() {
  try {
    // 兼容两种导出方式：直接 require kwDES，或经 crypto.kuwoapi 暴露
    const direct = require('@unblockneteasemusic/server/src/kwDES');
    if (direct && typeof direct.encryptQuery === 'function') {
      return direct;
    }
  } catch (error) {
    // 继续尝试下一路径
  }
  try {
    const crypto = require('@unblockneteasemusic/server/src/crypto');
    if (crypto && crypto.kuwoapi && typeof crypto.kuwoapi.encryptQuery === 'function') {
      return crypto.kuwoapi;
    }
  } catch (error) {
    // 两种都不可用时降级
  }
  return null;
}

function normalizeKuwoId(raw) {
  return String(raw || '')
    .trim()
    .replace(/^MUSIC_/i, '');
}

async function fetchText(url, headers, timeout) {
  const response = await axios.get(url, {
    headers,
    timeout,
    responseType: 'text',
    transformResponse: [(data) => data],
  });
  return String(response.data || '').trim();
}

// 低于这个码率基本可以认定是「试听片段」而不是整首歌。
// 实测酷我对海外 IP 会返回 bitrate=6（约 3~16 秒），国内/香港返回 128 或 2000。
const PREVIEW_BITRATE_THRESHOLD = 32;

/**
 * 解析 mobi 的 key=value 响应。
 * 形如 `format=mp3\nbitrate=128\nurl=http://...mp3?bitrate$128...`
 * @param {string} body
 * @returns {{url: string, bitrate: number|null, format: string} | null}
 */
function parseMobiBody(body) {
  const urlMatch = body.match(/url=(https?:\/\/[^\s]+)/);
  if (!urlMatch) {
    return null;
  }
  const bitrateMatch = body.match(/bitrate=(\d+)/);
  const formatMatch = body.match(/format=(\w+)/);
  return {
    url: urlMatch[1],
    bitrate: bitrateMatch ? Number(bitrateMatch[1]) : null,
    format: formatMatch ? formatMatch[1] : 'mp3',
  };
}

/**
 * mobi 路径：返回完整音频，是 UNM kuwo provider 实际在用的接口。
 *
 * 先要 `flac|mp3`（无损优先），失败或明显降级再单独要 `mp3`。
 * 这里必须校验码率：实测同一个 rid 在酷我香港节点返回 bitrate=2000 的
 * 55MB FLAC，在美东节点却返回 bitrate=6 的十几 KB 片段 —— 不校验就会
 * 把 3 秒试听当成整首播给用户。
 *
 * @param {string} id 酷我 rid（纯数字）
 * @returns {Promise<{url: string, quality: 'full'|'preview', bitrate: number|null, format: string} | null>}
 */
async function resolveKuwoFull(id) {
  const cipher = loadKuwoCipher();
  if (!cipher) {
    logger.error('kuwo cipher unavailable, falling back to preview');
    return null;
  }

  const attempts = ['flac|mp3', 'mp3'];
  let best = null;

  for (const formats of attempts) {
    try {
      const query = MOBI_TEMPLATE + formats + '&rid=' + id;
      const body = await fetchText(
        'http://mobi.kuwo.cn/mobi.s?f=kuwo&q=' + cipher.encryptQuery(query),
        MOBI_HEADERS,
        RESOLVE_TIMEOUT_MS
      );
      const parsed = parseMobiBody(body);
      if (!parsed) {
        logger.error(`kuwo mobi returned no url for ${id}: ${body.slice(0, 120)}`);
        continue;
      }

      const isPreview =
        parsed.bitrate !== null && parsed.bitrate < PREVIEW_BITRATE_THRESHOLD;
      const candidate = {
        url: parsed.url,
        quality: isPreview ? 'preview' : 'full',
        bitrate: parsed.bitrate,
        format: parsed.format,
      };

      // 拿到完整音频就可以停了；只有降级片段时继续尝试下一个 format 组合
      if (candidate.quality === 'full') {
        return candidate;
      }
      if (!best) {
        best = candidate;
      }
    } catch (error) {
      logger.error(
        `kuwo mobi failed for ${id} (${formats}): ${(error && error.message) || error}`
      );
    }
  }

  return best;
}

/**
 * anti.s 降级路径。实测对很多歌只返回 11 秒试听片段（约 180KB），
 * 所以只在 mobi 不可用时使用，并在响应里标 quality=preview 让前端提示。
 *
 * @param {string} id
 * @returns {Promise<{url: string, quality: 'preview', bitrate: null} | null>}
 */
async function resolveKuwoPreview(id) {
  const url =
    'https://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url' +
    `&rid=MUSIC_${id}`;
  try {
    const body = await fetchText(url, HEADERS, RESOLVE_TIMEOUT_MS);
    if (/^https?:\/\/\S+$/i.test(body) && /kuwo\.cn|kw-|sycdn/i.test(body)) {
      return { url: body, quality: 'preview', bitrate: null, format: 'mp3' };
    }
    logger.error(`kuwo anti.s returned non-url for ${id}: ${body.slice(0, 120)}`);
    return null;
  } catch (error) {
    logger.error(`kuwo anti.s failed for ${id}: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * 酷我 rid → 直链。优先 mobi（完整音频），失败再退 anti.s（试听片段）。
 *
 * @param {string} rid 酷我音乐 id（纯数字，可带 MUSIC_ 前缀）
 * @returns {Promise<{url: string, quality: string, bitrate: number|null} | null>}
 */
async function resolveKuwo(rid) {
  const id = normalizeKuwoId(rid);
  if (!/^\d+$/.test(id)) {
    return null;
  }

  const full = await resolveKuwoFull(id);
  if (full) {
    return full;
  }
  return resolveKuwoPreview(id);
}

/**
 * 按来源解析可播放直链。
 *
 * @param {string} source 平台名（kuwo）
 * @param {string} id 该平台的歌曲 id
 * @returns {Promise<{ok: boolean, url?: string, source?: string, quality?: string, bitrate?: number|null, message?: string}>}
 */
async function resolveBySource(source, id) {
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

  if (name === 'kuwo') {
    const resolved = await resolveKuwo(id);
    if (!resolved) {
      return {
        ok: false,
        message: `kuwo 未能取到直链（rid ${normalizeKuwoId(id)}），该曲可能需要会员或已下架`,
      };
    }
    return {
      ok: true,
      url: resolved.url,
      source: 'kuwo',
      quality: resolved.quality,
      bitrate: resolved.bitrate,
      format: resolved.format,
    };
  }

  return { ok: false, message: `Unsupported source "${name}"` };
}

module.exports = {
  resolveBySource,
  resolveKuwo,
  resolveKuwoFull,
  resolveKuwoPreview,
  normalizeKuwoId,
  SUPPORTED_SOURCES,
  RESOLVE_TIMEOUT_MS,
};
