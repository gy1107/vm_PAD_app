(() => {
    const REQUEST_ERROR_POLICY = {
        REQUEST_ABORTED: { severity: 'silent', retryable: false },
        REQUEST_TIMEOUT: { severity: 'warn', retryable: true },
        AUTH_REQUIRED: { severity: 'warn', retryable: true },
        IPC_FAILED: { severity: 'warn', retryable: true },
        HTTP_400: { severity: 'warn', retryable: false },
        HTTP_401: { severity: 'warn', retryable: true },
        HTTP_403: { severity: 'warn', retryable: false },
        HTTP_404: { severity: 'warn', retryable: false },
        HTTP_408: { severity: 'warn', retryable: true },
        HTTP_429: { severity: 'warn', retryable: true },
        HTTP_500: { severity: 'error', retryable: true },
        HTTP_503: { severity: 'warn', retryable: true },
        HTTP_UNKNOWN: { severity: 'error', retryable: false },
        UNKNOWN: { severity: 'error', retryable: false },
    };

    function createRequestError(name, message, status) {
        const err = new Error(message);
        err.name = name;
        if (Number.isFinite(Number(status))) err.status = Number(status);
        err.policy =
            REQUEST_ERROR_POLICY[name]
            || (Number.isFinite(Number(status)) ? REQUEST_ERROR_POLICY[`HTTP_${Number(status)}`] : null)
            || REQUEST_ERROR_POLICY.UNKNOWN;
        return err;
    }

    function createRequestClient(deps) {
        const {
            apiBase,
            retry,
            getUrl,
            getAuthHeader,
            askCredentials,
            persistBasicAuth,
            rateLimitPerSec = 0,
            maxConcurrentRequests = 8,
            maxConcurrentByGroup = null,
            maxInflightEntries = 300,
            timeoutMs = 8000,
        } = deps || {};

        if (typeof retry !== 'function') throw new Error('createRequestClient requires retry');
        if (typeof getUrl !== 'function') throw new Error('createRequestClient requires getUrl');
        if (typeof getAuthHeader !== 'function') throw new Error('createRequestClient requires getAuthHeader');
        if (typeof askCredentials !== 'function') throw new Error('createRequestClient requires askCredentials');
        if (typeof persistBasicAuth !== 'function') throw new Error('createRequestClient requires persistBasicAuth');

        const parsedRateLimit = Number(rateLimitPerSec);
        const hasRateLimit = Number.isFinite(parsedRateLimit) && parsedRateLimit > 0;
        const minIntervalMs = hasRateLimit ? Math.ceil(1000 / parsedRateLimit) : 0;
        const parsedMaxConcurrent = Math.floor(Number(maxConcurrentRequests));
        const hasConcurrencyLimit = Number.isFinite(parsedMaxConcurrent) && parsedMaxConcurrent > 0;
        const maxConcurrent = hasConcurrencyLimit ? parsedMaxConcurrent : 0;
        const parsedMaxInflight = Math.floor(Number(maxInflightEntries));
        const inflightLimit = Number.isFinite(parsedMaxInflight) && parsedMaxInflight > 0 ? parsedMaxInflight : 300;
        let requestQueue = Promise.resolve();
        let nextAllowedAt = 0;
        let activeFetchCount = 0;
        const pendingFetchQueue = [];
        const activeFetchCountByGroup = new Map();
        const inflight = new Map();
        let currentScope = 'global';
        const controllersByScope = new Map();
        let queueSeq = 0;

        const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };
        const normalizePriority = (priority) => {
            const p = String(priority || 'normal').toLowerCase();
            return p === 'high' || p === 'low' ? p : 'normal';
        };
        const normalizeGroup = (group) => {
            const g = String(group || 'default').trim();
            return g || 'default';
        };
        const groupLimits = (() => {
            const raw = (maxConcurrentByGroup && typeof maxConcurrentByGroup === 'object')
                ? maxConcurrentByGroup
                : {};
            const parsed = new Map();
            for (const [k, v] of Object.entries(raw)) {
                const n = Math.floor(Number(v));
                if (Number.isFinite(n) && n > 0) parsed.set(normalizeGroup(k), n);
            }
            if (!parsed.has('default') && hasConcurrencyLimit) parsed.set('default', maxConcurrent);
            return parsed;
        })();

        const isSameOriginProxy = String(apiBase || '').startsWith(location.origin);
        const registerController = (scope, controller) => {
            const set = controllersByScope.get(scope) || new Set();
            set.add(controller);
            controllersByScope.set(scope, set);
        };
        const unregisterController = (scope, controller) => {
            const set = controllersByScope.get(scope);
            if (!set) return;
            set.delete(controller);
            if (!set.size) controllersByScope.delete(scope);
        };

        const cancelScopeRequests = (scope) => {
            const set = controllersByScope.get(scope);
            let aborted = 0;
            if (set && set.size) {
                for (const c of Array.from(set)) {
                    try {
                        c.abort(new DOMException('request canceled by scope switch', 'AbortError'));
                        aborted++;
                    } catch (_) {}
                }
                controllersByScope.delete(scope);
            }

            // 清理 pendingFetchQueue 中属于该 scope 的项
            for (let i = pendingFetchQueue.length - 1; i >= 0; i--) {
                const item = pendingFetchQueue[i];
                if (item.scope === scope) {
                    const [removed] = pendingFetchQueue.splice(i, 1);
                    try {
                        removed.reject(new DOMException('request canceled by scope switch', 'AbortError'));
                    } catch (_) {}
                }
            }

            // 清理 inflight 中属于该 scope 的请求
            const scopeSuffix = `|scope:${scope}`;
            for (const key of Array.from(inflight.keys())) {
                if (key.endsWith(scopeSuffix)) {
                    inflight.delete(key);
                }
            }
            return aborted;
        };

        const cancelAllRequests = () => {
            let total = 0;
            for (const scope of Array.from(controllersByScope.keys())) {
                total += cancelScopeRequests(scope);
            }
            return total;
        };
        const setRequestScope = (scope) => {
            currentScope = String(scope || 'global');
        };

        const getGroupLimit = (group) => {
            if (groupLimits.has(group)) return groupLimits.get(group);
            return groupLimits.get('default');
        };
        const getActiveByGroup = (group) => activeFetchCountByGroup.get(group) || 0;
        const incGroup = (group) => activeFetchCountByGroup.set(group, getActiveByGroup(group) + 1);
        const decGroup = (group) => {
            const next = Math.max(0, getActiveByGroup(group) - 1);
            if (next > 0) activeFetchCountByGroup.set(group, next);
            else activeFetchCountByGroup.delete(group);
        };
        const canAcquire = (group) => {
            if (hasConcurrencyLimit && activeFetchCount >= maxConcurrent) return false;
            const gl = getGroupLimit(group);
            if (Number.isFinite(Number(gl)) && gl > 0 && getActiveByGroup(group) >= gl) return false;
            return true;
        };
        const dispatchPendingQueue = () => {
            if (!pendingFetchQueue.length) return;
            pendingFetchQueue.sort((a, b) => (a.priorityRank - b.priorityRank) || (a.seq - b.seq));
            for (let i = 0; i < pendingFetchQueue.length; i += 1) {
                const item = pendingFetchQueue[i];
                if (!canAcquire(item.group)) continue;
                pendingFetchQueue.splice(i, 1);
                item.resolve();
                break;
            }
        };
        const setInflightWithLimit = (key, promise) => {
            if (inflight.has(key)) inflight.delete(key);
            inflight.set(key, promise);
            while (inflight.size > inflightLimit) {
                const oldestKey = inflight.keys().next().value;
                if (oldestKey === undefined) break;
                inflight.delete(oldestKey);
            }
        };
        const releaseFetchSlot = (group) => {
            activeFetchCount = Math.max(0, activeFetchCount - 1);
            decGroup(group);
            dispatchPendingQueue();
        };
        const acquireFetchSlot = async (group, priority, scope) => {
            const effectiveGroup = normalizeGroup(group);
            const effectivePriority = normalizePriority(priority);
            const hasAnyLimit = hasConcurrencyLimit || Number.isFinite(Number(getGroupLimit(effectiveGroup)));
            if (!hasAnyLimit) return () => {};
            if (canAcquire(effectiveGroup)) {
                activeFetchCount += 1;
                incGroup(effectiveGroup);
                return () => releaseFetchSlot(effectiveGroup);
            }
            await new Promise((resolve, reject) => pendingFetchQueue.push({
                resolve,
                reject,
                group: effectiveGroup,
                priorityRank: PRIORITY_RANK[effectivePriority],
                seq: queueSeq++,
                scope: String(scope || 'global'),
            }));
            activeFetchCount += 1;
            incGroup(effectiveGroup);
            return () => releaseFetchSlot(effectiveGroup);
        };
        const fetchWithConcurrencyLimit = async (url, options, profile) => {
            const release = await acquireFetchSlot(profile.group, profile.priority, profile.scope);
            try {
                return await fetch(url, options);
            } finally {
                release();
            }
        };
        const resolveRequestProfile = (method, path, query, options, scope) => {
            const methodUpper = String(method || '').toUpperCase();
            const normalizedPath = String(path || '').toLowerCase();
            if (options && (options.group || options.priority)) {
                return {
                    group: normalizeGroup(options.group),
                    priority: normalizePriority(options.priority),
                    scope: String(scope || 'global'),
                };
            }
            let group = 'default';
            if (normalizedPath.includes('/segments')) group = 'segments';
            else if (normalizedPath.includes('/layouts')) group = 'layouts';
            else if (normalizedPath.includes('/inputs') || normalizedPath.includes('/instances')) group = 'metadata';

            let priority = 'normal';
            if (methodUpper !== 'GET') priority = 'high';
            if (methodUpper === 'GET' && normalizedPath.includes('/layouts') && query && Object.prototype.hasOwnProperty.call(query, 'active')) {
                priority = 'high';
            }
            return { group, priority, scope: String(scope || 'global') };
        };

        async function rateLimitedFetch(url, options, profile) {
            if (!hasRateLimit) return fetchWithConcurrencyLimit(url, options, profile);

            const run = async () => {
                const now = Date.now();
                const waitMs = Math.max(0, nextAllowedAt - now);
                if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
                nextAllowedAt = Date.now() + minIntervalMs;
                return fetchWithConcurrencyLimit(url, options, profile);
            };

            const p = requestQueue.catch(() => undefined).then(run);
            requestQueue = p.then(() => undefined, () => undefined);
            return p;
        }

        async function requestText(method, path, query, allowAuthRetry = true, requestOptions = {}) {
            let authRetry = allowAuthRetry;
            let opts = requestOptions || {};
            if (typeof allowAuthRetry === 'object' && allowAuthRetry !== null) {
                opts = allowAuthRetry;
                authRetry = true;
            }
            const url = getUrl(path, query);
            const scope = String(opts.scope || currentScope || 'global');
            const requestTimeoutMs = Math.max(1, Number(opts.timeoutMs ?? timeoutMs));
            const requestProfile = resolveRequestProfile(method, path, query, opts, scope);

            const doRequest = async () => {
                const headers = {};
                if (!isSameOriginProxy) {
                    const auth = getAuthHeader();
                    if (auth) headers.Authorization = auth;
                }

                const controller = new AbortController();
                registerController(scope, controller);
                let timeoutHandle = null;
                let timedOut = false;
                const externalSignal = opts.signal;
                const relayAbort = () => {
                    try {
                        controller.abort(new DOMException('request aborted by caller', 'AbortError'));
                    } catch (_) {}
                };
                if (externalSignal) {
                    if (externalSignal.aborted) relayAbort();
                    else externalSignal.addEventListener('abort', relayAbort, { once: true });
                }
                timeoutHandle = setTimeout(() => {
                    timedOut = true;
                    try {
                        controller.abort(new DOMException('request timeout', 'AbortError'));
                    } catch (_) {}
                }, requestTimeoutMs);

                let res;
                try {
                    res = await rateLimitedFetch(url, { method, headers, signal: controller.signal }, requestProfile);
                } catch (e) {
                    if (timeoutHandle) clearTimeout(timeoutHandle);
                    if (externalSignal) {
                        try { externalSignal.removeEventListener('abort', relayAbort); } catch (_) {}
                    }
                    unregisterController(scope, controller);
                    if (e && e.name === 'AbortError') {
                        if (timedOut) {
                            throw createRequestError(
                                'REQUEST_TIMEOUT',
                                `${method} ${url} timeout after ${requestTimeoutMs}ms`,
                                408
                            );
                        }
                        throw createRequestError('REQUEST_ABORTED', `${method} ${url} aborted`);
                    }
                    throw e;
                } finally {
                    if (timeoutHandle) clearTimeout(timeoutHandle);
                    if (externalSignal) {
                        try { externalSignal.removeEventListener('abort', relayAbort); } catch (_) {}
                    }
                    unregisterController(scope, controller);
                }
                const text = await res.text();

                if (res.status === 401) {
                    throw createRequestError('AUTH_REQUIRED', `AUTH_REQUIRED: ${url}`, 401);
                }

                if (res.status === 503) {
                    try {
                        const body = JSON.parse(text);
                        if (String(body.message || '').toLowerCase().includes('ipc_failed')) {
                            throw createRequestError('IPC_FAILED', `${method} ${url} failed: 503 ipc_failed`, 503);
                        }
                    } catch (_) {}
                }

                if (!res.ok) {
                    throw createRequestError(
                        `HTTP_${res.status}`,
                        `${method} ${url} failed: ${res.status} ${text}`,
                        res.status
                    );
                }

                return { text, contentType: res.headers.get('content-type') || '' };
            };

            const runWithAuthRetry = async () => {
                if (!authRetry) return await doRequest();
                return await retry(
                    () => doRequest(),
                    {
                        attempts: 2,
                        shouldRetry: (err) => err && err.name === 'AUTH_REQUIRED',
                        onRetry: async () => {
                            const creds = await askCredentials();
                            if (!creds) throw new Error(`AUTH_REQUIRED: ${url}`);
                            persistBasicAuth(btoa(`${creds.user}:${creds.pass}`));
                        },
                    }
                );
            };

            if (String(method || '').toUpperCase() === 'GET') {
                const key = `GET|${url}|retry:${authRetry ? 1 : 0}|scope:${scope}`;
                if (inflight.has(key)) return inflight.get(key);
                const p = runWithAuthRetry().finally(() => inflight.delete(key));
                setInflightWithLimit(key, p);
                return p;
            }

            return await runWithAuthRetry();
        }

        return {
            requestText,
            setRequestScope,
            cancelScopeRequests,
            cancelAllRequests,
            REQUEST_ERROR_POLICY,
        };
    }

    window.ApiService = { createRequestClient };
})();