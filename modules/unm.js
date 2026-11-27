const match = require('@unblockneteasemusic/server');
const logger = require('../src/logger');
const { getUnblockModuleTimeoutMs } = require('../src/match');

// NOTE: this module is backed by @unblockneteasemusic/server, which performs its
// own network requests, exposes no AbortSignal and has no configurable timeout.
// It therefore gets its own hard deadline (the same UNBLOCK_MODULE_TIMEOUT_MS as
// the other modules, unref'd so it never keeps the process alive). The SDK call
// itself cannot be cancelled; if the deadline wins, its promise is left to settle
// in the background and any late rejection is swallowed below.

/** * 通过unm音源获取音乐URL
 * @param {string} id - 网易云音乐歌曲ID
 * @param {{signal?: AbortSignal}} [options] - abort signal from src/match.js
 * @returns {string|null} 音乐URL或null
 */

// 默认平台顺序：bodian / kuwo 实测出链最稳（300~700ms 命中，VIP 曲也能出直链）；
// pyncmd / qq / kugou / migu 受上游登录态限制，可能返回空 vkey 或 30020，
// 保留在列表里不增加延迟（SDK 内部并发跑，命中即取消），等上游恢复后自动生效。
const DEFAULT_PLATFORMS = ['bodian', 'kuwo', 'pyncmd', 'qq', 'kugou', 'migu'];

/**
 * 把 options.platform 归一化成 SDK 要的数组。
 * 支持 'qq' / 'qq,kugou' / ['qq','kugou']；为空时回落到默认平台列表。
 * @param {string|string[]|undefined} platform
 * @returns {string[]}
 */
function resolvePlatforms(platform) {
    const raw = Array.isArray(platform)
        ? platform
        : typeof platform === 'string'
            ? platform.split(',')
            : [];
    const list = raw.map((name) => String(name).trim().toLowerCase()).filter(Boolean);
    return list.length ? [...new Set(list)] : DEFAULT_PLATFORMS;
}

module.exports = {
    async unm(id, options = {}) {
        const { signal, platform } = options;
        const timeoutMs = getUnblockModuleTimeoutMs();
        let timer = null;
        const deadline = new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
        });

        // 源列表顺序 = SDK 内部 Promise.any 的尝试顺序。
        // 显式传入 ?platform=qq 时就只跑该平台；否则跑默认多平台列表。
        const sources = resolvePlatforms(platform);
        const sdkPromise = Promise.resolve()
            .then(() => match(id, sources))
            .catch((error) => {
                if (!signal || !signal.aborted) {
                    logger.error(`unm error: ${(error && error.message) || error}`);
                }
                return null;
            });

        try {
            const response = await Promise.race([sdkPromise, deadline]);
            if (response && response.url) {
                return response.url;
            }
            return null;
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }
}
