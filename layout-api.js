// layout-api.js
(() => {
    // ========== 解析函数（原 layout-parsers.js） ==========
    function parseXml(xmlText) {
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.getElementsByTagName('parsererror').length) {
            throw new Error('XML parse error');
        }
        return doc;
    }

    function parseJson(jsonText) {
        return JSON.parse(jsonText);
    }

    function parseAnyResponse(payload) {
        const s = (payload.text || '').trim();
        const ct = (payload.contentType || '').toLowerCase();
        if (ct.includes('json') || s.startsWith('{') || s.startsWith('[')) return parseJson(payload.text);
        return parseXml(payload.text);
    }

    function firstText(el, tag) {
        const n = el.getElementsByTagName(tag)[0];
        return n ? (n.textContent || '').trim() : '';
    }

    function parseInputsXml(xmlText) {
        const doc = parseXml(xmlText);
        const inputs = Array.from(doc.getElementsByTagName('input'));
        return inputs.map((inp) => {
            const id = parseInt(firstText(inp, 'id'), 10);
            const w = parseInt(firstText(inp, 'width'), 10);
            const h = parseInt(firstText(inp, 'height'), 10);
            return { id, resolution: { width: Number.isFinite(w) ? w : 0, height: Number.isFinite(h) ? h : 0 } };
        }).filter((x) => Number.isFinite(x.id));
    }

    function parseInputsJson(obj) {
        const arr = Array.isArray(obj) ? obj : (obj.inputs || obj.data || []);
        return (arr || []).map((it) => {
            const id = Number(it.id);
            const w = Number(it.width ?? it.resolution?.width ?? it.resolution?.w ?? 0);
            const h = Number(it.height ?? it.resolution?.height ?? it.resolution?.h ?? 0);
            return { id, resolution: { width: w || 0, height: h || 0 } };
        }).filter((x) => Number.isFinite(x.id));
    }

    function parseInstancesXml(xmlText) {
        const doc = parseXml(xmlText);
        const instances = Array.from(doc.getElementsByTagName('instance'));
        return instances.map((ins) => ({
            id: parseInt(firstText(ins, 'id'), 10),
            name: firstText(ins, 'name'),
            input: parseInt(firstText(ins, 'input'), 10),
            crop: firstText(ins, 'crop') || undefined,
        })).filter((x) => Number.isFinite(x.id));
    }

    function parseInstancesJson(obj) {
        const arr = Array.isArray(obj) ? obj : (obj.instances || obj.data || []);
        return (arr || []).map((it) => ({
            id: Number(it.id),
            name: String(it.name ?? ''),
            input: Number(it.input ?? -1),
            crop: it.crop ?? undefined,
        })).filter((x) => Number.isFinite(x.id));
    }

    function parseLayoutEl(layoutEl) {
        const layoutId = parseInt(firstText(layoutEl, 'id'), 10);
        const name = firstText(layoutEl, 'name');
        const segEls = Array.from(layoutEl.getElementsByTagName('segment'));
        const segments = segEls.map((seg) => ({
            id: parseInt(firstText(seg, 'id'), 10),
            instance: parseInt(firstText(seg, 'instance'), 10),
            x: parseInt(firstText(seg, 'x'), 10),
            y: parseInt(firstText(seg, 'y'), 10),
            width: parseInt(firstText(seg, 'width'), 10),
            height: parseInt(firstText(seg, 'height'), 10),
        })).filter((s) => Number.isFinite(s.id));
        return { id: layoutId, name, segments };
    }

    function parseLayoutsXml(xmlText) {
        const doc = parseXml(xmlText);
        const layouts = Array.from(doc.getElementsByTagName('layout'));
        return layouts.map((l) => ({
            id: parseInt(firstText(l, 'id'), 10),
            name: firstText(l, 'name'),
        })).filter((x) => Number.isFinite(x.id));
    }

    function normalizeLayoutJson(obj) {
        const l = obj.layout || obj;
        const segs = l.segments || l.segment || [];
        const segments = (Array.isArray(segs) ? segs : []).map((s) => ({
            id: Number(s.id),
            instance: Number(s.instance ?? s.instanceId ?? s.sourceInstance ?? s.source_instance),
            x: Number(s.x),
            y: Number(s.y),
            width: Number(s.width),
            height: Number(s.height),
        })).filter((s) => Number.isFinite(s.id));
        return { id: Number(l.id), name: String(l.name ?? ''), segments };
    }

    function parseLayoutsJson(obj) {
        const arr = Array.isArray(obj) ? obj : (obj.layouts || obj.data || []);
        return (arr || []).map((l) => ({
            id: Number(l.id),
            name: String(l.name ?? ''),
            segments: Array.isArray(l.segments) ? l.segments.map((s) => ({
                id: Number(s.id),
                instance: Number(s.instance ?? s.instanceId),
                x: Number(s.x),
                y: Number(s.y),
                width: Number(s.width),
                height: Number(s.height),
            })) : undefined,
        })).filter((x) => Number.isFinite(x.id));
    }

    function parseSingleLayoutXml(xmlText) {
        const doc = parseXml(xmlText);
        const layoutEl = doc.getElementsByTagName('layout')[0];
        if (!layoutEl) throw new Error('No <layout> in response');
        return parseLayoutEl(layoutEl);
    }

    // ========== LRU 缓存类 ==========
    class LRUMap {
        constructor(maxSize) {
            this.maxSize = maxSize;
            this.cache = new Map();
        }
        get(key) {
            const item = this.cache.get(key);
            if (item === undefined) return undefined;
            this.cache.delete(key);
            this.cache.set(key, item);
            return item;
        }
        set(key, value) {
            if (this.cache.has(key)) {
                this.cache.delete(key);
            } else if (this.cache.size >= this.maxSize) {
                const firstKey = this.cache.keys().next().value;
                this.cache.delete(firstKey);
            }
            this.cache.set(key, value);
        }
        has(key) {
            return this.cache.has(key);
        }
        delete(key) {
            this.cache.delete(key);
        }
        clear() {
            this.cache.clear();
        }
        keys() {
            return this.cache.keys();
        }
        values() {
            return this.cache.values();
        }
        entries() {
            return this.cache.entries();
        }
        get size() {
            return this.cache.size;
        }
    }

    // ========== 缓存与 API 封装 ==========
    const API_CACHE_TTL = {
        inputs: 5000,
        instances: 2000,
        layouts: 1500,
        activeLayout: 800,
        layoutDetail: 1500,
    };

    function normalizeLayoutsSnapshot(parsed, parseLayoutEl, normalizeLayoutJson) {
        if (parsed instanceof Document) {
            return Array.from(parsed.getElementsByTagName('layout'))
                .map((l) => parseLayoutEl(l))
                .filter((x) => Number.isFinite(Number(x.id)));
        }
        const arr = Array.isArray(parsed) ? parsed : (parsed.layouts || parsed.data || []);
        return (arr || []).map((l) => {
            if (l && (l.segments || l.layout)) return normalizeLayoutJson(l.layout ? l : { layout: l });
            return { id: Number(l && l.id), name: String((l && l.name) ?? ''), segments: [] };
        }).filter((x) => Number.isFinite(Number(x.id)));
    }

    function parseLayoutPayload(payload, parseAnyResponse, parseSingleLayoutXml, normalizeLayoutJson) {
        const parsed = parseAnyResponse(payload);
        return parsed instanceof Document ? parseSingleLayoutXml(payload.text) : normalizeLayoutJson(parsed);
    }

    function createCachedApi(raw, deps = {}) {
        const getCho = (typeof deps.getCho === 'function') ? deps.getCho : () => '';
        const cache = new Map();
        const inflight = new Map();
        const segmentDebounceTimers = new Map();
        const segmentDebouncePending = new Map();
        const choKey = () => String(getCho() || '');
        const MAX_CACHE_ENTRIES = Math.max(50, Number(deps.maxCacheEntries || 400));
        const MAX_INFLIGHT_ENTRIES = Math.max(20, Number(deps.maxInflightEntries || 200));
        let lastChoKey = choKey();

        const setMapWithLimit = (map, key, value, maxEntries) => {
            if (map.has(key)) map.delete(key);
            map.set(key, value);
            while (map.size > maxEntries) {
                const oldestKey = map.keys().next().value;
                if (oldestKey === undefined) break;
                map.delete(oldestKey);
            }
        };
        const cleanupChoScopedMap = (map, choKey, onDelete) => {
            const prefix = `${choKey}|`;
            for (const k of Array.from(map.keys())) {
                if (!String(k).startsWith(prefix)) continue;
                const prev = map.get(k);
                map.delete(k);
                if (typeof onDelete === 'function') onDelete(k, prev);
            }
        };
        const syncChoContext = () => {
            const current = choKey();
            if (current === lastChoKey) return;
            cleanupChoScopedMap(cache, lastChoKey);
            cleanupChoScopedMap(inflight, lastChoKey);
            cleanupChoScopedMap(segmentDebouncePending, lastChoKey);
            cleanupChoScopedMap(segmentDebounceTimers, lastChoKey, (_k, timer) => {
                if (timer) clearTimeout(timer);
            });
            lastChoKey = current;
        };

        const getCached = async (key, ttl, fetcher) => {
            syncChoContext();
            const cacheKey = `${choKey()}|${key}`;
            const hit = cache.get(cacheKey);
            if (hit) {
                if ((Date.now() - hit.ts) < hit.ttl) {
                    cache.delete(cacheKey);
                    cache.set(cacheKey, hit);
                    return hit.data;
                } else {
                    cache.delete(cacheKey);
                }
            }
            if (inflight.has(cacheKey)) return inflight.get(cacheKey);

            const p = (async () => {
                const data = await fetcher();
                setMapWithLimit(cache, cacheKey, { ts: Date.now(), ttl, data }, MAX_CACHE_ENTRIES);
                inflight.delete(cacheKey);
                return data;
            })().catch((e) => {
                inflight.delete(cacheKey);
                throw e;
            });
            setMapWithLimit(inflight, cacheKey, p, MAX_INFLIGHT_ENTRIES);
            return p;
        };

        const delLike = (prefix) => {
            syncChoContext();
            const pfx = `${choKey()}|${prefix}`;
            for (const k of Array.from(cache.keys())) if (k.startsWith(pfx)) cache.delete(k);
            for (const k of Array.from(inflight.keys())) if (k.startsWith(pfx)) inflight.delete(k);
        };

        const invalidateLayouts = () => {
            delLike('layouts');
            delLike('activeLayout');
        };
        const invalidateLayoutDetail = (layoutId) => delLike(`layout:${Number(layoutId)}`);

        const wrapWrite = (runner, getLayoutId) => async (...args) => {
            const result = await runner(...args);
            invalidateLayouts();
            const layoutId = getLayoutId ? getLayoutId(...args) : null;
            if (Number.isFinite(Number(layoutId))) invalidateLayoutDetail(layoutId);
            return result;
        };

        const mergeSegmentParams = (base, next) => {
            const out = { ...(base || {}) };
            if (!next || typeof next !== 'object') return out;
            for (const [k, v] of Object.entries(next)) if (v !== undefined) out[k] = v;
            return out;
        };
        const clearSegmentDebounceByKey = (key, reason) => {
            const timer = segmentDebounceTimers.get(key);
            if (timer) {
                try { clearTimeout(timer); } catch (_) {}
            }
            segmentDebounceTimers.delete(key);

            const pending = segmentDebouncePending.get(key);
            segmentDebouncePending.delete(key);
            if (pending && Array.isArray(pending.resolvers) && pending.resolvers.length) {
                const payload = { skipped: true, reason: reason || `segment debounce cleared: ${key}` };
                pending.resolvers.forEach((fn) => { try { fn(payload); } catch (_) {} });
            }
        };
        const clearSegmentDebounceFor = (layoutId, segId, reason) => {
            const key = `${choKey()}|${Number(layoutId)}|${Number(segId)}`;
            clearSegmentDebounceByKey(key, reason);
        };
        const clearLayoutDebounceFor = (layoutId, reason) => {
            const prefix = `${choKey()}|${Number(layoutId)}|`;
            for (const key of Array.from(segmentDebounceTimers.keys())) {
                if (String(key).startsWith(prefix)) clearSegmentDebounceByKey(key, reason);
            }
            for (const key of Array.from(segmentDebouncePending.keys())) {
                if (String(key).startsWith(prefix)) clearSegmentDebounceByKey(key, reason);
            }
        };

        const debouncedUpdateSegment = (layoutId, segId, params, waitMs = 180) => {
            syncChoContext();
            const key = `${choKey()}|${Number(layoutId)}|${Number(segId)}`;
            const prev = segmentDebouncePending.get(key);
            const merged = mergeSegmentParams(prev && prev.params, params);

            return new Promise((resolve, reject) => {
                const bucket = prev || { params: {}, resolvers: [], rejecters: [] };
                bucket.params = merged;
                bucket.resolvers.push(resolve);
                bucket.rejecters.push(reject);
                segmentDebouncePending.set(key, bucket);
                if (segmentDebounceTimers.has(key)) clearTimeout(segmentDebounceTimers.get(key));

                const t = setTimeout(async () => {
                    const run = segmentDebouncePending.get(key);
                    segmentDebouncePending.delete(key);
                    segmentDebounceTimers.delete(key);
                    try {
                        const r = await raw.updateSegment(layoutId, segId, run.params);
                        run.resolvers.forEach((fn) => { try { fn(r); } catch (_) {} });
                    } catch (e) {
                        run.rejecters.forEach((fn) => { try { fn(e); } catch (_) {} });
                    }
                }, waitMs);
                segmentDebounceTimers.set(key, t);
            });
        };

        return {
            _clearAllCache: () => {
                cache.clear();
                inflight.clear();
                for (const timer of Array.from(segmentDebounceTimers.values())) {
                    try { clearTimeout(timer); } catch (_) {}
                }
                segmentDebounceTimers.clear();
                segmentDebouncePending.clear();
            },
            getInputs: () => getCached('inputs', API_CACHE_TTL.inputs, () => raw.getInputs()),
            getInstances: () => getCached('instances', API_CACHE_TTL.instances, () => raw.getInstances()),
            getLayouts: () => getCached('layouts', API_CACHE_TTL.layouts, () => raw.getLayouts()),
            getActiveLayout: () => getCached('activeLayout', API_CACHE_TTL.activeLayout, () => raw.getActiveLayout()),
            getLayout: (id) => getCached(`layout:${Number(id)}`, API_CACHE_TTL.layoutDetail, () => raw.getLayout(id)),

            setActiveLayout: wrapWrite(raw.setActiveLayout, (layoutId) => layoutId),
            saveLayout: wrapWrite(raw.saveLayout, (layout) => layout && layout.id),
            updateSegment: wrapWrite((layoutId, segId, params) => debouncedUpdateSegment(layoutId, segId, params), (layoutId) => layoutId),
            updateSegmentNow: wrapWrite(raw.updateSegment, (layoutId) => layoutId),
            addSegment: wrapWrite(raw.addSegment, (layoutId) => layoutId),
            deleteSegment: wrapWrite(async (layoutId, segId, ...rest) => {
                clearSegmentDebounceFor(layoutId, segId, 'segment deleted');
                return await raw.deleteSegment(layoutId, segId, ...rest);
            }, (layoutId) => layoutId),
            copyLayout: wrapWrite(raw.copyLayout),
            renameLayout: wrapWrite(raw.renameLayout, (layoutId) => layoutId),
            deleteLayout: wrapWrite(async (layoutId, ...rest) => {
                clearLayoutDebounceFor(layoutId, 'layout deleted');
                return await raw.deleteLayout(layoutId, ...rest);
            }, (layoutId) => layoutId),

            // 备份方法包装
            createBackup: wrapWrite(raw.createBackup, (sourceId) => sourceId),
            restoreFromBackup: wrapWrite(raw.restoreFromBackup, (targetId) => targetId),
        };
    }

    // ========== 真实 API 层 ==========
    function createRealApi(deps) {
        const {
            requestText,
            retry,
            getCho,
        } = deps || {};

        const MAX_SEGMENT_STRATEGY_BY_CHO = 64;
        const MAX_SEGMENT_STRATEGY_BY_SEG = 1200;
        const MAX_LAYOUT_UNSUPPORTED_BY_CHO = 256;
        const MAX_LAYOUT_SNAPSHOT_BY_CHO = 256;

        const segmentUpdateStrategyByCho = new LRUMap(MAX_SEGMENT_STRATEGY_BY_CHO);
        const segmentUpdateStrategyBySeg = new LRUMap(MAX_SEGMENT_STRATEGY_BY_SEG);
        const layoutDetailUnsupportedByCho = new LRUMap(MAX_LAYOUT_UNSUPPORTED_BY_CHO);
        const layoutsSnapshotByCho = new LRUMap(MAX_LAYOUT_SNAPSHOT_BY_CHO);

        const choKey = () => String((typeof getCho === 'function' ? getCho() : '') || '');
        const segKey = (layoutId, segmentId) => `${choKey()}|${Number(layoutId)}|${Number(segmentId)}`;
        const LAYOUTS_SNAPSHOT_TTL = 1200;
        let lastChoKey = choKey();

        const syncChoState = () => {
            const current = choKey();
            if (current === lastChoKey) return;
            segmentUpdateStrategyByCho.clear();
            segmentUpdateStrategyBySeg.clear();
            layoutDetailUnsupportedByCho.clear();
            layoutsSnapshotByCho.clear();
            lastChoKey = current;
        };

        const REQUEST_PROFILES = {
            metadataRead: { group: 'metadata', priority: 'normal' },
            layoutsRead: { group: 'layouts', priority: 'normal' },
            layoutsReadActive: { group: 'layouts', priority: 'high' },
            layoutsWrite: { group: 'layouts', priority: 'high' },
            segmentsWrite: { group: 'segments', priority: 'high' },
        };

        const parseLayoutResponse = (payload) =>
            parseLayoutPayload(payload, parseAnyResponse, parseSingleLayoutXml, normalizeLayoutJson);

        const getStatusFromError = (err) => {
            if (err && Number.isFinite(Number(err.status))) return Number(err.status);
            const msg = String((err && err.message) || err || '');
            const m = msg.match(/failed:\s*(\d{3})/);
            return m ? Number(m[1]) : null;
        };
        const isNetworkError = (err) => {
            const msg = String((err && err.message) || err || '');
            return msg.includes('Failed to fetch') || msg.includes('NetworkError');
        };
        const isAuthError = (err) => {
            const status = getStatusFromError(err);
            if (status === 401 || status === 403) return true;
            const msg = String((err && err.message) || err || '');
            return msg.includes(' failed: 401') || msg.includes(' failed: 403');
        };
        const shouldRetryByPolicy = (err, methodUpper) => {
            const status = getStatusFromError(err);
            const name = String((err && err.name) || '');
            if (name === 'REQUEST_ABORTED') return false;
            if (name === 'AUTH_REQUIRED') return false;
            if (status === 400 || status === 401 || status === 403 || status === 404 || status === 405 || status === 422 || status === 501) return false;
            if (status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
            if (name === 'REQUEST_TIMEOUT' || name === 'IPC_FAILED') return true;
            if (isNetworkError(err)) return true;
            return methodUpper === 'GET';
        };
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
        const attachRequestPolicy = (err) => {
            if (!err || typeof err !== 'object') return err;
            if (err.policy) return err;
            const status = getStatusFromError(err);
            const name = String(err.name || '');
            if (REQUEST_ERROR_POLICY[name]) {
                err.policy = REQUEST_ERROR_POLICY[name];
                return err;
            }
            if (Number.isFinite(Number(status))) {
                err.policy = REQUEST_ERROR_POLICY[`HTTP_${Number(status)}`] || REQUEST_ERROR_POLICY.HTTP_UNKNOWN;
                return err;
            }
            err.policy = REQUEST_ERROR_POLICY.UNKNOWN;
            return err;
        };
        const requestWithPolicy = async (method, path, query, requestOptions = {}, policyOptions = {}) => {
            syncChoState();
            const methodUpper = String(method || '').toUpperCase();
            const attempts = Math.max(1, Number(
                policyOptions.attempts ?? (methodUpper === 'GET' ? 3 : 2)
            ));
            const delayMs = Math.max(0, Number(
                policyOptions.delayMs ?? (methodUpper === 'GET' ? 120 : 80)
            ));
            const backoffFactor = Number(policyOptions.backoffFactor ?? 1.8);
            const shouldRetry = (err, attempt, total) => {
                attachRequestPolicy(err);
                if (typeof policyOptions.shouldRetry === 'function') {
                    return Boolean(policyOptions.shouldRetry(err, attempt, total));
                }
                return attempt < total && shouldRetryByPolicy(err, methodUpper);
            };
            try {
                if (attempts <= 1) return await requestText(method, path, query, requestOptions);
                return await retry(
                    () => requestText(method, path, query, requestOptions),
                    { attempts, delayMs, backoffFactor, shouldRetry }
                );
            } catch (e) {
                throw attachRequestPolicy(e);
            }
        };
        const mergeRequestOptions = (baseOptions, requestOptions) => ({
            ...(baseOptions || {}),
            ...(requestOptions || {}),
        });
        const requestParsed = async (method, path, query, requestOptions) => {
            const payload = await requestWithPolicy(method, path, query, requestOptions);
            return { payload, parsed: parseAnyResponse(payload) };
        };

        const getLayoutsSnapshot = async (force = false, requestOptions) => {
            syncChoState();
            const wk = choKey();
            const hit = layoutsSnapshotByCho.get(wk);
            if (!force && hit && (Date.now() - hit.ts) < LAYOUTS_SNAPSHOT_TTL) return hit.data;
            const { parsed } = await requestParsed(
                'GET',
                '/layouts',
                undefined,
                mergeRequestOptions(REQUEST_PROFILES.layoutsRead, requestOptions)
            );
            const data = normalizeLayoutsSnapshot(parsed, parseLayoutEl, normalizeLayoutJson);
            layoutsSnapshotByCho.set(wk, { ts: Date.now(), data });
            return data;
        };

        const parseOrReloadLayout = async (payload, layoutId) => {
            try {
                return parseLayoutResponse(payload);
            } catch (_) {
                return await apiObj.getLayout(layoutId);
            }
        };

        const apiObj = {
            getInputs: async (requestOptions) => {
                const { payload, parsed } = await requestParsed(
                    'GET',
                    '/inputs',
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.metadataRead, requestOptions)
                );
                return parsed instanceof Document ? parseInputsXml(payload.text) : parseInputsJson(parsed);
            },
            getInstances: async (requestOptions) => {
                const { payload, parsed } = await requestParsed(
                    'GET',
                    '/instances',
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.metadataRead, requestOptions)
                );
                return parsed instanceof Document ? parseInstancesXml(payload.text) : parseInstancesJson(parsed);
            },
            getLayouts: async (requestOptions) => {
                const { payload, parsed } = await requestParsed(
                    'GET',
                    '/layouts',
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.layoutsRead, requestOptions)
                );
                try {
                    const data = normalizeLayoutsSnapshot(parsed, parseLayoutEl, normalizeLayoutJson);
                    layoutsSnapshotByCho.set(choKey(), { ts: Date.now(), data });
                } catch (_) {}
                return parsed instanceof Document ? parseLayoutsXml(payload.text) : parseLayoutsJson(parsed);
            },
            getLayout: async (id, requestOptions) => {
                const wk = choKey();
                const fetchFromLayoutsList = async (originErr) => {
                    const snapshot = await getLayoutsSnapshot(false, requestOptions);
                    const targetId = Number(id);
                    const hit = (snapshot || []).find((l) => Number(l.id) === targetId);
                    if (hit) return normalizeLayoutJson(hit.layout ? hit : { layout: hit });
                    if (originErr) throw originErr;
                    throw new Error(`layout ${id} not found in /layouts`);
                };

                if (layoutDetailUnsupportedByCho.get(wk)) return await fetchFromLayoutsList();
                try {
                    const payload = await requestWithPolicy(
                        'GET',
                        `/layouts/${id}`,
                        undefined,
                        mergeRequestOptions(REQUEST_PROFILES.layoutsRead, requestOptions)
                    );
                    return parseLayoutResponse(payload);
                } catch (e) {
                    const status = getStatusFromError(e);
                    const shouldFallback = status === 404 || status === 405 || status === 501;
                    if (!shouldFallback) throw e;
                    layoutDetailUnsupportedByCho.set(wk, true);
                    return await fetchFromLayoutsList(e);
                }
            },
            getActiveLayout: async (requestOptions) => {
                const { parsed } = await requestParsed(
                    'GET',
                    '/layouts',
                    { active: '' },   // 与文档一致：?active
                    mergeRequestOptions(REQUEST_PROFILES.layoutsReadActive, requestOptions)
                );
                return normalizeLayoutJson(parsed);
            },
            setActiveLayout: async (layoutId, requestOptions) => {
                const attempts = [
                    // 方式1：/layouts/{id}?active（active 不带值）
                    () => requestWithPolicy(
                        'PUT',
                        `/layouts/${layoutId}`,
                        { active: '' },   // 空字符串，URL 中显示为 ?active
                        mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                    ),
                    // 方式2：/layouts?active&id={id}
                    () => requestWithPolicy(
                        'PUT',
                        `/layouts`,
                        { active: '', id: layoutId },
                        mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                    ),
                ];
                let lastErr = null;
                for (const fn of attempts) {
                    try {
                        const payload = await fn();
                        return parseLayoutResponse(payload);
                    } catch (e) {
                        lastErr = e;
                        const status = getStatusFromError(e);
                        // 如果是认证错误直接停止，否则若状态不是 404 也停止（可能是不支持的参数）
                        if (status === 401 || status === 403) break;
                        if (status !== 404) break;
                    }
                }
                throw lastErr || new Error('setActiveLayout failed');
            },
            saveLayout: async (layout, requestOptions) => {
                const payload = await requestWithPolicy(
                    'PUT',
                    `/layouts/${layout.id}`,
                    { active: '' },
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            addSegment: async (layoutId, params, requestOptions) => {
                const payload = await requestWithPolicy(
                    'PUT',
                    `/layouts/${layoutId}/segments`,
                    {
                        instance: params.instance,
                        x: params.x,
                        y: params.y,
                        width: params.width,
                        height: params.height,
                    },
                    mergeRequestOptions(REQUEST_PROFILES.segmentsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            updateSegment: async (layoutId, segmentId, params, requestOptions) => {
                const q = {};
                if (params.instance !== undefined) q.instance = params.instance;
                if (params.x !== undefined) q.x = params.x;
                if (params.y !== undefined) q.y = params.y;
                if (params.width !== undefined) q.width = params.width;
                if (params.height !== undefined) q.height = params.height;

                const payload = await requestWithPolicy(
                    'PUT',
                    `/layouts/${layoutId}/segments/${segmentId}`,
                    q,
                    mergeRequestOptions(REQUEST_PROFILES.segmentsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            deleteSegment: async (layoutId, segmentId, requestOptions) => {
                const payload = await requestWithPolicy(
                    'DELETE',
                    `/layouts/${layoutId}/segments/${segmentId}`,
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.segmentsWrite, requestOptions),
                    { shouldRetry: (err) => shouldRetryByPolicy(err, 'DELETE') }
                );
                return parseLayoutResponse(payload);
            },
            copyLayout: async (sourceId, name, requestOptions) => {
                const payload = await requestWithPolicy(
                    'POST',
                    `/layouts/${sourceId}/copy`,
                    { name },
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            renameLayout: async (layoutId, name, requestOptions) => {
                const payload = await requestWithPolicy(
                    'PUT',
                    `/layouts/${layoutId}`,
                    { name },
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            deleteLayout: async (layoutId, requestOptions) => {
                const payload = await requestWithPolicy(
                    'DELETE',
                    `/layouts/${layoutId}`,
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            // 备份专用方法
            createBackup: async (sourceId, name, requestOptions) => {
                const payload = await requestWithPolicy(
                    'POST',
                    `/layouts/${sourceId}/copy`,
                    { name },
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
            restoreFromBackup: async (targetId, backupId, requestOptions) => {
                const payload = await requestWithPolicy(
                    'PUT',
                    `/layouts/${backupId}/copy/${targetId}`,
                    undefined,
                    mergeRequestOptions(REQUEST_PROFILES.layoutsWrite, requestOptions)
                );
                return parseLayoutResponse(payload);
            },
        };

        return apiObj;
    }

    window.LayoutApi = {
        createCachedApi,
        createRealApi,
    };
})();