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

module.exports = {
    async unm(id, options = {}) {
        const { signal } = options;
        const timeoutMs = getUnblockModuleTimeoutMs();
        let timer = null;
        const deadline = new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), timeoutMs);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
        });

        // 源列表顺序 = SDK 内部 Promise.any 的尝试顺序。
        // bodian / kuwo 实测稳定（VIP 曲也能出直链，300~700ms）；
        // pyncmd / qq / kugou / migu 目前上游对会员曲返回空 vkey 或 30020，
        // 保留在列表里不增加延迟（SDK 并发跑，命中即取消），等上游恢复自动生效。
        const sdkPromise = Promise.resolve()
            .then(() => match(id, ['bodian', 'kuwo', 'pyncmd', 'qq', 'kugou', 'migu']))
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
