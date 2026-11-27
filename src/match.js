const fs = require('fs');
const path = require('path');
const axios = require('axios');
const logger = require('./logger');

const DEFAULT_MODULE_TIMEOUT_MS = 5000;
const MIN_MODULE_TIMEOUT_MS = 100;
const MAX_MODULE_TIMEOUT_MS = 30000;

/**
 * Resolve the per-module timeout (in milliseconds).
 *
 * axios defaults to `timeout: 0` (wait forever) and a single dead or slow
 * third-party source used to block the whole lookup chain for minutes: we
 * observed one source hanging for 61s before ECONNRESET, which made the API
 * caller (20s budget) give up and fall back to the official 45s preview.
 *
 * This is read lazily on every call so a value loaded later (for example by
 * `dotenv.config()` after this module was required) still takes effect.
 * It is also the per-request axios timeout used by the modules AND the hard
 * wall-clock timeout in callModuleWithTimeout() (which also covers modules
 * without axios, e.g. unm, backed by @unblockneteasemusic/server).
 *
 * Read from the UNBLOCK_MODULE_TIMEOUT_MS environment variable, clamped to
 * [100, 30000] ms; invalid/empty values fall back to the default.
 *
 * @returns {number} timeout in milliseconds
 */
function getUnblockModuleTimeoutMs() {
  const raw = Number(process.env.UNBLOCK_MODULE_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_MODULE_TIMEOUT_MS;
  }
  return Math.min(Math.max(raw, MIN_MODULE_TIMEOUT_MS), MAX_MODULE_TIMEOUT_MS);
}

/**
 * Backwards-compatible snapshot of the timeout (read once at require time).
 * Prefer getUnblockModuleTimeoutMs() when the value may come from .env.
 */
const UNBLOCK_MODULE_TIMEOUT_MS = getUnblockModuleTimeoutMs();

// 获取modules目录下的所有模块
const modulesDir = path.join(__dirname, '../modules');
let availableModules = [];

// 缓存已加载的模块
const moduleCache = {};

// 动态加载modules目录下的所有js模块
if (fs.existsSync(modulesDir)) {
  const files = fs.readdirSync(modulesDir);
  availableModules = files
    .filter(file => file.endsWith('.js'))
    .map(file => file.replace('.js', ''));
}

/**
 * 模块优先级（数字越小越先跑）。
 *
 * 自动模式是**串行** await 的：前一个模块拿不到才轮到下一个，每个模块各有
 * 5 秒预算。原来的顺序就是目录里的字母序，`unm` 排最后 —— 它内部并发跑
 * bodian/kuwo（实测 300~700ms 命中），却要等前面 6 个模块把时间耗完才轮到，
 * 冷门/会员曲于是要 11 秒以上才给结论。
 *
 * 把 unm 提到最前，命中率最高的源先试；其余保持字母序，避免改变原有行为。
 */
const MODULE_PRIORITY = ['unm', 'gdmusic', 'byfuns', 'ddyr', 'msls', 'oi', 'qijieya'];

function moduleRank(name) {
  const i = MODULE_PRIORITY.indexOf(name);
  return i === -1 ? MODULE_PRIORITY.length + 1 : i;
}

availableModules.sort((a, b) => moduleRank(a) - moduleRank(b));

/**
 * 返回可加载的模块名（按目录/优先级顺序，副本）
 * @returns {string[]}
 */
function getAvailableModules() {
  return [...availableModules];
}

/**
 * `unm` 模块内部的真实音源平台（对应 @unblockneteasemusic/server 的
 * providers）。模块名（byfuns/gdmusic/…）只说明「哪个聚合服务」，这里才是
 * 「从哪个平台的曲库取直链」——前端的选择框和 ?platform= 参数都以此为准。
 *
 * note 是实测备注，会随 /inner/modules 一起下发，避免用户误以为选了就一定
 * 能出链（QQ/酷狗/咪咕受上游登录态限制，部分曲目返回空 vkey 或 30020）。
 */
const MUSIC_PLATFORMS = [
  { id: 'bodian', name: '网易云（bodian）', note: '默认首选，出链最稳' },
  { id: 'kuwo', name: '酷我音乐', note: '出链稳定，VIP 曲覆盖好' },
  { id: 'qq', name: 'QQ 音乐', note: '部分曲目需上游登录态，可能为空' },
  { id: 'kugou', name: '酷狗音乐', note: '会员曲常返回 30020' },
  { id: 'migu', name: '咪咕音乐', note: '部分曲目可用' },
  { id: 'pyncmd', name: 'pyncmd', note: '第三方网易云代理' },
  { id: 'joox', name: 'JOOX', note: '东南亚曲库' },
  { id: 'bilibili', name: '哔哩哔哩（音频）', note: 'MV / 翻唱资源' },
  { id: 'bilivideo', name: 'B 站视频音轨', note: 'B 站视频源' },
  { id: 'youtube', name: 'YouTube', note: '需要外网可达' },
  { id: 'youtubedl', name: 'youtube-dl', note: '需要本机安装 youtube-dl' },
  { id: 'ytdlp', name: 'yt-dlp', note: '需要本机安装 yt-dlp' },
];

const PLATFORM_IDS = MUSIC_PLATFORMS.map((p) => p.id);

/**
 * 平台元数据（副本），供 /inner/modules 下发给前端。
 * @returns {Array<{id:string,name:string,note:string}>}
 */
function getMusicPlatforms() {
  return MUSIC_PLATFORMS.map((p) => ({ ...p }));
}

/**
 * 归一化 ?platform=：支持 "qq" / "qq,kugou" / ["qq","kugou"]。
 * 未知名字直接丢弃（交给下面校验），空值返回 null 表示「用默认平台列表」。
 * @param {string|string[]|null|undefined} platform
 * @returns {string[]|null}
 */
function normalizePlatform(platform) {
  if (Array.isArray(platform)) {
    const list = platform.map((p) => String(p).trim().toLowerCase()).filter(Boolean);
    return list.length ? [...new Set(list)] : null;
  }
  if (typeof platform === 'string') {
    const list = platform
      .split(',')
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    return list.length ? [...new Set(list)] : null;
  }
  return null;
}

/**
 * 加载模块（带缓存）
 * @param {string} moduleName - 模块名称
 * @returns {Function|null} 模块函数或null
 */
function loadModule(moduleName) {
  // 如果已经缓存，直接返回
  if (moduleCache[moduleName]) {
    return moduleCache[moduleName];
  }

  const modulePath = path.join(__dirname, `../modules/${moduleName}.js`);
  if (!fs.existsSync(modulePath)) {
    return null;
  }

  try {
    const module = require(modulePath);
    // 支持两种导出方式：
    // 1. 直接导出函数: module.exports = function
    // 2. 对象导出: module.exports = { funcName: function }
    let moduleFunc = null;

    if (typeof module === 'function') {
      // 直接导出函数
      moduleFunc = module;
    } else if (typeof module === 'object' && module !== null) {
      // 对象导出，尝试提取函数
      // 优先查找与模块名同名的函数
      if (typeof module[moduleName] === 'function') {
        moduleFunc = module[moduleName];
      } else {
        // 如果没有同名函数，查找第一个函数
        for (const key of Object.keys(module)) {
          if (typeof module[key] === 'function') {
            moduleFunc = module[key];
            break;
          }
        }
      }
    }
    // 缓存提取的函数
    if (moduleFunc) {
      moduleCache[moduleName] = moduleFunc;
      return moduleFunc;
    }
    logger.error(`Module ${moduleName} does not export a valid function`);
    return null;
  } catch (error) {
    logger.error(`Failed to load module ${moduleName}: ${(error && error.message) || error}`);
    return null;
  }
}

/**
 * Call one module and resolve to its URL, or to null on failure/timeout.
 *
 * Never rejects: a broken, throwing or hanging module must not take down the
 * whole lookup. Two independent guards keep the latency bounded:
 *  - a hard wall-clock timeout (also covers modules without axios);
 *  - an AbortSignal so the caller can cancel requests of modules it no longer
 *    needs (a winner was found, or the whole lookup is over).
 *
 * The timer is unref'd so an abandoned module never keeps the Node.js process
 * alive after the lookup has already returned.
 *
 * @param {string} moduleName - module name, only used for logging
 * @param {Function} moduleFunc - the module function
 * @param {string} id - NeteaseCloudMusic song id
 * @param {AbortSignal} [signal] - aborts the underlying request
 * @param {string[]|null} [platform] - 仅 unm 使用：指定底层平台，如 ['qq']
 * @returns {Promise<string|null>} music URL or null
 */
function callModuleWithTimeout(moduleName, moduleFunc, id, signal, platform) {
  const timeoutMs = getUnblockModuleTimeoutMs();
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      logger.error(`Unblock module ${moduleName} timed out after ${timeoutMs}ms`);
      resolve(null);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  const callPromise = Promise.resolve()
    .then(() => moduleFunc(id, { signal, platform }))
    .then((url) => (url && url !== null ? url : null))
    .catch((error) => {
      // Aborted requests are expected (another source won); do not log them.
      if (!signal || !signal.aborted) {
        logger.error(`Error from ${moduleName}: ${(error && error.message) || error}`);
      }
      return null;
    });

  return Promise.race([callPromise, timeoutPromise]).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
  });
}

/**
 * 指定平台失败时的提示：把「为什么取不到」说清楚，而不是一句笼统的 500。
 * @param {string[]} platforms
 * @param {string} source
 * @returns {string}
 */
function buildPlatformFailureMessage(platforms, source) {
  const notes = [];
  const hasQqCookie = Boolean(process.env.QQ_COOKIE || process.env.NEW_QQ_COOKIE);
  if (platforms.includes('qq') && !hasQqCookie) {
    notes.push('qq 需要在环境中配置 QQ_COOKIE（QQ 音乐网页版 cookie）');
  }
  if (platforms.includes('kugou')) {
    notes.push('kugou 上游 trackercdn 接口目前普遍返回 30020');
  }
  if (notes.length === 0) {
    notes.push('该平台暂无可用直链，可改用 platform=kuwo 或 platform=bodian');
  }
  return `No available source found from ${source} (platform: ${platforms.join(', ')}); ${notes.join('；')}`;
}

/**
 * 匹配歌曲ID并返回可用的音乐URL
 * @param {string} id - 网易云音乐歌曲ID
 * @param {string} source - 指定的音源模块名称（可选）
 * @param {string|string[]} platform - 底层平台（仅 unm 支持，如 'qq' / ['qq','kugou']）
 * @returns {Object} 包含code、message和data的对象
 */
async function matchID(id, source = null, platform = null) {
  if (!id) {
    return {
      code: 400,
      message: 'Missing id parameter',
      data: null
    };
  }

  // ?platform= 只对 unm 有意义：其他聚合模块内部没有平台概念，硬塞会得到
  // 「任意平台」的结果，反而误导调用方。因此这里显式收窄 / 报错。
  const wantedPlatforms = normalizePlatform(platform);
  if (wantedPlatforms) {
    const unknown = wantedPlatforms.filter((name) => !PLATFORM_IDS.includes(name));
    if (unknown.length) {
      return {
        code: 400,
        message: `Unknown platform: ${unknown.join(', ')} (available: ${PLATFORM_IDS.join(', ')})`,
        data: null
      };
    }
    if (source && source !== 'unm') {
      return {
        code: 400,
        message: `platform only applies to the unm module, not ${source}`,
        data: null
      };
    }
    if (!source) {
      // 指定平台却没有指定模块 → 等价于「用 unm 的指定平台」
      source = 'unm';
    }
  }

  // 如果指定了特定音源
  if (source) {
    // Only allow names discovered in modules/ (also prevents path traversal
    // such as `source=../index`).
    if (!availableModules.includes(source)) {
      return {
        code: 404,
        message: `Module ${source} not found`,
        data: null
      };
    }

    const moduleFunc = loadModule(source);
    if (typeof moduleFunc !== 'function') {
      return {
        code: 404,
        message: `Module ${source} not found`,
        data: null
      };
    }

    const controller = new AbortController();
    try {
      const url = await callModuleWithTimeout(
        source,
        moduleFunc,
        id,
        controller.signal,
        wantedPlatforms
      );

      if (url) {
        const data = {
          url: url,
          source: source
        };
        if (wantedPlatforms) {
          data.platform = wantedPlatforms;
        }
        return {
          code: 200,
          message: 'success',
          data
        };
      }

      return {
        code: 500,
        message: wantedPlatforms
          ? buildPlatformFailureMessage(wantedPlatforms, source)
          : `No available source found from ${source}`,
        data: null
      };
    } finally {
      controller.abort();
    }
  }

  // Start every module at the same time (at most one HTTP request per module),
  // then return the first successful URL in the original directory (priority)
  // order. A slow source still occupies the priority slot, but the total lookup
  // latency is bounded by the per-module timeout instead of the sum of all
  // module latencies. Losers are aborted as soon as a winner is chosen.
  const pending = availableModules.map((moduleName) => {
    const moduleFunc = loadModule(moduleName);
    if (typeof moduleFunc !== 'function') {
      return null;
    }
    const controller = new AbortController();
    return {
      moduleName,
      controller,
      promise: callModuleWithTimeout(moduleName, moduleFunc, id, controller.signal)
    };
  });

  try {
    for (const entry of pending) {
      if (!entry) {
        continue;
      }
      const url = await entry.promise;
      if (url) {
        return {
          code: 200,
          message: 'success',
          data: {
            url: url,
            source: entry.moduleName
          }
        };
      }
    }
  } finally {
    // The lookup is over (success or not): cancel whatever is still in flight.
    for (const entry of pending) {
      if (entry && !entry.controller.signal.aborted) {
        entry.controller.abort();
      }
    }
  }

  // 所有模块都失败
  return {
    code: 500,
    message: 'No available source found',
    data: null
  };
}

module.exports = {
  matchID,
  getUnblockModuleTimeoutMs,
  getAvailableModules,
  getMusicPlatforms,
  normalizePlatform,
  UNBLOCK_MODULE_TIMEOUT_MS,
  DEFAULT_MODULE_TIMEOUT_MS
};
