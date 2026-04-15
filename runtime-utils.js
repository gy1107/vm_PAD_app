(() => {
    /**
     * 等待指定毫秒数后继续执行。
     * @param {number} ms 延迟毫秒。
     * @returns {Promise<void>}
     */
    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    /**
     * 全局调试开关：支持 URL `?debug=1` 或 localStorage `ldDebug=1`。
     * 用于控制调试日志是否输出，默认关闭。
     */
    const DEBUG = new URLSearchParams(location.search).get('debug') === '1'
        || localStorage.getItem('ldDebug') === '1';

    /**
     * 仅在 DEBUG 打开时输出普通调试日志。
     * @param {...any} args 日志参数。
     */
    function debugLog(...args) {
        if (DEBUG) console.log(...args);
    }

    /**
     * 仅在 DEBUG 打开时输出告警级调试日志。
     * @param {...any} args 日志参数。
     */
    function debugWarn(...args) {
        if (DEBUG) console.warn(...args);
    }

    /**
     * 防抖：在连续触发结束后只执行最后一次。
     * @param {Function} fn 需要防抖的函数。
     * @param {number} wait 延迟毫秒。
     * @returns {Function}
     */
    function debounce(fn, wait) {
        let timeoutId = 0;
        return function debouncedFunction(...args) {
            if (timeoutId) clearTimeout(timeoutId);
            timeoutId = setTimeout(() => fn.apply(this, args), wait);
        };
    }

    /**
     * 通用重试工具。
     * - 可配置重试次数、延迟、退避系数、重试条件与回调。
     * - `fn` 会收到 `(attempt, total)` 参数，便于按轮次执行不同策略。
     *
     * @param {(attempt:number,total:number)=>Promise<any>} fn 需要重试的异步函数。
     * @param {number|Object=} options 配置项或重试次数。
     * @returns {Promise<any>}
     */
    async function retry(fn, options = {}) {
        const opts = (typeof options === 'number') ? { attempts: options } : (options || {});
        const total = Math.max(1, Number(opts.attempts ?? 3));
        const baseDelay = Math.max(0, Number(opts.delayMs ?? 0));
        const backoffFactor = Number(opts.backoffFactor ?? 1);
        const shouldRetry = (typeof opts.shouldRetry === 'function')
            ? opts.shouldRetry
            : () => true;
        const onRetry = (typeof opts.onRetry === 'function') ? opts.onRetry : null;

        let lastErr;
        for (let attempt = 1; attempt <= total; attempt++) {
            try {
                return await fn(attempt, total);
            } catch (err) {
                lastErr = err;
                if (attempt >= total || !shouldRetry(err, attempt, total)) throw err;
                if (onRetry) await onRetry(err, attempt, total);
                const waitMs = Math.round(baseDelay * Math.pow(backoffFactor, Math.max(0, attempt - 1)));
                if (waitMs > 0) await sleep(waitMs);
            }
        }
        throw lastErr;
    }

    window.RuntimeUtils = {
        sleep,
        debugLog,
        debugWarn,
        debounce,
        retry,
    };
})();