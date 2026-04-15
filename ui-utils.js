(() => {
    /**
     * ========== runtime-utils ==========
     */
    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    const DEBUG = new URLSearchParams(location.search).get('debug') === '1'
        || localStorage.getItem('ldDebug') === '1';

    function debugLog(...args) {
        if (DEBUG) console.log(...args);
    }

    function debugWarn(...args) {
        if (DEBUG) console.warn(...args);
    }

    function debounce(fn, wait) {
        let timeoutId = 0;
        return function debouncedFunction(...args) {
            if (timeoutId) clearTimeout(timeoutId);
            timeoutId = setTimeout(() => fn.apply(this, args), wait);
        };
    }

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

    /**
     * ========== ui-utils ==========
     */
    function createDollarUtil() {
        const warningState = {
            lastKey: '',
            lastAt: 0,
            dedupeWindowMs: 1200,
        };
        return {
            cache: {},
            get(selector, useCache = true) {
                if (useCache && this.cache[selector]) {
                    const cached = this.cache[selector];
                    if (cached && cached.isConnected) return cached;
                    delete this.cache[selector];
                }
                const el = document.querySelector(selector);
                if (el && useCache) {
                    this.cache[selector] = el;
                }
                return el;
            },
            id(id, useCache = true) {
                const selector = `#${id}`;
                if (useCache && this.cache[selector]) {
                    const cached = this.cache[selector];
                    if (cached && cached.isConnected) return cached;
                    delete this.cache[selector];
                }
                const el = document.getElementById(id);
                if (el && useCache) {
                    this.cache[selector] = el;
                }
                return el;
            },
            all(selector) {
                return document.querySelectorAll(selector);
            },
            clearCache() {
                this.cache = {};
            },
            removeSelected(selector = '.layout-segment') {
                this.all(selector).forEach((el) => el.classList.remove('selected'));
            },
            showWarning(message, duration = 2000, type = 'warn') {
                const now = Date.now();
                const key = `${String(type || 'warn')}|${String(message || '')}`;
                if (
                    warningState.lastKey === key &&
                    (now - warningState.lastAt) < warningState.dedupeWindowMs
                ) {
                    return;
                }
                warningState.lastKey = key;
                warningState.lastAt = now;
                const banner = this.get('.warning-banner');
                if (banner) {
                    banner.textContent = message;
                    banner.classList.remove('success');
                    if (type === 'success') banner.classList.add('success');
                    banner.classList.add('show');
                    setTimeout(() => banner.classList.remove('show'), duration);
                }
            },
        };
    }

    function openDialog(options) {
        return new Promise((resolve) => {
            const {
                title = 'Notice',
                message = '',
                mode = 'alert',
                okText = 'OK',
                cancelText = 'Cancel',
                defaultValue = '',
                placeholder = '',
                password = false,
            } = options || {};

            const overlay = document.createElement('div');
            overlay.style.cssText = [
                'position:fixed',
                'left:0',
                'top:0',
                'right:0',
                'bottom:0',
                'background:rgba(0,0,0,0.45)',
                'z-index:99999',
                'display:flex',
                'align-items:center',
                'justify-content:center',
                'padding:16px',
            ].join(';');

            const panel = document.createElement('div');
            panel.style.cssText = [
                'width:min(420px, 100%)',
                'background:#1e1f24',
                'color:#fff',
                'border:1px solid rgba(255,255,255,0.12)',
                'border-radius:10px',
                'box-shadow:0 10px 30px rgba(0,0,0,0.35)',
                'padding:14px',
                'font-size:14px',
            ].join(';');
            overlay.appendChild(panel);

            const titleEl = document.createElement('div');
            titleEl.textContent = title;
            titleEl.style.cssText = 'font-weight:600;margin-bottom:10px;';
            panel.appendChild(titleEl);

            const messageEl = document.createElement('div');
            messageEl.textContent = message;
            messageEl.style.cssText = 'line-height:1.5;white-space:pre-wrap;';
            panel.appendChild(messageEl);

            let input = null;
            if (mode === 'prompt') {
                input = document.createElement('input');
                input.type = password ? 'password' : 'text';
                input.value = defaultValue;
                input.placeholder = placeholder;
                input.style.cssText = [
                    'width:100%',
                    'margin-top:12px',
                    'padding:8px 10px',
                    'border-radius:6px',
                    'border:1px solid rgba(255,255,255,0.18)',
                    'background:#111217',
                    'color:#fff',
                    'outline:none',
                ].join(';');
                panel.appendChild(input);
            }

            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';
            panel.appendChild(actions);

            const cleanup = (value) => {
                window.removeEventListener('keydown', onKeydown, true);
                if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                resolve(value);
            };

            const onKeydown = (ev) => {
                if (ev.key === 'Escape') {
                    ev.preventDefault();
                    cleanup(mode === 'prompt' ? null : (mode === 'confirm' ? false : undefined));
                } else if (ev.key === 'Enter') {
                    ev.preventDefault();
                    cleanup(mode === 'prompt' ? String(input ? input.value : '') : (mode === 'confirm' ? true : undefined));
                }
            };
            window.addEventListener('keydown', onKeydown, true);

            if (mode === 'prompt' || mode === 'confirm') {
                const cancelBtn = document.createElement('button');
                cancelBtn.textContent = cancelText;
                cancelBtn.style.cssText = 'padding:7px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:transparent;color:#fff;cursor:pointer;';
                cancelBtn.onclick = () => cleanup(mode === 'confirm' ? false : null);
                actions.appendChild(cancelBtn);
            }

            const okBtn = document.createElement('button');
            okBtn.textContent = okText;
            okBtn.style.cssText = 'padding:7px 12px;border-radius:6px;border:0;background:#3b82f6;color:#fff;cursor:pointer;';
            const okValue = mode === 'confirm' ? true : (mode === 'prompt' ? String(input ? input.value : '') : undefined);
            okBtn.onclick = () => cleanup(okValue);
            actions.appendChild(okBtn);

            document.body.appendChild(overlay);
            if (input) input.focus();
            else okBtn.focus();
        });
    }

    function createDialogApi() {
        return {
            alert(message, options = {}) {
                return openDialog({
                    title: options.title || 'Notice',
                    message: String(message || ''),
                    mode: 'alert',
                    okText: options.okText || 'OK',
                });
            },
            prompt(message, options = {}) {
                return openDialog({
                    title: options.title || 'Please enter',
                    message: String(message || ''),
                    mode: 'prompt',
                    okText: options.okText || 'OK',
                    cancelText: options.cancelText || 'Cancel',
                    defaultValue: options.defaultValue || '',
                    placeholder: options.placeholder || '',
                    password: Boolean(options.password),
                });
            },
            confirm(message, options = {}) {
                return openDialog({
                    title: options.title || 'Confirm',
                    message: String(message || ''),
                    mode: 'confirm',
                    okText: options.okText || 'OK',
                    cancelText: options.cancelText || 'Cancel',
                });
            },
        };
    }

    function getHttpStatusFromError(err) {
        if (err && Number.isFinite(Number(err.status))) return Number(err.status);
        const msg = String((err && err.message) || err || '');
        const m = msg.match(/failed:\s*(\d{3})/);
        return m ? Number(m[1]) : null;
    }

    function mapErrorToUserMessage(err) {
        const msg = String((err && err.message) || err || '');
        const status = getHttpStatusFromError(err);
        if (err && err.name === 'REQUEST_TIMEOUT') return 'Request timeout, please retry later';
        if (err && err.name === 'REQUEST_ABORTED') return 'Request cancelled';
        if (err && err.name === 'IPC_FAILED') return 'Device backend not ready (ipc_failed), please retry later';
        if (status === 401 || status === 403) return 'Authentication failed, check credentials';
        if (status === 404) return 'API not found (404), check device firmware';
        if (status === 503) return 'Device service temporarily unavailable (503), please retry later';
        if (msg.includes('Failed to fetch') || msg.includes('NetworkError')) return 'Network error, cannot connect to device';
        return 'Request failed, please retry later';
    }

    function createErrorMessageCatalog() {
        const contextDefaults = {
            'workspace.reload': { message: 'Failed to switch workspace: check network/device status', warningDuration: 3000 },
            'initLayouts.connectionFailed': { message: 'Real device initialization failed', warningDuration: 5000 },
            'initLayouts.inputs': { message: 'Inputs API unavailable (will continue loading layouts/instances)', warningDuration: 4000, logLevel: 'warn' },
            'layout.activate': { message: 'Layout activation failed, please retry later', warningDuration: 3000 },
            'layout.activate.verify': { message: 'Activation verification failed, please retry later', warningDuration: 3000 },
        };
        const byErrorName = {
            IPC_FAILED: { message: 'Device backend not ready (ipc_failed), please retry later', warningDuration: 4000, logLevel: 'warn' },
            REQUEST_TIMEOUT: { message: 'Request timeout, please retry later', warningDuration: 3000, logLevel: 'warn' },
            REQUEST_ABORTED: { message: 'Request cancelled', showUserWarning: false, logLevel: 'debug' },
            INIT_REAL_API_TIMEOUT: { message: 'Device connection timeout, check device status and retry', warningDuration: 5000, logLevel: 'warn' },
        };
        const byStatus = {
            401: { message: 'Authentication failed, check credentials', warningDuration: 3500 },
            403: { message: 'Authentication failed, check credentials', warningDuration: 3500 },
            404: { message: 'API not found (404), check device firmware', warningDuration: 3500 },
            503: { message: 'Device service temporarily unavailable (503), please retry later', warningDuration: 3500, logLevel: 'warn' },
        };

        return {
            resolve(context, err, options = {}) {
                const status = getHttpStatusFromError(err);
                const byCtx = contextDefaults[String(context || '')] || {};
                const byName = byErrorName[String((err && err.name) || '')] || {};
                const byCode = Number.isFinite(Number(status)) ? (byStatus[Number(status)] || {}) : {};
                return {
                    userMessage: options.userMessage ?? byName.message ?? byCode.message ?? byCtx.message ?? mapErrorToUserMessage(err),
                    warningDuration: options.warningDuration ?? byName.warningDuration ?? byCode.warningDuration ?? byCtx.warningDuration ?? 3000,
                    warningType: options.warningType ?? byName.warningType ?? byCode.warningType ?? byCtx.warningType ?? 'warn',
                    showUserWarning: options.showUserWarning ?? byName.showUserWarning ?? byCode.showUserWarning ?? byCtx.showUserWarning,
                    logLevel: options.logLevel ?? byName.logLevel ?? byCode.logLevel ?? byCtx.logLevel,
                };
            },
        };
    }

    function createHandleApiError(deps = {}) {
        const showWarning = typeof deps.showWarning === 'function' ? deps.showWarning : null;
        const catalog = deps.catalog && typeof deps.catalog.resolve === 'function'
            ? deps.catalog
            : createErrorMessageCatalog();
        return function handleApiError(context, err, options = {}) {
            const { includeRawError = true } = options;
            const resolved = catalog.resolve(context, err, options);
            const { userMessage, showUserWarning, warningDuration, warningType, logLevel } = resolved;

            const policy = err && err.policy ? err.policy : null;
            const effectiveShowUserWarning = showUserWarning ?? (policy ? policy.severity !== 'silent' : true);
            const effectiveWarningType = warningType ?? 'warn';
            const effectiveLogLevel = logLevel ?? (
                policy
                    ? (policy.severity === 'warn' ? 'warn' : (policy.severity === 'silent' ? 'debug' : 'error'))
                    : 'error'
            );
            const mappedMessage = userMessage || mapErrorToUserMessage(err);
            const logger = (console && typeof console[effectiveLogLevel] === 'function') ? console[effectiveLogLevel] : console.error;
            logger(`[${context}] ${mappedMessage}`, includeRawError ? err : undefined);

            if (effectiveShowUserWarning && showWarning) {
                showWarning(mappedMessage, warningDuration, effectiveWarningType);
            }

            return { message: mappedMessage, status: getHttpStatusFromError(err) };
        };
    }

    // 暴露全局 Utils
    window.Utils = {
        sleep,
        debugLog,
        debugWarn,
        debounce,
        retry,
        createDollarUtil,
        createDialogApi,
        createHandleApiError,
        createErrorMessageCatalog,
        getHttpStatusFromError,
        mapErrorToUserMessage,
    };
})();