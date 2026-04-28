// renderer.js
// =========================
// 本项目对应的 API 前缀与路径（对照 PDF 的 Inputs / Instances / Layouts / Segments 等章节）：
// - Base:        http://<device-ip>:<port>/api
// - Inputs:      GET  /inputs
// - Instances:   GET  /instances
// - Layouts:     GET  /layouts
//               GET  /layouts?active
//               GET  /layouts/{id}                （部分固件可能不支持）
//               PUT  /layouts/{id}?active         （激活布局，固件差异大）
//               PUT  /layouts?active&id={id}      （激活布局，兼容路由）
// - Segments:    PUT    /layouts/{id}/segments?instance=&x=&y=&width=&height=
//               PUT    /layouts/{id}/segments/{seg}?x=&y=&width=&height=  （更新矩形）
//               PUT    /layouts/{id}/segments/{seg}?instance=             （更新来源）
//               DELETE /layouts/{id}/segments/{seg}                        （删除段；部分固件参数形式不同）
//
// 鉴权与工作区说明：
// - Authorization: Basic <base64(user:pass)>（本项目默认 vm25:12345）
// - cho：输出通道标识（1=A, 2=B, 3=C），通过查询参数 ?cho= 传递
//
//
// 直连设备（你已验证设备CORS预检OK，可直接跨域带Authorization访问）
// 如需覆盖，可用 URL 参数：?apiBase=http://10.1.1.102:8081/api
const DEFAULT_API_BASE = `http://10.1.1.102:8081/api`;
const API_BASE = new URLSearchParams(location.search).get('apiBase')
    || localStorage.getItem('ldApiBase')
    || DEFAULT_API_BASE;

let currentApiBase = API_BASE;   // 当前实际使用的 API 地址，用于设置面板
const APP_VERSION = '1.0.8';
// 自动保存相关（节流）
let autoSaveTimer = null;
const AUTO_SAVE_THROTTLE_MS = 200; // 0 表示立即执行（编辑状态下）
let autoSaveInProgress = false;
let lastAutoSaveTime = 0;
window.lastEditedSegmentId = null;   // 最后一次编辑操作的 segment id
// 备份管理（固定备份布局）
const FIXED_BACKUP_NAME = '__backup_layout__';  // 固定备份布局的名称
let fixedBackupId = null;                       // 固定备份布局的 ID
let backupLayoutId = null;                      // 当前正在编辑的布局 ID
let hasManuallySaved = false;                   // 是否已手动点击 Save
/**
 * 输出当前布局的段数量（用于调试）
 * @param {string} tag 日志标签
 * @param {number} layoutId 布局 ID
 * @param {Array|Map} segments 段数据（数组或 Map）
 */
function logSegmentCount(tag, layoutId, segments) {
    const count = Array.isArray(segments) ? segments.length : (segments?.size ?? 0);
    console.log(`[seg-debug] ${tag} | Layout #${layoutId} has ${count} segment(s)`);
}
/**
 * 初始化固定备份布局（首次运行时创建）
 */
async function ensureFixedBackup() {
    // 尝试从 localStorage 读取已保存的备份 ID
    const savedId = localStorage.getItem('fixedBackupId');
    if (savedId) {
        try {
            // 验证该布局是否存在
            await api.getLayout(Number(savedId));
            fixedBackupId = Number(savedId);
            console.log(`[backup] Using existing fixed backup layout ${fixedBackupId}`);
            return;
        } catch (e) {
            console.warn('[backup] Saved backup ID not found, will recreate');
            localStorage.removeItem('fixedBackupId');
        }
    }

    // 创建固定备份布局（从当前激活的布局复制）
    try {
        const layouts = await api.getLayouts();
        if (layouts.length === 0) {
            console.warn('[backup] No layouts available to create backup');
            return;
        }
        const sourceId = appState.activeLayoutId || layouts[0].id;
        const newBackup = await api.createBackup(sourceId, FIXED_BACKUP_NAME);
        fixedBackupId = newBackup.id;
        localStorage.setItem('fixedBackupId', String(fixedBackupId));
        console.log(`[backup] Created fixed backup layout with ID ${fixedBackupId}`);
    } catch (e) {
        console.error('[backup] Failed to create fixed backup layout', e);
        $.showWarning('Backup system unavailable, changes cannot be reverted', 3000, 'warn');
    }
}

/**
 * 取消当前的自动保存定时器
 */
function cancelAutoSaveTimer() {
    if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
    }
}

/**
 * 调度一次自动保存（节流）
 */
function scheduleAutoSave() {
    if (!DEFER_PUT_UNTIL_SAVE) return;
    if (!appState.customDirty) return;
   
    const now = Date.now();
    const timeSinceLast = now - lastAutoSaveTime;
    
    if (timeSinceLast >= AUTO_SAVE_THROTTLE_MS) {
        executeAutoSave();
    } else {
        cancelAutoSaveTimer();
        autoSaveTimer = setTimeout(() => {
            autoSaveTimer = null;
            executeAutoSave();
        }, AUTO_SAVE_THROTTLE_MS - timeSinceLast);
    }
}

async function executeAutoSave() {
    if (autoSaveInProgress) return;
    if (!appState.customDirty) return;
    
    autoSaveInProgress = true;
    try {
        await commitCanvasEditsToDevice(currentLayoutId);
        lastAutoSaveTime = Date.now();
    } catch (e) {
        handleApiError('autoSave', e, {
            userMessage: 'Auto-save failed',
            warningDuration: 2500
        });
    } finally {
        autoSaveInProgress = false;
        if (appState.customDirty) {
            scheduleAutoSave();
        }
    }
}
/**
 * 激活布局（带重试）
 */
async function applyLayoutAsActive(layoutId) {
    if (!Number.isFinite(layoutId)) return;
    return await runSingleFlight('applyLayoutAsActive', async () => {
        const maxRetries = 2;          // 额外重试次数
        let lastError;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                await api.setActiveLayout(layoutId);
                lastError = null;
                break;                 // 成功，退出循环
            } catch (e) {
                lastError = e;
                if (attempt < maxRetries) {
                    // 递增等待，给设备缓冲时间
                    await sleep(500 * (attempt + 1));
                }
            }
        }

        if (lastError) {
            handleApiError('layout.activate', lastError, {
                userMessage: 'Activation failed: device rejected or auth failed',
                warningDuration: 2500,
            });
            throw lastError;
        }

        // 验证激活结果
        try {
            const active = await api.getActiveLayout();
            appState.activeLayoutId = active.id;
            if (Number(active.id) !== Number(layoutId)) {
                $.showWarning(`Activation did not take effect: current active layout is #${active.id}`);
            } else {
                $.showWarning('Layout activated', 2000, 'success');
            }
        } catch (e) {
            // 如果验证失败，也认为是激活成功，避免流程中断
            appState.activeLayoutId = layoutId;
            handleApiError('layout.activate.verify', e, {
                userMessage: 'Activation requested, but cannot verify current active layout',
                warningDuration: 2500,
                logLevel: 'warn',
            });
        }

        // 更新当前布局 ID
        if (Number.isFinite(appState.activeLayoutId)) {
            currentLayoutId = appState.activeLayoutId;
        } else {
            currentLayoutId = layoutId;
        }

        // 刷新相关界面
        if (appState.view === 'custom') {
            await renderLayoutsTemplatesList();
            scrollToLayoutInSidebar(currentLayoutId);
        } else if (appState.view === 'layouts') {
            await renderLayoutsPage();
        }
    });
}
/**
 * 进入布局编辑（创建备份，带重试）
 */
async function enterLayoutWithBackup(layoutId) {
    // 先退出前一个布局的编辑状态（内部会刷新画布）
    if (backupLayoutId) {
        await exitCurrentLayout();
    }

    // 确保固定备份布局存在
    if (!fixedBackupId) {
        await ensureFixedBackup();
        if (!fixedBackupId) {
            $.showWarning('Backup unavailable, edits are permanent', 2500, 'warn');
            await applyLayoutAsActive(layoutId);
            enableEditMode(true);
            if (appState.view !== 'custom') showView('custom');
            await enterCustomView({ skipTemplatesRefresh: true });
            const layout = await api.getLayout(layoutId).catch(() => appState.layoutCache.get(layoutId));
            if (layout) {
                appState.layoutCache.set(layoutId, layout);
                logSegmentCount('enterEdit', layoutId, layout.segments);
                renderLayout(layout);
            }
            scheduleTemplatesRefresh();
            return;
        }
    }

    // 将当前布局内容覆盖到固定备份（最多重试两次）
    let backupSuccess = false;
    for (let attempt = 0; attempt <= 2; attempt++) {
        try {
            console.log(`[backup] Saving snapshot of layout ${layoutId} to fixed backup ${fixedBackupId} (attempt ${attempt + 1})`);
            await api.restoreFromBackup(fixedBackupId, layoutId);
            backupSuccess = true;
            break;
        } catch (e) {
            if (attempt < 2) {
                console.warn(`[backup] Backup attempt ${attempt + 1} failed, retrying in 300ms...`);
                await sleep(300);
            } else {
                console.warn('[backup] Failed to update fixed backup, continuing without backup', e);
                $.showWarning('Cannot create backup, changes will be permanent', 2000, 'warn');
            }
        }
    }

    // 激活布局
    try {
        await applyLayoutAsActive(layoutId);
    } catch (e) {
        handleApiError('enterLayout.activate', e, {
            userMessage: 'Failed to activate layout, edit may still work',
            warningDuration: 2500
        });
    }

    backupLayoutId = layoutId;
    hasManuallySaved = false;
    enableEditMode(true);

    if (appState.view !== 'custom') {
        showView('custom');
    }
    await enterCustomView({ skipTemplatesRefresh: true });

    // 强制从设备拉取最新数据，不使用旧缓存
    let layout = null;
    try {
        layout = await api.getLayout(layoutId);
        if (layout && Number.isFinite(layout.id)) {
            appState.layoutCache.set(layoutId, layout);
        }
    } catch (e) {
        console.warn('Failed to get fresh layout, using cache if available');
        layout = appState.layoutCache.get(layoutId);
    }
    if (!layout) {
        handleApiError('enterLayout.getLayout', new Error(`Layout ${layoutId} not found`), {
            userMessage: 'Failed to load layout'
        });
        return;
    }

    renderLayout(layout);
    scheduleTemplatesRefresh();
    console.log(`[backup] Entered edit mode for layout ${layoutId}`);
}
/**
 * 退出当前布局（恢复或删除备份，并刷新画布）
 */
/**
 * 退出当前布局（恢复或删除备份，并刷新画布）
 */
async function exitCurrentLayout() {
    const currentId = backupLayoutId;   // 当前正在编辑的布局 ID
    if (!currentId) return;

    if (!hasManuallySaved && fixedBackupId) {
        try {
            console.log(`[backup] Restoring layout ${currentId} from fixed backup ${fixedBackupId}`);
            await api.restoreFromBackup(currentId, fixedBackupId);
            $.showWarning('Changes discarded, layout restored', 2000, 'warn');

            // ====== 关键：强制从设备拉取最新数据，清除所有缓存 ======
            // 1. 清除布局缓存
            appState.layoutCache.delete(currentId);
            // 2. 重新获取设备端的真实布局
            const freshLayout = await api.getLayout(currentId);
            if (freshLayout && Number.isFinite(freshLayout.id)) {
                appState.layoutCache.set(currentId, freshLayout);
            }
            // 3. 如果当前画布正在显示该布局，立即刷新画布
            if (appState.view === 'custom' && currentLayoutId === currentId) {
                const layout = appState.layoutCache.get(currentId) || freshLayout;
                if (layout) {
                    renderLayout(layout);
                }
            }
            // =====================================================
        } catch (e) {
            handleApiError('exit.restore', e, {
                userMessage: 'Failed to restore layout, changes may be permanent',
                warningDuration: 4000
            });
        }
    } else if (hasManuallySaved) {
        console.log(`[backup] Manual save confirmed, keeping changes`);
        // 即使手动保存，也刷新一次缓存，确保数据一致
        try {
            const freshLayout = await api.getLayout(currentId);
            if (freshLayout && Number.isFinite(freshLayout.id)) {
                appState.layoutCache.set(currentId, freshLayout);
                if (appState.view === 'custom' && currentLayoutId === currentId) {
                    renderLayout(freshLayout);
                }
            }
        } catch (e) {
            debugWarn('Failed to refresh layout after manual save', e);
        }
    }

    // ========== 新增：退出时清理当前布局的基线和画布 ==========
    customBaselineByLayoutId.delete(currentId);
    // 清空画布上的所有段，避免残留幽灵元素
    const canvas = $.get('.layout-canvas-inner');
    if (canvas) {
        canvas.querySelectorAll('.layout-segment').forEach(el => el.remove());
        invalidateSegmentsCache();
    }
    // ==========================================================

    backupLayoutId = null;
    hasManuallySaved = false;
    enableEditMode(false);
}
function enableEditMode(enabled) {
    const saveBtn = $.get('.view-custom .save-circle[data-action="save"]');
    if (saveBtn) {
        saveBtn.style.pointerEvents = enabled ? 'auto' : 'none';
        saveBtn.style.opacity = enabled ? '1' : '0.5';
    }
}

/**
 * 从完整 API Base URL 中解析出 IP 和端口
 */
function parseHostPortFromBase(baseUrl) {
    try {
        const url = new URL(baseUrl);
        let host = url.hostname;
        let port = url.port || (url.protocol === 'https:' ? '443' : '80');
        return { host, port };
    } catch (e) {
        return { host: '10.1.1.102', port: '8081' };
    }
}

function buildApiBase(host, port) {
    const cleanHost = String(host).trim();
    const cleanPort = String(port).trim().replace(/\D/g, '');
    const finalPort = cleanPort || '8081';
    return `http://${cleanHost}:${finalPort}/api`;
}

async function updateApiBase(newBase) {
    if (newBase === currentApiBase) return;
    currentApiBase = newBase;
    localStorage.setItem('ldApiBase', newBase);
    
    if (apiRaw && apiRaw._abortControllers) {
        Object.values(apiRaw._abortControllers).forEach(ctrl => {
            try { ctrl.abort(); } catch (_) {}
        });
    }
    
    apiRaw = createRealApi();
    api = createCachedApi(apiRaw, { getCho: () => String(choState.cho || '') });
    
    api = {
        ...api,
        addSegment: withQueue(api.addSegment.bind(api), (layoutId) => layoutId),
        deleteSegment: withQueue(api.deleteSegment.bind(api), (layoutId) => layoutId),
        updateSegment: withQueue(api.updateSegment.bind(api), (layoutId) => layoutId),
        updateSegmentNow: withQueue(api.updateSegmentNow.bind(api), (layoutId) => layoutId),
        saveLayout: withQueue(api.saveLayout.bind(api), (layout) => layout.id),
        setActiveLayout: withQueue(api.setActiveLayout.bind(api), (layoutId) => layoutId),
        copyLayout: withQueue(api.copyLayout.bind(api), (sourceId) => sourceId),
        renameLayout: withQueue(api.renameLayout.bind(api), (layoutId) => layoutId),
        deleteLayout: withQueue(api.deleteLayout.bind(api), (layoutId) => layoutId),
    };
    
    appState.layouts = [];
    appState.instances = [];
    appState.inputs = [];
    appState.layoutCache.clear();
    customBaselineByLayoutId.clear();
    appState.customDirty = false;
    
    try {
        await initLayouts();
        await rerenderCurrentView();
        $.showWarning('Device address updated, reconnected successfully', 2000, 'success');
    } catch (e) {
        handleApiError('settings.updateApiBase', e, {
            userMessage: 'Failed to connect to new device address, check IP/port',
            warningDuration: 4000,
        });
    }
}

const authState = {
    basic: sessionStorage.getItem('ldBasicAuth') || 'dm0yNToxMjM0NQ==',
};

if (!sessionStorage.getItem('ldBasicAuth')) {
    sessionStorage.setItem('ldBasicAuth', authState.basic);
}

// =========================
// 心跳与变更检测（cflag）
// =========================
let heartbeatInterval = null;
let lastCflag = null;

async function fetchCflag() {
    try {
        const url = buildUrl('/heartbeat');
        const response = await fetch(url, { headers: { Authorization: getAuthHeader() } });
        if (!response.ok) throw new Error(`Heartbeat failed: ${response.status}`);
        const data = await response.json();
        const cflag = Number(data.cflag);
        if (isNaN(cflag)) throw new Error('Invalid cflag');
        return cflag;
    } catch (err) {
        console.warn('Failed to fetch cflag', err);
        return null;
    }
}

function startHeartbeat(onDataChanged, intervalMs = 5000) {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
    heartbeatInterval = setInterval(async () => {
        const newCflag = await fetchCflag();
        if (newCflag !== null && lastCflag !== null && newCflag !== lastCflag) {
            console.log(`[heartbeat] cflag changed from ${lastCflag} to ${newCflag}, triggering data refresh`);
            if (typeof onDataChanged === 'function') await onDataChanged();
        }
        lastCflag = newCflag;
    }, intervalMs);
}

function stopHeartbeat() {
    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
}

// =========================
// 输出通道（cho）
// =========================
const choState = {
    cho: sessionStorage.getItem('ldCho') || '2',
};
if (!sessionStorage.getItem('ldCho')) sessionStorage.setItem('ldCho', choState.cho);

if (!['1', '2', '3'].includes(choState.cho)) {
    console.warn(`Invalid cho "${choState.cho}" in storage, resetting to "2".`);
    choState.cho = '2';
    sessionStorage.setItem('ldCho', '2');
}

function withChoQuery(query) {
    const q = Object.assign({}, query || {});
    if (choState.cho) q.cho = String(choState.cho);
    return q;
}

function buildUrl(path, query) {
    const rel = String(path || '').replace(/^\/+/, '');
    const base = API_BASE.endsWith('/') ? API_BASE : (API_BASE + '/');
    const url = new URL(rel, base);

    if (choState.cho && ['1', '2', '3'].includes(choState.cho)) {
        url.searchParams.set('cho', String(choState.cho));
    } else {
        console.warn('buildUrl: choState.cho is invalid or missing', choState.cho);
    }

    const finalQuery = withChoQuery(query);
    Object.entries(finalQuery).forEach(([k, v]) => {
        if (k === 'cho') return;
        if (v === undefined || v === null) return;
        url.searchParams.set(k, String(v));
    });

    return url.toString();
}

async function setCho(cho) {
    const newCho = String(cho);
    if (!['1', '2', '3'].includes(newCho)) {
        console.warn('Invalid cho requested:', newCho, 'ignored');
        return false;
    }

    choState.cho = newCho;
    sessionStorage.setItem('ldCho', choState.cho);
    console.log(`Output channel switched to ${choState.cho}`);

    const btns = document.querySelectorAll('#choSwitcher .ws-btn');
    btns.forEach(btn => {
        const id = btn.getAttribute('data-cho');
        btn.classList.toggle('active', String(id) === String(choState.cho));
    });

    await scheduleChoReload();
    return true;
}

function getCurrentCho() {
    return choState.cho;
}

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();

    try {
        await initLayouts();
        await ensureFixedBackup();  // 新增：初始化固定备份布局
    } catch (_) {
        return;
    }

    showView('layouts');
    await renderLayoutsPage();
});

function getAuthHeader() {
    return authState.basic ? `Basic ${authState.basic}` : '';
}

// 从 Utils 获取工具函数
const {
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
    mapErrorToUserMessage
} = window.Utils;

const singleFlightTasks = new Map();
let latestLayoutDetailReqToken = 0;
const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
const runSingleFlight = (key, runner) => {
    const k = String(key || '');
    if (singleFlightTasks.has(k)) return singleFlightTasks.get(k);
    const p = Promise.resolve()
        .then(() => runner())
        .finally(() => {
            if (singleFlightTasks.get(k) === p) singleFlightTasks.delete(k);
        });
    singleFlightTasks.set(k, p);
    return p;
};
const debugPerf = (label, startMs) => {
    if (!startMs) return;
    debugLog(`[perf] ${label}`, `${Math.max(0, nowMs() - startMs).toFixed(1)}ms`);
};
const debugStateSnapshot = (tag) => {
    debugLog('[state.snapshot]', tag, {
        layouts: Array.isArray(appState && appState.layouts) ? appState.layouts.length : 0,
        instances: Array.isArray(appState && appState.instances) ? appState.instances.length : 0,
        layoutCache: (appState && appState.layoutCache && typeof appState.layoutCache.size === 'number')
            ? appState.layoutCache.size
            : 0,
        customBaseline: (typeof customBaselineByLayoutId !== 'undefined' && customBaselineByLayoutId)
            ? customBaselineByLayoutId.size
            : 0,
    });
};
const nextLayoutDetailReqToken = () => {
    latestLayoutDetailReqToken += 1;
    return latestLayoutDetailReqToken;
};
const isLatestLayoutDetailReqToken = (token) => Number(token) === Number(latestLayoutDetailReqToken);

// =========================
// 常量定义
// =========================
const CONSTANTS = {
    SCALE_20P: 0.30,
    BASE_W: 0.25,
    DEFAULT_W: 0.25,
    DEFAULT_H: 0.20,
    MIN_N: 0.05,
    DROP_OFFSETS: [0, 0.02, -0.02, 0.05, -0.05, 0.1, -0.1, 0.15, -0.15, 0.2, -0.2, 0.3, -0.3],
    SEGMENTS_CACHE_TTL: 1000,
};

let APP_PAUSED = false;
document.addEventListener('visibilitychange', () => {
    APP_PAUSED = document.hidden;
});

async function rerenderCurrentView() {
    if (appState.view === 'layouts') {
        await renderLayoutsPage();
    } else if (appState.view === 'filters') {
        await renderFiltersPage();
    } else if (appState.view === 'matching') {
        await renderMatchingPage();
    } else if (appState.view === 'custom') {
        renderInputSources();
    }
}

const scheduleChoReload = debounce(async () => {
    if (APP_PAUSED) return;
    const t0 = nowMs();

    try {
        if (api && api._clearAllCache) api._clearAllCache();
        appState.layoutCache && appState.layoutCache.clear && appState.layoutCache.clear();
        customBaselineByLayoutId.clear();
        appState.customDirty = false;
        appState.layouts = [];
        appState.instances = [];
        appState.inputs = [];
        appState.activeLayoutId = null;

        await initLayouts();
        await rerenderCurrentView();
        debugStateSnapshot('cho.reload');
    } catch (e) {
        handleApiError('cho.reload', e, {
            userMessage: 'Failed to switch output channel: check network/device status',
            warningDuration: 3000,
        });
    } finally {
        debugPerf('cho.reload', t0);
    }
}, 250);

// =========================
// UI/错误处理工具
// =========================
const $ = createDollarUtil();
const ui = createDialogApi();
const errorCatalog = createErrorMessageCatalog();
const handleApiError = createHandleApiError({
    catalog: errorCatalog,
    showWarning: (message, duration, type) => $.showWarning(message, duration, type),
});

// =========================
// API 请求基础层
// =========================
const apiService = window.ApiService;
if (!apiService || typeof apiService.createRequestClient !== 'function') {
    throw new Error('ApiService not found. Please load api-service.js before renderer.js');
}

const {
    requestText,
    setRequestScope,
    cancelScopeRequests,
} = apiService.createRequestClient({
    apiBase: API_BASE,
    retry,
    maxConcurrentRequests: 8,
    maxConcurrentByGroup: {
        default: 8,
        segments: 10,
        layouts: 4,
        metadata: 2,
    },
    timeoutMs: 5000,
    getUrl: (path, query) => buildUrl(path, query),
    getAuthHeader,
    askCredentials: async () => {
        const user = await ui.prompt('Basic Auth required. Enter username:', { title: 'Authentication' });
        if (user === null) return null;
        const pass = await ui.prompt('Enter password:', { title: 'Authentication', password: true });
        if (pass === null) return null;
        return { user, pass };
    },
    persistBasicAuth: (basic) => {
        authState.basic = basic;
        sessionStorage.setItem('ldBasicAuth', basic);
    },
});

// =========================
// Layout API 组装层
// =========================
const layoutApi = window.LayoutApi;
if (!layoutApi) {
    throw new Error('LayoutApi not found. Please load layout-api.js before renderer.js');
}
const createCachedApi = layoutApi.createCachedApi;
const createRealApi = () => layoutApi.createRealApi({
    requestText,
    retry,
    getCho: () => String(choState.cho || ''),
});

let apiRaw = createRealApi();
let api = createCachedApi(apiRaw, { getCho: () => String(choState.cho || '') });

// =========================
// 写操作队列
// =========================
const writeQueue = new Map();

async function enqueueWrite(layoutId, operation) {
    const key = String(layoutId);
    const prev = writeQueue.get(key) || Promise.resolve();
    const next = prev.then(() => operation()).finally(() => {
        if (writeQueue.get(key) === next) {
            writeQueue.delete(key);
        }
    });
    writeQueue.set(key, next);
    return next;
}

function withQueue(fn, getLayoutId) {
    return async (...args) => {
        const layoutId = getLayoutId(...args);
        if (!Number.isFinite(Number(layoutId))) {
            return fn(...args);
        }
        return enqueueWrite(layoutId, () => fn(...args));
    };
}

const queuedApi = {
    ...api,
    addSegment: withQueue(api.addSegment.bind(api), (layoutId) => layoutId),
    deleteSegment: withQueue(api.deleteSegment.bind(api), (layoutId) => layoutId),
    updateSegment: withQueue(api.updateSegment.bind(api), (layoutId) => layoutId),
    updateSegmentNow: withQueue(api.updateSegmentNow.bind(api), (layoutId) => layoutId),
    saveLayout: withQueue(api.saveLayout.bind(api), (layout) => layout.id),
    setActiveLayout: withQueue(api.setActiveLayout.bind(api), (layoutId) => layoutId),
    copyLayout: withQueue(api.copyLayout.bind(api), (sourceId) => sourceId),
    renameLayout: withQueue(api.renameLayout.bind(api), (layoutId) => layoutId),
    deleteLayout: withQueue(api.deleteLayout.bind(api), (layoutId) => layoutId),
};

api = queuedApi;

// 拖拽状态
let dragState = {
    isDragging: false,
    dragSource: null,
    dragPreview: null,
    dragPayload: null,
    startX: 0,
    startY: 0,
    canvasOuter: null,
    canvasInner: null,
    canvasOuterRect: null,
    canvasInnerRect: null,
    canvasContentW: 0,
    canvasContentH: 0,
    canvasBorderX: 0,
    canvasBorderY: 0,
    isOverCanvas: false,
    lastHoverSeg: null,
    rafId: 0,
    lastMoveEvent: null,
    lastPreviewLeft: null,
    lastPreviewTop: null,
    lastHitTestX: null,
    lastHitTestY: null,
    placeholderEl: null,
    placeholderKey: '',
};

let listenersBound = false;
let renderTokenSeed = 0;
let renderTokens = {
    layouts: 0,
    templates: 0,
    filters: 0,
    matching: 0,
};

function beginRenderToken(key) {
    const token = ++renderTokenSeed;
    renderTokens[key] = token;
    return token;
}

function isRenderTokenAlive(key, token) {
    return renderTokens[key] === token;
}

function resetDragUI() {
    dragState.isDragging = false;
    if (dragState.dragSource) dragState.dragSource.classList.remove('dragging');
    dragState.dragSource = null;
    dragState.dragPayload = null;

    if (dragState.rafId) {
        try { cancelAnimationFrame(dragState.rafId); } catch (_) {}
        dragState.rafId = 0;
    }
    dragState.lastMoveEvent = null;
    dragState.lastPreviewLeft = null;
    dragState.lastPreviewTop = null;
    dragState.lastHitTestX = null;
    dragState.lastHitTestY = null;
    dragState.placeholderKey = '';

    const preview = $.id('dragPreview');
    if (preview) {
        preview.style.display = 'none';
        preview.innerHTML = '';
    }
    const placeholder = dragState.placeholderEl || $.id('dropPlaceholder');
    if (placeholder) placeholder.style.display = 'none';
    dragState.placeholderEl = placeholder || null;
    dragState.dragPreview = null;

    document.body.classList.remove('dragging-cursor');
    document.body.classList.remove('dragging-mode');
    const canvasOuter = dragState.canvasOuter || $.get('.layout-canvas');
    if (canvasOuter) canvasOuter.classList.remove('drop-target');

    if (dragState.lastHoverSeg) {
        dragState.lastHoverSeg.classList.remove('drop-hover');
    }
    dragState.lastHoverSeg = null;
    dragState.isOverCanvas = false;
    dragState.canvasOuter = null;
    dragState.canvasInner = null;
    dragState.canvasOuterRect = null;
    dragState.canvasInnerRect = null;
    dragState.canvasContentW = 0;
    dragState.canvasContentH = 0;
    dragState.canvasBorderX = 0;
    dragState.canvasBorderY = 0;

    $.all('.layout-segment.drop-hover').forEach(s => s.classList.remove('drop-hover'));
}

function refreshDragCanvasMetrics() {
    const canvasOuter = dragState.canvasOuter || (dragState.canvasOuter = $.get('.layout-canvas'));
    const canvasInner = dragState.canvasInner || (dragState.canvasInner = $.get('.layout-canvas-inner'));
    if (!canvasOuter || !canvasInner) {
        dragState.canvasOuterRect = null;
        dragState.canvasInnerRect = null;
        dragState.canvasBorderX = 0;
        dragState.canvasBorderY = 0;
        return false;
    }
    dragState.canvasOuterRect = canvasOuter.getBoundingClientRect();
    dragState.canvasInnerRect = canvasInner.getBoundingClientRect();
    dragState.canvasContentW = Math.max(1, canvasInner.clientWidth || 0);
    dragState.canvasContentH = Math.max(1, canvasInner.clientHeight || 0);
    dragState.canvasBorderX = canvasInner.clientLeft || 0;
    dragState.canvasBorderY = canvasInner.clientTop || 0;
    return true;
}

function updateDropPlaceholder(next) {
    const placeholder = dragState.placeholderEl || $.id('dropPlaceholder');
    if (!placeholder) return;
    dragState.placeholderEl = placeholder;

    if (!next) {
        if (dragState.placeholderKey) {
            placeholder.style.display = 'none';
            dragState.placeholderKey = '';
        }
        return;
    }

    const key = [
        next.mode,
        Math.round(next.left),
        Math.round(next.top),
        Math.round(next.width),
        Math.round(next.height),
    ].join('|');
    if (key === dragState.placeholderKey) return;
    dragState.placeholderKey = key;

    placeholder.style.display = 'block';
    placeholder.style.left = `${Math.round(next.left)}px`;
    placeholder.style.top = `${Math.round(next.top)}px`;
    placeholder.style.width = `${Math.round(next.width)}px`;
    placeholder.style.height = `${Math.round(next.height)}px`;
    if (next.mode === 'ok') {
        placeholder.style.borderColor = '#00ff00';
        placeholder.style.background = 'rgba(0, 255, 0, 0.1)';
        placeholder.style.borderStyle = 'dashed';
    } else {
        placeholder.style.borderColor = '#ff0000';
        placeholder.style.background = 'rgba(255, 0, 0, 0.2)';
        placeholder.style.borderStyle = 'solid';
    }
}

let currentLayoutId = 1;
const DEFER_PUT_UNTIL_SAVE = true;

const customBaselineByLayoutId = new Map();
let tempSegmentIdSeq = -1;

const appState = {
    view: 'layouts',
    layouts: [],
    instances: [],
    inputs: [],
    activeLayoutId: null,
    layoutsEdit: false,
    selectedLayoutId: null,
    selectedFilterIds: new Set(),
    matchingLayouts: [],
    matchingSelectedId: null,
    layoutCache: new Map(),
    customDirty: false,
};

function markCustomDirty() {
    appState.customDirty = true;
    scheduleAutoSave();
}

function allocTempSegmentId() {
    return tempSegmentIdSeq--;
}

function setCustomBaseline(layout) {
    if (!layout || !Number.isFinite(Number(layout.id))) return;
    const segMap = new Map();
    (layout.segments || []).forEach((s) => {
        const id = Number(s.id);
        if (!Number.isFinite(id)) return;
        const nr = normalizeSegmentRect(s);
        const dev = uRectToDevRectSafe(nr, true);
        segMap.set(id, { id, instance: Number(s.instance), ...dev });
    });
    customBaselineByLayoutId.set(Number(layout.id), segMap);
    appState.customDirty = false;
}

function snapshotCanvasSegmentsDev() {
    const segEls = Array.from($.all('.layout-canvas-inner .layout-segment'));
    return segEls.map((el) => {
        const id = parseInt(el.getAttribute('data-segment-id') || 'NaN', 10);
        const instanceId = parseInt(el.getAttribute('data-instance-id') || 'NaN', 10);
        const uRect = getURectFromEl(el);
        const dev = uRectToDevRectSafe(uRect, true);
        return { el, id, instance: instanceId, ...dev };
    });
}

async function commitCanvasEditsToDevice(layoutId) {
    const lid = Number(layoutId);
    if (!Number.isFinite(lid)) return;

    cancelAutoSaveTimer();

    // 可选：检查外部变更
    const currentCflag = await fetchCflag();
    if (currentCflag !== null && lastCflag !== null && currentCflag !== lastCflag) {
        console.warn('[save] Data changed externally, refreshing layout and aborting save');
        $.showWarning('Layout was changed by another user/process. Refreshing...', 2000, 'warn');
        await scheduleChoReload();
        return;
    }

    const updateSeg = (api && typeof api.updateSegmentNow === 'function')
        ? api.updateSegmentNow.bind(api)
        : api.updateSegment.bind(api);

    const failed = { deletes: [], updates: [], adds: [] };
    const OPERATION_DELAY_MS = 300;

    // 先获取设备最新布局，作为可靠的基线
    let freshLayout;
    try {
        freshLayout = await api.getLayout(lid);
        setCustomBaseline(freshLayout);
        console.log(`[save] Refreshed baseline for layout ${lid}, segments: ${freshLayout.segments?.length || 0}`);
    } catch (e) {
        handleApiError('segment.refreshBaseline', e, {
            userMessage: 'Failed to refresh layout before save, may cause conflicts',
            warningDuration: 2500,
        });
    }

    // 基线使用 let，以便删除后更新
    let baseline = customBaselineByLayoutId.get(lid) || new Map();
    const cur = snapshotCanvasSegmentsDev();
    const curReal = new Map(cur.filter(s => Number.isFinite(s.id) && s.id >= 0).map(s => [s.id, s]));
    const curTemp = cur.filter(s => Number.isFinite(s.id) && s.id < 0);

    console.log(`[save] Baseline: ${baseline.size} segments, Canvas real: ${curReal.size}, temp: ${curTemp.length}`);

    // ========== 智能重试函数 ==========
    const withRetry = async (fn, context, id) => {
        let lastErr;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                const result = await fn();
                console.log(`[save] ${context} ${id} succeeded on attempt ${attempt}`);
                return result;
            } catch (err) {
                lastErr = err;
                const status = getHttpStatusFromError(err);
                if (status === 404) {
                    console.warn(`[save] ${context} ${id} got 404, aborting retries`);
                    throw err;
                }
                if (status === 400 && attempt >= 2) {
                    console.warn(`[save] ${context} ${id} 400 persisted, aborting retries`);
                    throw err;
                }
                console.warn(`[save] ${context} ${id} failed attempt ${attempt}/3, status: ${status}, error: ${err.message || err}`);
                if (attempt < 3) {
                    const delay = 100 * Math.pow(1.5, attempt - 1);
                    await sleep(delay);
                }
            }
        }
        throw lastErr;
    };

    // ========== 删除 ==========
    const toDeleteLegacyIds = Array.from(baseline.keys()).filter(id => !curReal.has(id));
    console.log(`[save] Segments to delete (legacy IDs): ${toDeleteLegacyIds.join(',')}`);

    const deleteCandidates = toDeleteLegacyIds.map(legacyId => {
        const baselineSeg = baseline.get(legacyId);
        if (!baselineSeg) return null;
        return {
            legacyId,
            x: baselineSeg.x,
            y: baselineSeg.y,
            width: baselineSeg.width,
            height: baselineSeg.height,
            instance: baselineSeg.instance,
        };
    }).filter(Boolean);

    deleteCandidates.sort((a, b) => b.legacyId - a.legacyId);

    for (const candidate of deleteCandidates) {
        const targetId = candidate.legacyId;
        let deleteSuccess = false;
        let lastError = null;

        try {
            await api.deleteSegment(lid, targetId);
            console.log(`[save] Deleted segment ${targetId} directly by legacyId`);
            deleteSuccess = true;
        } catch (err) {
            const status = getHttpStatusFromError(err);
            if (status === 404) {
                console.log(`[save] Segment ${targetId} already deleted on device`);
                deleteSuccess = true;
            } else {
                console.warn(`[save] Segment ${targetId} not deleted, trying coordinate match...`);
                let currentDeviceLayout;
                try {
                    currentDeviceLayout = await api.getLayout(lid);
                } catch (e) {
                    console.warn(`[save] Failed to fetch device layout for coordinate match, skipping.`);
                    lastError = err;
                    deleteSuccess = false;
                }
                if (currentDeviceLayout) {
                    const matchedSeg = (currentDeviceLayout.segments || []).find(seg =>
                        Math.abs(seg.x - candidate.x) < 0.5 &&
                        Math.abs(seg.y - candidate.y) < 0.5 &&
                        Math.abs(seg.width - candidate.width) < 0.5 &&
                        Math.abs(seg.height - candidate.height) < 0.5 &&
                        Number(seg.instance) === Number(candidate.instance)
                    );
                    if (matchedSeg) {
                        try {
                            await api.deleteSegment(lid, matchedSeg.id);
                            console.log(`[save] Deleted segment ${matchedSeg.id} by coordinate match (legacy ${targetId})`);
                            deleteSuccess = true;
                        } catch (e2) {
                            lastError = e2;
                            deleteSuccess = false;
                        }
                    } else {
                        console.warn(`[save] Coordinate match failed for legacy ${targetId}, treating as gone.`);
                        deleteSuccess = true;
                    }
                }
            }
        }

        if (!deleteSuccess) {
            failed.deletes.push({ legacyId: targetId, error: lastError });
        } else {
            // 删除成功后立即刷新整个布局
            try {
                const updatedLayout = await api.getLayout(lid);
                setCustomBaseline(updatedLayout);
                const cached = appState.layoutCache.get(lid) || { id: lid, name: '' };
                cached.segments = updatedLayout.segments;
                appState.layoutCache.set(lid, cached);
                baseline = customBaselineByLayoutId.get(lid) || new Map();
                renderLayout(updatedLayout);
                console.log(`[save] Refreshed UI after deleting segment ${targetId}`);
            } catch (e) {
                console.warn('[save] Failed to refresh after delete, rolling back DOM', e);
                const segEl = document.querySelector(`.layout-canvas-inner .layout-segment[data-segment-id="${targetId}"]`);
                if (segEl) {
                    segEl.remove();
                    invalidateSegmentsCache();
                }
            }
        }
        await sleep(OPERATION_DELAY_MS);
    }

    const curAfterDeletes = snapshotCanvasSegmentsDev();
    const curRealAfter = new Map(curAfterDeletes.filter(s => Number.isFinite(s.id) && s.id >= 0).map(s => [s.id, s]));
    const curTempAfter = curAfterDeletes.filter(s => Number.isFinite(s.id) && s.id < 0);

    // ========== 更新 ==========
    const toUpdate = [];
    for (const [id, s] of curRealAfter.entries()) {
        const b = baseline.get(id);
        if (!b) continue;
        const changed = Number(b.instance) !== Number(s.instance) ||
                        Number(b.x) !== Number(s.x) ||
                        Number(b.y) !== Number(s.y) ||
                        Number(b.width) !== Number(s.width) ||
                        Number(b.height) !== Number(s.height);
        if (changed) toUpdate.push({ id, s, b });
    }
    console.log(`[save] Segments to update: ${toUpdate.map(x => x.id).join(',')}`);
    for (const { id, s, b } of toUpdate) {
        const instanceChanged = Number(b.instance) !== Number(s.instance);
        const rectChanged = Number(b.x) !== Number(s.x) || Number(b.y) !== Number(s.y) ||
                            Number(b.width) !== Number(s.width) || Number(b.height) !== Number(s.height);
        if (!instanceChanged && !rectChanged) continue;

        try {
            await withRetry(async () => {
                if (instanceChanged && rectChanged) {
                    console.log(`[save] Updating segment ${id}: instance + rect`);
                    await updateSeg(lid, id, { instance: s.instance, x: s.x, y: s.y, width: s.width, height: s.height });
                } else if (rectChanged) {
                    console.log(`[save] Updating segment ${id}: rect only`);
                    await updateSeg(lid, id, { x: s.x, y: s.y, width: s.width, height: s.height });
                } else {
                    console.log(`[save] Updating segment ${id}: instance only`);
                    await updateSeg(lid, id, { instance: s.instance });
                }
            }, 'update', id);
        } catch (err) {
            failed.updates.push({ id, error: err });
            console.error(`[save] Update segment ${id} failed:`, err);

            const segEl = document.querySelector(`.layout-canvas-inner .layout-segment[data-segment-id="${id}"]`);
            if (segEl && b) {
                setElFromURect(segEl, {
                    x: dev2nX(b.x),
                    y: dev2nY(b.y),
                    width: dev2nW(b.width),
                    height: dev2nH(b.height),
                });
                if (Number(b.instance) !== Number(s.instance)) {
                    segEl.setAttribute('data-instance-id', String(b.instance));
                    segEl.classList.remove('blue', 'gray');
                    segEl.classList.add(b.instance % 2 === 0 ? 'blue' : 'gray');
                    const labelDiv = segEl.querySelector(':scope > div');
                    if (labelDiv) {
                        labelDiv.innerHTML = getInstanceName(b.instance);
                    }
                }
            }

            const status = getHttpStatusFromError(err);
            if (status === 404) {
                baseline.delete(id);
                console.log(`[save] Removed segment ${id} from baseline due to 404`);
                if (segEl) {
                    segEl.remove();
                    invalidateSegmentsCache();
                }
            }
        }
        await sleep(OPERATION_DELAY_MS);
    }

    // ========== 添加 ==========
    console.log(`[save] Segments to add: ${curTempAfter.length}`);
    for (let i = 0; i < curTempAfter.length; i++) {
        const s = curTempAfter[i];
        try {
            console.log(`[save] Adding segment: instance=${s.instance}, rect=${s.x},${s.y},${s.width},${s.height}`);
            const res = await withRetry(() => api.addSegment(lid, {
                instance: s.instance,
                x: s.x,
                y: s.y,
                width: s.width,
                height: s.height
            }), 'add', i);
            const freshLayoutAfter = await api.getLayout(lid);
            const added = freshLayoutAfter.segments.find(seg =>
                seg.x === s.x && seg.y === s.y &&
                seg.width === s.width && seg.height === s.height &&
                seg.instance === s.instance
            );
            const newId = added ? added.id : (res && res.id);
            if (Number.isFinite(newId) && s.el) {
                s.el.setAttribute('data-segment-id', String(newId));
                console.log(`[save] Added segment, new ID: ${newId}`);
            } else {
                failed.adds.push({ seg: s, err: new Error('Unable to determine new segment ID') });
            }
        } catch (err) {
            failed.adds.push({ seg: s, err });
            console.error(`[save] Add segment failed:`, err);
        }
        await sleep(OPERATION_DELAY_MS);
    }

     // ========== 更新基线并强制刷新画布（使用提交后的坐标，避免设备修正） ==========
     try {
        // 重新拉取设备数据作为可靠的基线，但不直接用于渲染
        const finalDeviceLayout = await api.getLayout(lid);
        const newBase = new Map();
        finalDeviceLayout.segments.forEach(s => {
            const dev = { x: s.x, y: s.y, width: s.width, height: s.height };
            newBase.set(s.id, { id: s.id, instance: s.instance, ...dev });
        });
        customBaselineByLayoutId.set(lid, newBase);
        
        const cached = appState.layoutCache.get(lid) || { id: lid, name: '' };
        cached.segments = finalDeviceLayout.segments;
        appState.layoutCache.set(lid, cached);

        // 构建用于渲染的“干净”布局对象，使用画布当前坐标（而非设备返回的可能修正值）
        const canvasSegments = snapshotCanvasSegmentsDev();
        const renderSegments = canvasSegments.map(s => ({
            id: s.id >= 0 ? s.id : s.el.getAttribute('data-segment-id'), // 正数ID或临时ID
            instance: s.instance,
            x: dev2nX(s.x),   // 将设备坐标转回归一化，或直接使用画布上的 uRect？
            y: dev2nY(s.y),
            width: dev2nW(s.width),
            height: dev2nH(s.height),
        })).filter(s => Number.isFinite(s.id));

        // ★ 核心：用画布快照构造临时布局对象，强制画布刷新，且不会产生位移
        const renderLayoutObj = {
            id: lid,
            name: cached.name || '',
            segments: renderSegments,
        };
        // 更新基线到我们提交的坐标（避免下次比较出差异）
        setCustomBaseline(renderLayoutObj);

        // 强制画布与设备端完全同步（使用我们自己的数据，杜绝设备修正带来的抖动）
        renderLayout(renderLayoutObj);

        console.log(`[save] Baseline updated, canvas refreshed from local snapshot.`);
    } catch (e) {
        handleApiError('save.updateBaseline', e, {
            userMessage: 'Failed to refresh baseline after save',
            warningDuration: 3000,
        });
    }

    if (failed.deletes.length || failed.updates.length) {
        const msg = `Save partially failed: delete errors ${failed.deletes.length}, update errors ${failed.updates.length}. Please check device state.`;
        $.showWarning(msg, 3000, 'warn');
        console.warn(msg, failed);
    }
    if (failed.adds.length) {
        const msg = `Save succeeded but ${failed.adds.length} new segment(s) failed to add.`;
        $.showWarning(msg, 3000, 'warn');
    }

    appState.customDirty = false;
}

const DEVICE_W = 3840;
const DEVICE_H = 2160;

function getCanvasSizePx() {
    if (
        dragState.isDragging &&
        Number.isFinite(dragState.canvasContentW) && dragState.canvasContentW > 0 &&
        Number.isFinite(dragState.canvasContentH) && dragState.canvasContentH > 0
    ) {
        return { w: dragState.canvasContentW, h: dragState.canvasContentH };
    }
    const canvas = $.get('.layout-canvas-inner');
    if (canvas) {
        return {
            w: Math.max(1, canvas.clientWidth),
            h: Math.max(1, canvas.clientHeight),
        };
    }
    return { w: 1920, h: 1080 };
}

function n2pxX(nx) { const { w } = getCanvasSizePx(); return nx * w; }
function n2pxY(ny) { const { h } = getCanvasSizePx(); return ny * h; }
function n2pxW(nw) { const { w } = getCanvasSizePx(); return nw * w; }
function n2pxH(nh) { const { h } = getCanvasSizePx(); return nh * h; }

function px2nX(px) { const { w } = getCanvasSizePx(); return px / w; }
function px2nY(py) { const { h } = getCanvasSizePx(); return py / h; }

function n2devX(nx) { return nx * DEVICE_W; }
function n2devY(ny) { return ny * DEVICE_H; }
function n2devW(nw) { return nw * DEVICE_W; }
function n2devH(nh) { return nh * DEVICE_H; }

function dev2nX(x) { return x / DEVICE_W; }
function dev2nY(y) { return y / DEVICE_H; }
function dev2nW(w) { return w / DEVICE_W; }
function dev2nH(h) { return h / DEVICE_H; }

function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
}

function uRectToDevRectSafe(r, even = true) {
    const clampInt = (v, lo, hi) => {
        const n = Number.isFinite(v) ? v : lo;
        return Math.max(lo, Math.min(hi, n));
    };

    let x = Math.floor(r.x * DEVICE_W);
    let y = Math.floor(r.y * DEVICE_H);
    let w = Math.floor(r.width * DEVICE_W);
    let h = Math.floor(r.height * DEVICE_H);

    x = clampInt(x, 0, DEVICE_W - 1);
    y = clampInt(y, 0, DEVICE_H - 1);

    const MIN_DEVICE_PX = 100;
    w = Math.max(MIN_DEVICE_PX, clampInt(w, 2, DEVICE_W - x));
    h = Math.max(MIN_DEVICE_PX, clampInt(h, 2, DEVICE_H - y));

    if (even) {
        x = x & ~1;
        y = y & ~1;
        w = w & ~1;
        h = h & ~1;
        if (w < MIN_DEVICE_PX) w = MIN_DEVICE_PX & ~1;
        if (h < MIN_DEVICE_PX) h = MIN_DEVICE_PX & ~1;
        x = clampInt(x, 0, DEVICE_W - 2);
        y = clampInt(y, 0, DEVICE_H - 2);
        w = clampInt(w, MIN_DEVICE_PX, DEVICE_W - x);
        h = clampInt(h, MIN_DEVICE_PX, DEVICE_H - y);
    }
    w = Math.min(w, DEVICE_W - x);
    h = Math.min(h, DEVICE_H - y);
    return { x, y, width: w, height: h };
}

async function updateSegmentRectSafe(segmentId, uRect, rollbackRect = null) {
    const dev = uRectToDevRectSafe(uRect, true);
    debugLog('updateSegmentRectSafe called:', segmentId, uRect, dev);

    try {
        if (!backupLayoutId && DEFER_PUT_UNTIL_SAVE) {
            markCustomDirty();
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 30));
        await api.updateSegment(currentLayoutId, segmentId, dev);
        debugLog('updateSegment success for segment:', segmentId);
        return true;
    } catch (e) {
        handleApiError('segment.updateRect', e, {
            userMessage: 'Update failed: device rejected or network error',
            warningDuration: 2500,
        });
        if (rollbackRect) {
            const segEl = $.get(`.layout-canvas-inner .layout-segment[data-segment-id="${segmentId}"]`);
            if (segEl) setElFromURect(segEl, rollbackRect);
        }
        return false;
    }
}

async function addSegmentSafe(rect, instanceId, onSuccess = null) {
    debugLog('addSegmentSafe called with:', { rect, instanceId });

    let dev;
    const isNormalized = rect.x >= 0 && rect.x <= 1 && rect.y >= 0 && rect.y <= 1 &&
                        rect.width >= 0 && rect.width <= 1 && rect.height >= 0 && rect.height <= 1;

    if (isNormalized) {
        debugLog('Input is normalized coordinates, converting to device coordinates');
        dev = uRectToDevRectSafe(rect, true);
    } else {
        debugLog('Input is already device coordinates');
        dev = rect;
    }

    debugLog('Device coordinates:', dev);

    if (dev.x + dev.width > DEVICE_W || dev.y + dev.height > DEVICE_H) {
        debugWarn('Segment out of bounds:', dev, 'Device size:', DEVICE_W, DEVICE_H);
        $.showWarning('Segment is out of device bounds');
        return null;
    }

    if (dev.width < 50 || dev.height < 50) {
        debugWarn('Segment too small:', dev);
        $.showWarning('Segment too small: minimum size is 50x50 pixels');
        return null;
    }

    try {
        await new Promise(resolve => setTimeout(resolve, 50));

        const res = await api.addSegment(currentLayoutId, {
            instance: instanceId,
            x: dev.x,
            y: dev.y,
            width: dev.width,
            height: dev.height
        });

        debugLog('API response:', res);

        if (onSuccess) onSuccess(res);
        return res;
    } catch (e) {
        const detail = e && e.message ? `Add failed: ${e.message}` : 'Add failed: device rejected or network error';
        handleApiError('segment.add', e, { userMessage: detail, warningDuration: 2500 });
        return null;
    }
}

const domCache = {
    canvasInner: null,
};

function getCanvasInner() {
    if (!domCache.canvasInner) {
        domCache.canvasInner = $.get('.layout-canvas-inner');
    }
    return domCache.canvasInner;
}

function getAllSegments() {
    const renderer = layoutCanvasRenderer || ensureLayoutCanvasRenderer();
    if (renderer && typeof renderer.getSegmentElements === 'function') {
        return renderer.getSegmentElements();
    }
    return Array.from($.all('.layout-canvas-inner .layout-segment'));
}

function invalidateSegmentsCache() {
    const renderer = layoutCanvasRenderer || ensureLayoutCanvasRenderer();
    if (renderer && typeof renderer.invalidateSegmentCache === 'function') {
        renderer.invalidateSegmentCache();
    }
}

function rectsOverlap(a, b) {
    return a.x < b.x + b.width &&
        a.x + a.width > b.x &&
        a.y < b.y + b.height &&
        a.y + a.height > b.y;
}

function getURectFromEl(el) {
    const x = parseFloat(el.getAttribute('data-u-x') || '0');
    const y = parseFloat(el.getAttribute('data-u-y') || '0');
    const w = parseFloat(el.getAttribute('data-u-width') || '0');
    const h = parseFloat(el.getAttribute('data-u-height') || '0');
    return { x, y, width: w, height: h };
}

function normalizeSegmentRect(seg) {
    const x = Number(seg.x ?? 0);
    const y = Number(seg.y ?? 0);
    const w = Number(seg.width ?? 0);
    const h = Number(seg.height ?? 0);

    if (x >= 0 && x <= 1 && y >= 0 && y <= 1 && w >= 0 && w <= 1 && h >= 0 && h <= 1) {
        return { x, y, width: w, height: h };
    }

    if (x + w <= DEVICE_W && y + h <= DEVICE_H) {
        return {
            x: x / DEVICE_W,
            y: y / DEVICE_H,
            width: w / DEVICE_W,
            height: h / DEVICE_H,
        };
    }

    if (w > x && h > y && w <= DEVICE_W && h <= DEVICE_H) {
        const widthPx = w - x;
        const heightPx = h - y;
        if (widthPx > 0 && heightPx > 0 && x + widthPx <= DEVICE_W && y + heightPx <= DEVICE_H) {
            return {
                x: x / DEVICE_W,
                y: y / DEVICE_H,
                width: widthPx / DEVICE_W,
                height: heightPx / DEVICE_H,
            };
        }
    }

    return {
        x: x / DEVICE_W,
        y: y / DEVICE_H,
        width: w / DEVICE_W,
        height: h / DEVICE_H,
    };
}

function setElFromURect(el, r) {
    const { w: cw, h: ch } = getCanvasSizePx();

    const ww = clamp(Number(r.width) || 0, 0, 1);
    const hh = clamp(Number(r.height) || 0, 0, 1);
    const xx = clamp(Number(r.x) || 0, 0, 1 - ww);
    const yy = clamp(Number(r.y) || 0, 0, 1 - hh);

    el.setAttribute('data-u-x', String(xx));
    el.setAttribute('data-u-y', String(yy));
    el.setAttribute('data-u-width', String(ww));
    el.setAttribute('data-u-height', String(hh));

    const leftPx = Math.round(xx * cw);
    const topPx = Math.round(yy * ch);
    let widthPx = Math.round(ww * cw);
    let heightPx = Math.round(hh * ch);

    widthPx = Math.max(0, Math.min(widthPx, cw - leftPx));
    heightPx = Math.max(0, Math.min(heightPx, ch - topPx));

    el.style.left = `${leftPx}px`;
    el.style.top = `${topPx}px`;
    el.style.width = `${widthPx}px`;
    el.style.height = `${heightPx}px`;
}

const viewRouting = window.ViewRouting;
if (!viewRouting || typeof viewRouting.createViewRouter !== 'function') {
    throw new Error('ViewRouting not found. Please load view-routing.js before renderer.js');
}
const viewRouter = viewRouting.createViewRouter({
    getAppState: () => appState,
    setRequestScope,
    cancelScopeRequests,
    dollar: $,
    resetDragUI,
});
function showView(name) {
    cancelAutoSaveTimer();
    return viewRouter.showView(name);
}

window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    if (reason && reason.name === 'REQUEST_ABORTED') {
        event.preventDefault();
    }
});

function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function enterCustomView(options = {}) {
    showView('custom');
    $.all('.tab').forEach(t => t.classList.remove('active'));
    const tabs = Array.from($.all('.tab'));
    const customTab = tabs.find(t => t.textContent.trim() === 'Custom');
    if (customTab) customTab.classList.add('active');

    if (!options.skipTemplatesRefresh) scheduleTemplatesRefresh();

    await nextFrame();
    await nextFrame();

    let retries = 0;
    const maxRetries = 10;
    while (retries < maxRetries) {
        const canvasInner = $.get('.layout-canvas-inner');
        if (canvasInner && canvasInner.clientWidth > 0 && canvasInner.clientHeight > 0) {
            break;
        }
        await nextFrame();
        retries++;
    }

    const layoutId = currentLayoutId || appState.activeLayoutId;
    if (!layoutId) return;

    const renderer = ensureLayoutCanvasRenderer();
    const cached = appState.layoutCache.get(layoutId);
    if (cached) {
        renderer.forceRenderLayout(cached);
    } else {
        try {
            const layout = await api.getLayout(layoutId);
            if (appState.view === 'custom') {
                renderer.forceRenderLayout(layout);
                appState.layoutCache.set(layoutId, layout);
            }
        } catch (e) {
            handleApiError('enterCustomView.getLayout', e, {
                userMessage: 'Failed to load layout',
                warningDuration: 2500,
            });
        }
    }
}

function showWarning(message) {
    $.showWarning(message, 2000);
}

function initChoSwitcher() {
    const wrap = document.getElementById('choSwitcher');
    if (!wrap) return;
    const btns = Array.from(wrap.querySelectorAll('.ws-btn'));

    const applyActiveUI = () => {
        btns.forEach((b) => {
            const id = b.getAttribute('data-cho');
            b.classList.toggle('active', String(id) === String(choState.cho));
        });
    };

    btns.forEach((b) => {
        b.addEventListener('click', async () => {
            try {
                const id = b.getAttribute('data-cho');
                if (!id) return;
                await setCho(id);
                await scheduleChoReload();
            } catch (err) {
                handleApiError('choSwitcher.click', err, { userMessage: 'Failed to switch output channel', warningDuration: 2500 });
            }
        });
    });

    applyActiveUI();
}

async function ensureLayoutsCached() {
    if (APP_PAUSED) return;

    if (!appState.layouts.length) {
        appState.layouts = await api.getLayouts();
    }

    const need = [];
    const hasRenderableSegments = (layout) => {
        const segs = layout && Array.isArray(layout.segments) ? layout.segments : [];
        if (!segs.length) return true;
        return segs.every((s) =>
            Number.isFinite(Number(s && s.x)) &&
            Number.isFinite(Number(s && s.y)) &&
            Number.isFinite(Number(s && s.width)) &&
            Number.isFinite(Number(s && s.height))
        );
    };
    for (const l of appState.layouts) {
        if (appState.layoutCache.has(l.id)) continue;

        if (Array.isArray(l.segments) && hasRenderableSegments(l)) {
            appState.layoutCache.set(l.id, {
                id: l.id,
                name: l.name,
                segments: (l.segments || []).map((s, idx) => ({
                    id: Number.isFinite(Number(s.id)) ? Number(s.id) : idx,
                    instance: Number(s.instance ?? s.instanceId ?? 0),
                    x: Number(s.x ?? 0),
                    y: Number(s.y ?? 0),
                    width: Number(s.width ?? 0),
                    height: Number(s.height ?? 0),
                })),
            });
        } else {
            need.push(l.id);
        }
    }

    const CONCURRENCY = 4;
    for (let i = 0; i < need.length; i += CONCURRENCY) {
        const batch = need.slice(i, i + CONCURRENCY);
        const details = await Promise.all(batch.map((id) => api.getLayout(id)));
        details.forEach((detail) => {
            if (detail && Number.isFinite(Number(detail.id))) {
                appState.layoutCache.set(detail.id, detail);
            }
        });
    }
}

function createThumbFromLayout(layout) {
    const thumb = document.createElement('div');
    thumb.className = 'layout-thumb';
    const segs = layout.segments || [];
    if (!segs.length) return thumb;

    segs.forEach(s => {
        const r = normalizeSegmentRect(s);
        const blk = document.createElement('div');
        blk.className = `blk ${s.instance % 2 === 0 ? 'blue' : 'gray'}`;
        blk.style.left = `${r.x * 100}%`;
        blk.style.top = `${r.y * 100}%`;
        blk.style.width = `${r.width * 100}%`;
        blk.style.height = `${r.height * 100}%`;
        thumb.appendChild(blk);
    });
    return thumb;
}

function canUseCachedLayoutForCanvas(layout) {
    const segs = layout && Array.isArray(layout.segments) ? layout.segments : null;
    if (!segs) return false;
    if (!segs.length) return true;
    return segs.every((s) =>
        Number.isFinite(Number(s && s.x)) &&
        Number.isFinite(Number(s && s.y)) &&
        Number.isFinite(Number(s && s.width)) &&
        Number.isFinite(Number(s && s.height))
    );
}

async function renderLayoutsPage() {
    return await runSingleFlight('renderLayoutsPage', async () => {
        const t0 = nowMs();
        const token = beginRenderToken('layouts');
        await ensureLayoutsCached();
        if (!isRenderTokenAlive('layouts', token)) return;
        const grid = $.id('layoutsGrid');
        if (!grid) return;
        grid.innerHTML = '';

        try {
            const active = await api.getActiveLayout();
            appState.activeLayoutId = active.id;
        } catch (e) {
            handleApiError('renderLayoutsPage.getActiveLayout', e, {
                showUserWarning: false,
                logLevel: 'warn',
            });
            appState.activeLayoutId = null;
        }

        if (!isRenderTokenAlive('layouts', token)) return;

        for (const l of appState.layouts) {
            const detail = appState.layoutCache.get(l.id);
            const tile = document.createElement('div');
            tile.className = 'layout-tile';
            tile.dataset.layoutId = String(l.id);
            if (l.id === appState.activeLayoutId) tile.classList.add('default');
            if (appState.selectedLayoutId === l.id) tile.classList.add('selected');

            const rawName = (detail && detail.name) || l.name;
            const displayName = (typeof rawName === 'string' && rawName.trim()) ? rawName.trim() : `Layout #${l.id}`;
            const name = document.createElement('div');
            name.className = 'tile-name';
            name.textContent = displayName;

            const xBtn = document.createElement('button');
            xBtn.className = 'tile-x';
            xBtn.textContent = '×';
            xBtn.title = 'Delete';
            xBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                if (!appState.layoutsEdit) return;
                const ok = await ui.confirm(`Delete layout "${displayName}"?`, { title: 'Delete layout', okText: 'Delete', cancelText: 'Cancel' });
                if (!ok) return;
                await api.deleteLayout(l.id);
                appState.layouts = appState.layouts.filter(x => x.id !== l.id);
                appState.layoutCache.delete(l.id);
                if (appState.selectedLayoutId === l.id) appState.selectedLayoutId = null;
                await renderLayoutsPage();
            });

            const setDefault = document.createElement('div');
            setDefault.className = 'set-default';
            setDefault.innerHTML = `<input type="checkbox" ${l.id === appState.activeLayoutId ? 'checked' : ''} /> <span>Set as default</span>`;
            setDefault.querySelector('input').addEventListener('change', async (e) => {
                e.stopPropagation();
                await applyLayoutAsActive(l.id);
            });

            const idbar = document.createElement('div');
            idbar.className = 'tile-idbar';
            idbar.innerHTML = `
                <div class="tile-active-mark" title="Active">
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"></path>
                    </svg>
                </div>
                <div class="tile-idtext">#${l.id}</div>
            `;

            tile.appendChild(xBtn);
            tile.appendChild(idbar);
            tile.appendChild(name);
            tile.appendChild(createThumbFromLayout(detail));
            tile.appendChild(setDefault);

            tile.addEventListener('click', async () => {
                appState.selectedLayoutId = l.id;
                if (!appState.layoutsEdit) {
                    await enterLayoutWithBackup(l.id);
                    return;
                }
                await renderLayoutsPage();
            });

            grid.appendChild(tile);
        }
        debugPerf('renderLayoutsPage', t0);
        debugStateSnapshot('renderLayoutsPage');
    });
}

async function renderLayoutsTemplatesList() {
    return await runSingleFlight('renderLayoutsTemplatesList', async () => {
        const t0 = nowMs();
        const token = beginRenderToken('templates');
        const list = $.id('templatesLayoutsList');
        if (!list) return;
        await ensureLayoutsCached();
        if (!isRenderTokenAlive('templates', token)) return;
        list.innerHTML = '';

        for (const l of appState.layouts) {
            const detail = appState.layoutCache.get(l.id);
            const item = document.createElement('div');
            item.className = 'layout-item';
            if (l.id === currentLayoutId) item.classList.add('active');
            item.dataset.layoutId = String(l.id);

            const name = document.createElement('div');
            name.className = 'layout-name';
            name.textContent = l.name;
            item.appendChild(name);

            const thumb = detail ? createThumbFromLayout(detail) : document.createElement('div');
            thumb.className = thumb.className || 'layout-thumb';
            const idbar = document.createElement('div');
            idbar.className = 'layout-item-idbar';
            idbar.textContent = `#${l.id}`;
            if (!thumb.style.position) thumb.style.position = 'relative';
            thumb.appendChild(idbar);
            item.appendChild(thumb);

            item.addEventListener('click', async () => {
                await enterLayoutWithBackup(l.id);
            });

            list.appendChild(item);
        }

        if (appState.view === 'custom' && currentLayoutId) {
            setTimeout(() => scrollToLayoutInSidebar(currentLayoutId), 50);
        }

        debugPerf('renderLayoutsTemplatesList', t0);
    });
}

const scheduleTemplatesRefresh = debounce(() => {
    renderLayoutsTemplatesList().catch((e) => {
        debugWarn('[templates.refresh.debounced] failed:', e);
    });
}, 70);

async function renderFiltersPage() {
    const token = beginRenderToken('filters');
    const grid = $.id('filtersGrid');
    if (!grid) return;
    grid.innerHTML = '';

    if (!appState.instances.length) {
        appState.instances = await api.getInstances();
        if (!isRenderTokenAlive('filters', token)) return;
    }

    const items = appState.instances.map((ins) => {
        const item = document.createElement('label');
        item.className = 'filter-item';
        const checked = appState.selectedFilterIds.has(ins.id);
        const safeName = sanitizeInstanceName(ins.name) || '';
        item.innerHTML = `<input type="checkbox" ${checked ? 'checked' : ''} /><span></span>`;
        item.querySelector('span').textContent = safeName;
        const input = item.querySelector('input');
        input.addEventListener('change', async () => {
            if (input.checked) appState.selectedFilterIds.add(ins.id);
            else appState.selectedFilterIds.delete(ins.id);
            await updateMatchingCount();
        });
        return item;
    });
    items.forEach(i => grid.appendChild(i));
    await updateMatchingCount();
}

function layoutMatchesFilters(layout, filterIds) {
    if (!filterIds.size) return true;
    const segs = layout.segments || [];
    const instSet = new Set(segs.map(s => s.instance));
    for (const id of filterIds) {
        if (!instSet.has(id)) return false;
    }
    return true;
}

async function updateMatchingCount() {
    await ensureLayoutsCached();
    const list = [];
    for (const l of appState.layouts) {
        const detail = appState.layoutCache.get(l.id);
        if (!detail) continue;
        if (layoutMatchesFilters(detail, appState.selectedFilterIds)) {
            list.push(l);
        }
    }
    const el = $.id('matchingCount');
    if (el) el.textContent = String(list.length);
    return list;
}

async function renderMatchingPage() {
    return await runSingleFlight('renderMatchingPage', async () => {
        const t0 = nowMs();
        const token = beginRenderToken('matching');
        const grid = $.id('matchingGrid');
        if (!grid) return;
        grid.innerHTML = '';

        const matches = await updateMatchingCount();
        if (!isRenderTokenAlive('matching', token)) return;
        appState.matchingLayouts = matches.map((l) => ({
            id: l.id,
            name: l.name,
            layout: appState.layoutCache.get(l.id),
        }));

        if (matches.length === 0) {
            const noMatchDiv = document.createElement('div');
            noMatchDiv.style.cssText = 'grid-column: span 2; text-align: center; padding: 40px; color: rgba(255,255,255,0.6); font-size: 18px;';
            noMatchDiv.textContent = 'No matching layouts. Use Create new to copy a template and edit.';
            grid.appendChild(noMatchDiv);
        } else {
            for (const m of appState.matchingLayouts) {
                const tile = document.createElement('div');
                tile.className = 'layout-tile';
                tile.dataset.layoutId = String(m.id);
                if (m.id === appState.activeLayoutId) tile.classList.add('default');
                if (appState.matchingSelectedId === m.id) tile.classList.add('selected');

                const idbar = document.createElement('div');
                idbar.className = 'tile-idbar';
                idbar.innerHTML = `
                    <div class="tile-active-mark" title="Active">
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M9 16.2L4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2z"></path>
                        </svg>
                    </div>
                    <div class="tile-idtext">#${m.id}</div>
                `;

                const name = document.createElement('div');
                name.className = 'tile-name';
                name.textContent = m.name;

                tile.appendChild(idbar);
                tile.appendChild(name);
                tile.appendChild(createThumbFromLayout(m.layout));

                tile.addEventListener('click', async () => {
                    appState.matchingSelectedId = m.id;
                    await enterLayoutWithBackup(m.id);
                });
                grid.appendChild(tile);
            }
        }

        let saveContainer = document.querySelector('.matching-save');
        if (!saveContainer) {
            saveContainer = document.createElement('div');
            saveContainer.className = 'matching-save';
            document.querySelector('.view-matching .matching-body').appendChild(saveContainer);
        }
        saveContainer.innerHTML = '';

        const createGroup = document.createElement('div');
        createGroup.className = 'action-group';

        const createCircle = document.createElement('div');
        createCircle.className = 'save-circle';
        createCircle.id = 'matchingCreateBtn';
        createCircle.title = 'Create new layout';
        createCircle.innerHTML = `<svg viewBox="0 0 24 24"><path d="M19 13H13v6h-2v-6H5v-2h6V5h2v6h6v2z"></path></svg>`;
        createGroup.appendChild(createCircle);

        const createLabel = document.createElement('div');
        createLabel.className = 'save-label';
        createLabel.textContent = 'Create new';
        createGroup.appendChild(createLabel);

        saveContainer.appendChild(createGroup);

        createCircle.addEventListener('click', async () => {
            try {
                const newName = await ui.prompt('Enter name for new layout:', {
                    title: 'Create new layout',
                    defaultValue: 'New Layout',
                    placeholder: 'Layout name'
                });
                if (newName === null) return;

                let templateId = null;
                if (appState.matchingSelectedId && appState.matchingLayouts.some(l => l.id === appState.matchingSelectedId)) {
                    templateId = appState.matchingSelectedId;
                } else if (appState.matchingLayouts.length > 0) {
                    templateId = appState.matchingLayouts[0].id;
                } else if (appState.activeLayoutId) {
                    templateId = appState.activeLayoutId;
                } else if (appState.layouts.length > 0) {
                    templateId = appState.layouts[0].id;
                } else {
                    await ui.alert('No layouts available to copy. Please create a layout first.', { title: 'Error' });
                    return;
                }

                const newLayout = await api.copyLayout(templateId, newName);
                if (!newLayout || !Number.isFinite(newLayout.id)) {
                    throw new Error('Copy layout failed: invalid response');
                }

                const trimmedName = String(newName || '').trim() || 'New Layout';
                const layoutToStore = { ...newLayout, name: trimmedName || newLayout.name || `Layout #${newLayout.id}` };

                appState.layouts.push(layoutToStore);
                appState.layoutCache.set(newLayout.id, layoutToStore);

                currentLayoutId = newLayout.id;
                await enterCustomView({ skipTemplatesRefresh: true });

                setCustomBaseline(layoutToStore);

                renderLayoutsTemplatesList();

                $.showWarning('New layout created, you can now edit', 2000, 'success');
            } catch (err) {
                handleApiError('matchingCreate.click', err, { userMessage: 'Failed to create new layout', warningDuration: 2500 });
            }
        });

        debugPerf('renderMatchingPage', t0);
    });
}

function sanitizeInstanceName(name) {
    if (name == null || name === '') return '';
    return String(name)
        .replace(/[\x00-\x1F\x7F-\x9F\uFEFF\u200B-\u200D\u2060\uFFFD]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function getInstanceName(instanceId) {
    const ins = (appState.instances || []).find(x => Number(x.id) === Number(instanceId));
    if (ins && ins.name) return sanitizeInstanceName(ins.name);
    const instanceBtn = $.get(`.input-btn[data-instance-id="${instanceId}"]`);
    const raw = instanceBtn ? (instanceBtn.getAttribute('data-source') || instanceBtn.textContent) : '';
    return raw ? sanitizeInstanceName(raw) : `Instance ${instanceId}`;
}

function parseCropSize(crop) {
    if (!crop) return null;
    const parts = String(crop).split(',').map(x => parseInt(x.trim(), 10));
    if (parts.length >= 4 && parts.every(Number.isFinite)) return { width: parts[2], height: parts[3] };
    return null;
}

function getInputResolution(inputId) {
    const inp = (appState.inputs || []).find(x => Number(x.id) === Number(inputId));
    return inp && inp.resolution ? inp.resolution : { width: 0, height: 0 };
}

function getInstanceResolution(instanceId) {
    const ins = (appState.instances || []).find(x => Number(x.id) === Number(instanceId));
    if (!ins) return { width: 0, height: 0 };
    const crop = parseCropSize(ins.crop);
    if (crop) return crop;
    if (Number.isFinite(ins.input) && ins.input >= 0) return getInputResolution(ins.input);
    return { width: 0, height: 0 };
}

function renderInputSources() {
    const host = $.id('inputSources');
    if (!host) return;
    host.innerHTML = '';

    const instances = (appState.instances || []).slice().sort((a, b) => Number(a.id) - Number(b.id));
    for (const ins of instances) {
        const btn = document.createElement('div');
        btn.className = 'input-btn' + ((Number(ins.id) % 2 === 0) ? '' : ' gray');
        btn.setAttribute('data-instance-id', String(ins.id));
        const displayName = sanitizeInstanceName(ins.name) || `Instance ${ins.id}`;
        btn.setAttribute('data-source', displayName);

        const r = getInstanceResolution(ins.id);
        const crop = parseCropSize(ins.crop);
        const inputNo = (Number.isFinite(Number(ins.input)) && Number(ins.input) >= 0) ? Number(ins.input) : null;
        btn.setAttribute('data-w', String(r.width || 0));
        btn.setAttribute('data-h', String(r.height || 0));
        btn.title = displayName;

        const main = document.createElement('div');
        main.className = 'input-main';
        main.textContent = displayName;
        btn.appendChild(main);
        host.appendChild(btn);
    }

    setupInputDragListeners();
}

function setupInputDragListeners() {
    const host = $.id('inputSources');
    if (!host) return;

    if (host._dragListener) {
        host.removeEventListener('pointerdown', host._dragListener);
    }

    const dragListener = async (e) => {
        try {
            if (e.button !== 0) return;
            const btn = e.target.closest ? e.target.closest('.input-btn') : null;
            if (!btn) return;

            e.preventDefault();

            dragState.isDragging = true;
            dragState.dragSource = btn;
            dragState.dragPayload = {
                instanceId: Number(btn.getAttribute('data-instance-id')),
                name: btn.getAttribute('data-source') || btn.textContent,
                w: Number(btn.getAttribute('data-w') || 0),
                h: Number(btn.getAttribute('data-h') || 0),
            };
            dragState.startX = e.clientX;
            dragState.startY = e.clientY;
            dragState.canvasOuter = $.get('.layout-canvas');
            dragState.canvasInner = $.get('.layout-canvas-inner');
            refreshDragCanvasMetrics();
            dragState.placeholderEl = $.id('dropPlaceholder');
            dragState.isOverCanvas = false;
            if (dragState.lastHoverSeg) dragState.lastHoverSeg.classList.remove('drop-hover');
            dragState.lastHoverSeg = null;
            document.body.classList.add('dragging-mode');
            btn.classList.add('dragging');

            createDragPreview(btn);
        } catch (err) {
            handleApiError('inputDrag.pointerdown', err, { userMessage: 'Drag init failed', warningDuration: 2500 });
            resetDragUI();
        }
    };

    host.addEventListener('pointerdown', dragListener);
    host._dragListener = dragListener;
    
    host.style.touchAction = 'none';
}

function getAvailableInputSources() {
    return Array.from($.all('.input-btn')).map((btn) => ({
        instanceId: parseInt(btn.getAttribute('data-instance-id'), 10),
        name: btn.getAttribute('data-source') || btn.textContent,
    })).filter((x) => Number.isFinite(x.instanceId));
}

function computeTemplateSlots(templateIndex, width, height) {
    const gap = Math.max(10, Math.round(Math.min(width, height) * 0.02));
    const W = width;
    const H = height;

    switch (templateIndex) {
        case 0: {
            const colW = Math.floor((W - gap * 2) / 3);
            const w3 = W - colW * 2 - gap * 2;
            return [
                { x: 0, y: 0, width: colW, height: H },
                { x: colW + gap, y: 0, width: colW, height: H },
                { x: colW * 2 + gap * 2, y: 0, width: w3, height: H },
            ];
        }
        case 1: {
            const rowH = Math.floor((H - gap) / 2);
            const h2 = H - rowH - gap;
            return [
                { x: 0, y: 0, width: W, height: rowH },
                { x: 0, y: rowH + gap, width: W, height: h2 },
            ];
        }
        case 2: {
            const topH = Math.floor((H - gap) * 0.58);
            const bottomH = H - topH - gap;
            const colW = Math.floor((W - gap) / 2);
            const w2 = W - colW - gap;
            return [
                { x: 0, y: 0, width: colW, height: topH },
                { x: colW + gap, y: 0, width: w2, height: topH },
                { x: 0, y: topH + gap, width: W, height: bottomH },
            ];
        }
        case 3: {
            const rowH = Math.floor((H - gap * 2) / 3);
            const h3 = H - rowH * 2 - gap * 2;
            return [
                { x: 0, y: 0, width: W, height: rowH },
                { x: 0, y: rowH + gap, width: W, height: rowH },
                { x: 0, y: rowH * 2 + gap * 2, width: W, height: h3 },
            ];
        }
        case 4: {
            const leftW = Math.floor((W - gap) * 0.45);
            const rightW = W - leftW - gap;
            const topH = Math.floor((H - gap) / 2);
            const bottomH = H - topH - gap;
            return [
                { x: 0, y: 0, width: leftW, height: topH },
                { x: 0, y: topH + gap, width: leftW, height: bottomH },
                { x: leftW + gap, y: 0, width: rightW, height: H },
            ];
        }
        default:
            return [];
    }
}

async function applyTemplate(templateIndex) {
    return await runSingleFlight('applyTemplate', async () => {
    const t0 = nowMs();
    const canvas = $.get('.layout-canvas-inner');
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    const slots = computeTemplateSlots(templateIndex, W, H);
    if (!slots.length) return;

    const segmentEditorController = ensureSegmentEditorController();
    const selected = segmentEditorController.getSelectedSegment();
    const selectedId = selected ? selected.getAttribute('data-segment-id') : null;

    const segs = getSegmentsSorted();
    const inputs = getAvailableInputSources();

    if (segs.length > slots.length) {
        const ok = await ui.confirm(`There are ${segs.length} segments but the template has only ${slots.length} slots. Delete the extra ${segs.length - slots.length} segment(s)?`, { title: 'Delete extra segments', okText: 'Delete', cancelText: 'Cancel' });
        if (ok) {
            const extra = segs.slice(slots.length);
            for (const seg of extra) {
                const sid = parseInt(seg.getAttribute('data-segment-id'), 10);
                if (Number.isFinite(sid)) {
                    try {
                        if (!DEFER_PUT_UNTIL_SAVE) {
                            await api.deleteSegment(currentLayoutId, sid);
                        } else {
                            markCustomDirty();
                        }
                        seg.remove();
                    } catch (e) {
                        handleApiError('template.deleteSegment', e, {
                            userMessage: 'Delete failed: device rejected or network error',
                            warningDuration: 2500,
                        });
                        const layout = await api.getLayout(currentLayoutId);
                        renderLayout(layout);
                    }
                    continue;
                }
                seg.remove();
            }
        }
    }

    const segs2 = getSegmentsSorted();

    let createdCount = 0;
    for (let i = segs2.length; i < slots.length; i++) {
        const pick = inputs[i % Math.max(1, inputs.length)] || { instanceId: 0, name: 'Live 1 Frt' };
        createNewSegment(10, 10, pick.name, pick.instanceId);
        createdCount += 1;
    }

    if (createdCount > 0) {
        for (let i = 0; i < 4; i++) {
            await nextFrame();
            if (getSegmentsSorted().length >= slots.length) break;
        }
    }

    const segs3 = getSegmentsSorted();

    for (let i = 0; i < slots.length; i++) {
        const seg = segs3[i];
        const r = slots[i];
        const { w: cw, h: ch } = getCanvasSizePx();
        const nr = {
            x: clamp(r.x / cw, 0, 1),
            y: clamp(r.y / ch, 0, 1),
            width: clamp(r.width / cw, 0, 1),
            height: clamp(r.height / ch, 0, 1),
        };
        setElFromURect(seg, nr);

        const sid = parseInt(seg.getAttribute('data-segment-id'), 10);
        if (Number.isFinite(sid)) {
            await updateSegmentRectSafe(sid, nr);
        }
    }

    $.removeSelected('.layout-segment');
    let toSelect = null;
    if (selectedId) {
        toSelect = $.get(`.layout-canvas-inner .layout-segment[data-segment-id="${selectedId}"]`);
    }
    if (!toSelect) toSelect = $.get('.layout-canvas-inner .layout-segment');
    if (toSelect) toSelect.classList.add('selected');
    debugPerf('applyTemplate', t0);
    });
}

// ========== 设置按钮 UI ==========
function createSettingsButton() {
    if (document.querySelector('.settings-btn')) return;
    
    const btn = document.createElement('div');
    btn.className = 'settings-btn';
    btn.title = 'Settings (IP / Port)';
    btn.innerHTML = `<svg viewBox="0 0 24 24">
        <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94 0 .31.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.57 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-2 0-3.6-1.6-3.6-3.6s1.6-3.6 3.6-3.6 3.6 1.6 3.6 3.6-1.6 3.6-3.6 3.6z"/>
    </svg>`;
    
    btn.addEventListener('click', showSettingsDialog);
    document.body.appendChild(btn);
}

// ========== 设置面板 ==========
function showSettingsDialog() {
    const { host, port } = parseHostPortFromBase(currentApiBase);
    const ipParts = host.split('.');
    const part1 = ipParts[0] || '';
    const part2 = ipParts[1] || '';
    const part3 = ipParts[2] || '';
    const part4 = ipParts[3] || '';

    const defaultSubnet = '255.255.255.0';
    let savedSubnet = localStorage.getItem('ldSubnetMask') || defaultSubnet;
    const subnetParts = savedSubnet.split('.');
    const defSubnet1 = subnetParts[0] || '255';
    const defSubnet2 = subnetParts[1] || '255';
    const defSubnet3 = subnetParts[2] || '255';
    const defSubnet4 = subnetParts[3] || '0';

    const overlay = document.createElement('div');
    overlay.className = 'settings-dialog-overlay';

    const panel = document.createElement('div');
    panel.className = 'settings-dialog-panel';
    panel.style.cssText = `
        max-width: 520px;
        width: 92%;
        background: #1e1f24;
        border-radius: 20px;
        padding: 24px 20px;
        box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
    `;

    panel.innerHTML = `
        <div style="font-size: 22px; font-weight: 700; margin-bottom: 6px; color: #fff; text-align: center; letter-spacing: 0.5px;">
             Configure IP Address
        </div>
        <div style="font-size: 14px; color: rgba(255,255,255,0.5); margin-bottom: 20px; text-align: center;">
            Version ${APP_VERSION}
        </div>

        <!-- IP 地址 -->
        <div style="margin-bottom: 20px;">
            <label style="display: block; font-size: 15px; font-weight: 600; margin-bottom: 10px; color: rgba(255,255,255,0.7);">IP Address</label>
            <div style="display: flex; gap: 8px; align-items: center; justify-content: space-between;">
                <input type="text" id="settings-ip1" class="ip-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(part1)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-ip2" class="ip-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(part2)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-ip3" class="ip-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(part3)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-ip4" class="ip-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(part4)}" readonly>
            </div>
        </div>

        <!-- 子网掩码 -->
        <div style="margin-bottom: 20px;">
            <label style="display: block; font-size: 15px; font-weight: 600; margin-bottom: 10px; color: rgba(255,255,255,0.7);">Subnet Mask</label>
            <div style="display: flex; gap: 8px; align-items: center; justify-content: space-between;">
                <input type="text" id="settings-subnet1" class="subnet-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(defSubnet1)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-subnet2" class="subnet-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(defSubnet2)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-subnet3" class="subnet-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(defSubnet3)}" readonly>
                <span style="color: rgba(255,255,255,0.4); font-size: 24px; font-weight: 300;">.</span>
                <input type="text" id="settings-subnet4" class="subnet-segment" maxlength="3" style="width: 70px; text-align: center; padding: 14px 4px; font-size: 22px; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none; transition: all 0.15s;" placeholder="0" value="${escapeHtml(defSubnet4)}" readonly>
            </div>
        </div>

        <!-- 端口 -->
        <div style="margin-bottom: 24px;">
            <label style="display: block; font-size: 15px; font-weight: 600; margin-bottom: 10px; color: rgba(255,255,255,0.7);">Port</label>
            <input type="text" id="settings-port" class="port-input" style="width: 140px; padding: 14px; font-size: 22px; text-align: center; background: #111217; border: 1px solid rgba(255,255,255,0.2); border-radius: 14px; color: #fff; outline: none;" value="${escapeHtml(port)}" placeholder="8081" readonly>
        </div>

        <!-- 自定义数字键盘 -->
        <div style="background: rgba(0,0,0,0.2); border-radius: 24px; padding: 16px 10px; margin-top: 8px;">
            <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px;">
                ${[1,2,3,4,5,6,7,8,9].map(n => `
                    <button class="numpad-btn" data-digit="${n}" style="
                        background: rgba(255,255,255,0.08);
                        border: none;
                        border-radius: 18px;
                        color: white;
                        font-size: 32px;
                        font-weight: 600;
                        padding: 18px 0;
                        box-shadow: 0 4px 8px rgba(0,0,0,0.3);
                        backdrop-filter: blur(4px);
                        transition: all 0.1s ease;
                        cursor: pointer;
                        border: 1px solid rgba(255,255,255,0.05);
                    ">${n}</button>
                `).join('')}
                <button class="numpad-btn" data-digit="0" style="
                    background: rgba(255,255,255,0.08);
                    border: none;
                    border-radius: 18px;
                    color: white;
                    font-size: 32px;
                    font-weight: 600;
                    padding: 18px 0;
                    box-shadow: 0 4px 8px rgba(0,0,0,0.3);
                    backdrop-filter: blur(4px);
                    transition: all 0.1s ease;
                    cursor: pointer;
                    border: 1px solid rgba(255,255,255,0.05);
                ">0</button>
                <button class="numpad-btn" data-action="backspace" style="
                    background: rgba(220, 80, 80, 0.25);
                    border: 1px solid rgba(255, 120, 120, 0.3);
                    border-radius: 18px;
                    color: #ffb0b0;
                    font-size: 30px;
                    font-weight: 600;
                    padding: 18px 0;
                    box-shadow: 0 4px 8px rgba(0,0,0,0.2);
                    backdrop-filter: blur(4px);
                    transition: all 0.1s ease;
                    cursor: pointer;
                ">⌫</button>
                <button class="numpad-btn" data-action="clear" style="
                    background: rgba(255,255,255,0.06);
                    border: 1px solid rgba(255,255,255,0.1);
                    border-radius: 18px;
                    color: rgba(255,255,255,0.9);
                    font-size: 28px;
                    font-weight: 600;
                    padding: 18px 0;
                    box-shadow: 0 4px 8px rgba(0,0,0,0.2);
                    backdrop-filter: blur(4px);
                    transition: all 0.1s ease;
                    cursor: pointer;
                ">C</button>
            </div>
        </div>

        <!-- 操作按钮 -->
        <div style="display: flex; justify-content: flex-end; gap: 16px; margin-top: 28px;">
            <button class="cancel-btn" style="
                background: transparent;
                border: 1px solid rgba(255,255,255,0.2);
                border-radius: 14px;
                color: rgba(255,255,255,0.8);
                font-size: 18px;
                font-weight: 600;
                padding: 14px 28px;
                cursor: pointer;
                transition: background 0.15s;
            ">Cancel</button>
            <button class="save-btn" style="
                background: #2aa9ff;
                border: none;
                border-radius: 14px;
                color: white;
                font-size: 18px;
                font-weight: 700;
                padding: 14px 32px;
                cursor: pointer;
                box-shadow: 0 6px 12px rgba(42, 169, 255, 0.3);
                transition: all 0.15s;
            ">Save & Reconnect</button>
        </div>
    `;

    overlay.appendChild(panel);
    document.body.appendChild(overlay);

    const ipInputs = [
        panel.querySelector('#settings-ip1'),
        panel.querySelector('#settings-ip2'),
        panel.querySelector('#settings-ip3'),
        panel.querySelector('#settings-ip4')
    ];
    const subnetInputs = [
        panel.querySelector('#settings-subnet1'),
        panel.querySelector('#settings-subnet2'),
        panel.querySelector('#settings-subnet3'),
        panel.querySelector('#settings-subnet4')
    ];
    const portInput = panel.querySelector('#settings-port');

    const allInputs = [...ipInputs, ...subnetInputs, portInput];
    let activeInput = ipInputs[0];

    allInputs.forEach(input => {
        input.removeAttribute('readonly');
        input.setAttribute('inputmode', 'none');
        input.addEventListener('focus', (e) => {
            activeInput = e.target;
            allInputs.forEach(i => {
                i.style.outline = 'none';
                i.style.border = '1px solid rgba(255,255,255,0.2)';
            });
            activeInput.style.outline = 'none';
            activeInput.style.border = '3px solid #2aa9ff';
        });
        input.addEventListener('blur', () => {
            activeInput.style.border = '1px solid rgba(255,255,255,0.2)';
        });
        input.addEventListener('touchstart', (e) => {
            e.preventDefault();
            input.focus();
        }, { passive: false });
    });

    const numpadBtns = panel.querySelectorAll('.numpad-btn');
    numpadBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            if (!activeInput) return;

            const digit = btn.dataset.digit;
            const action = btn.dataset.action;

            if (digit !== undefined) {
                let current = activeInput.value;
                if (current.length >= 3) return;
                const newVal = current + digit;
                const num = parseInt(newVal, 10);
                if (num > 255) return;
                activeInput.value = newVal;
            } else if (action === 'backspace') {
                activeInput.value = activeInput.value.slice(0, -1);
            } else if (action === 'clear') {
                activeInput.value = '';
            }
        });

        btn.addEventListener('touchstart', () => {
            btn.style.transform = 'scale(0.96)';
            btn.style.opacity = '0.8';
        }, { passive: true });
        btn.addEventListener('touchend', () => {
            btn.style.transform = 'scale(1)';
            btn.style.opacity = '1';
        });
        btn.addEventListener('touchcancel', () => {
            btn.style.transform = 'scale(1)';
            btn.style.opacity = '1';
        });
    });

    const closeDialog = () => overlay.remove();

    const cancelBtn = panel.querySelector('.cancel-btn');
    const saveBtn = panel.querySelector('.save-btn');

    cancelBtn.addEventListener('click', closeDialog);
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeDialog();
    });

    saveBtn.addEventListener('click', async () => {
        const p1 = ipInputs[0].value.trim();
        const p2 = ipInputs[1].value.trim();
        const p3 = ipInputs[2].value.trim();
        const p4 = ipInputs[3].value.trim();
        const s1 = subnetInputs[0].value.trim();
        const s2 = subnetInputs[1].value.trim();
        const s3 = subnetInputs[2].value.trim();
        const s4 = subnetInputs[3].value.trim();

        const validatePart = (part, index, fieldName) => {
            if (part === '') {
                $.showWarning(`${fieldName} part ${index+1} cannot be empty`, 1500, 'warn');
                return false;
            }
            const num = parseInt(part, 10);
            if (isNaN(num) || num < 0 || num > 255) {
                $.showWarning(`${fieldName} part ${index+1} must be between 0 and 255`, 1500, 'warn');
                return false;
            }
            return true;
        };
        if (!validatePart(p1, 0, 'IP') || !validatePart(p2, 1, 'IP') || !validatePart(p3, 2, 'IP') || !validatePart(p4, 3, 'IP')) return;
        if (!validatePart(s1, 0, 'Subnet mask') || !validatePart(s2, 1, 'Subnet mask') || !validatePart(s3, 2, 'Subnet mask') || !validatePart(s4, 3, 'Subnet mask')) return;

        const newIp = `${parseInt(p1,10)}.${parseInt(p2,10)}.${parseInt(p3,10)}.${parseInt(p4,10)}`;
        const newSubnet = `${parseInt(s1,10)}.${parseInt(s2,10)}.${parseInt(s3,10)}.${parseInt(s4,10)}`;
        localStorage.setItem('ldSubnetMask', newSubnet);

        let newPort = portInput.value.trim();
        if (!newPort) newPort = '8081';
        if (!/^\d+$/.test(newPort)) {
            $.showWarning('Port must be numeric', 1500, 'warn');
            return;
        }
        const portNum = parseInt(newPort, 10);
        if (portNum < 1 || portNum > 65535) {
            $.showWarning('Port must be between 1 and 65535', 1500, 'warn');
            return;
        }

        const newBase = buildApiBase(newIp, newPort);
        closeDialog();
        await updateApiBase(newBase);
    });

    setTimeout(() => {
        ipInputs[0].focus();
        ipInputs[0].style.border = '3px solid #2aa9ff';
    }, 50);
}

function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/[&<>]/g, function(m) {
        if (m === '&') return '&amp;';
        if (m === '<') return '&lt;';
        if (m === '>') return '&gt;';
        return m;
    });
}

// ========== 初始化 ==========
document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    initChoSwitcher();
    createSettingsButton();

    const cho = await getCurrentCho();
    if (cho) {
        choState.cho = cho;
        sessionStorage.setItem('ldCho', cho);
    }

    try {
        await initLayouts();
    } catch (_) {
        return;
    }

    showView('layouts');
    await renderLayoutsPage();
});

const connectionStatusUI = (() => {
    let el = null;
    const ensure = () => {
        if (el && el.isConnected) return el;
        if (el && !el.isConnected) el = null;
        if (el) return el;

        el = document.createElement('div');
        el.className = 'conn-status-indicator';
        el.style.backgroundColor = '#ff9800';
        el.title = 'Connection: not ready';
        document.body.appendChild(el);
        return el;
    };

    const update = (state, context = {}) => {
        const node = ensure();
        const isReady = (state === 'ready');
        const color = isReady ? '#4caf50' : '#ff9800';
        node.style.backgroundColor = color;

        let statusText = '';
        switch (state) {
            case 'ready': statusText = 'Device connected'; break;
            case 'connecting': statusText = `Connecting (attempt ${context.attempt || 1})`; break;
            case 'retrying': statusText = 'Retrying connection...'; break;
            case 'failed': statusText = 'Connection failed'; break;
            case 'idle': statusText = 'Connection not started'; break;
            default: statusText = 'Unknown state';
        }
        node.title = statusText;
    };

    return { update };
})();

const connectionInit = window.ConnectionInit;
if (!connectionInit || typeof connectionInit.createConnectionInitializer !== 'function') {
    throw new Error('ConnectionInit not found. Please load connection-init.js before renderer.js');
}
const connectionInitializer = connectionInit.createConnectionInitializer({
    retry,
    dollar: $,
    handleApiError,
    debugWarn,
    getApiRaw: () => apiRaw,
    appState,
    onInstancesReady: () => renderInputSources(),
    onActiveLayout: (layout) => renderLayout(layout),
    setCurrentLayoutId: (id) => { currentLayoutId = id; },
    timeoutMs: 5000,
    onStateChange: ({ state, context }) => {
        connectionStatusUI.update(state, context);
        debugLog('[connection.state]', state);
    },
});

async function initLayouts() {
    return await connectionInitializer.initLayouts();
}

let layoutCanvasRenderer = null;
function ensureLayoutCanvasRenderer() {
    if (layoutCanvasRenderer) return layoutCanvasRenderer;
    const layoutCanvas = window.LayoutCanvas;
    if (!layoutCanvas || typeof layoutCanvas.createLayoutCanvasRenderer !== 'function') {
        throw new Error('LayoutCanvas not found. Please load layout-canvas.js before renderer.js');
    }
    layoutCanvasRenderer = layoutCanvas.createLayoutCanvasRenderer({
        dollar: $,
        resetDragUI,
        setElFromURect,
        getInstanceName,
        normalizeSegmentRect,
        renderLayoutsTemplatesList,
        setCustomBaseline,
        getURectFromEl,
        getCanvasSizePx,
        clamp,
        rectsOverlap,
        updateSegmentRectSafe,
        markCustomDirty,
    });
    return layoutCanvasRenderer;
}

function buildSegmentElement(params) {
    return ensureLayoutCanvasRenderer().buildSegmentElement(params);
}

function renderLayout(layout) {
    return ensureLayoutCanvasRenderer().renderLayout(layout);
}

function setupEventListeners() {
    if (listenersBound) return;
    listenersBound = true;

    const exitBtn = $.id('exitBtn');
    if (exitBtn) {
        exitBtn.addEventListener('click', () => {
            try {
                if (typeof require === 'function') {
                    const { ipcRenderer } = require('electron');
                    ipcRenderer.send('quit-app');
                } else {
                    window.close();
                }
            } catch (_) {}
        });
    }

    const topNav = $.get('.top-nav');
    if (topNav) {
        topNav.addEventListener('click', async (e) => {
            try {
                const tab = e.target.closest('.tab');
                if (!tab) return;
                
                $.all('.tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');

                const name = tab.textContent.trim();
                if (name === 'Layouts') {
                    await exitCurrentLayout();
                    showView('layouts');
                    await renderLayoutsPage();
                } else if (name === 'Custom') {
                    showView('custom');
                    scheduleTemplatesRefresh();
                    setTimeout(() => window.dispatchEvent(new Event('resize')), 0);
                }
            } catch (err) {
                handleApiError('topNav.click', err, { userMessage: 'Failed to switch view', warningDuration: 2500 });
            }
        });
    }

    initChoSwitcher();
    
    const editBtn = $.id('layoutsEditBtn');
    if (editBtn) {
        editBtn.addEventListener('click', async () => {
            try {
                appState.layoutsEdit = !appState.layoutsEdit;
                const view = $.get('.view-layouts');
                if (view) view.classList.toggle('editing', appState.layoutsEdit);
                await renderLayoutsPage();
            } catch (err) {
                handleApiError('editBtn.click', err, { userMessage: 'Failed to switch edit mode', warningDuration: 2500 });
            }
        });
    }

    const addFab = $.id('addLayoutFab');
    if (addFab) {
        addFab.addEventListener('click', async () => {
            try {
                appState.selectedFilterIds = new Set();
                appState.matchingSelectedId = null;
                showView('filters');
                await renderFiltersPage();
            } catch (err) {
                handleApiError('addFab.click', err, { userMessage: 'Failed to add layout', warningDuration: 2500 });
            }
        });
    }

    const filtersBack = $.id('filtersBackBtn');
    if (filtersBack) {
        filtersBack.addEventListener('click', async () => {
            try {
                showView('layouts');
                await renderLayoutsPage();
            } catch (err) {
                handleApiError('filtersBack.click', err, { userMessage: 'Failed to go back', warningDuration: 2500 });
            }
        });
    }
    const deselect = $.id('filtersDeselectBtn');
    if (deselect) {
        deselect.addEventListener('click', async () => {
            try {
                appState.selectedFilterIds = new Set();
                await renderFiltersPage();
            } catch (err) {
                handleApiError('deselect.click', err, { userMessage: 'Failed to deselect', warningDuration: 2500 });
            }
        });
    }
    const seeResults = $.id('seeResultsBtn');
    if (seeResults) {
        seeResults.addEventListener('click', async () => {
            try {
                showView('matching');
                await renderMatchingPage();
            } catch (err) {
                handleApiError('seeResults.click', err, { userMessage: 'Failed to view results', warningDuration: 2500 });
            }
        });
    }

    const matchingBack = $.id('matchingBackBtn');
    if (matchingBack) {
        matchingBack.addEventListener('click', async () => {
            try {
                showView('filters');
                await renderFiltersPage();
            } catch (err) {
                handleApiError('matchingBack.click', err, { userMessage: 'Failed to go back', warningDuration: 2500 });
            }
        });
    }

    setupInputDragListeners();

    const inputSources = $.id('inputSources');
    const scrollLeft = $.id('inputsScrollLeft');
    const scrollRight = $.id('inputsScrollRight');
    if (scrollLeft && inputSources) {
        scrollLeft.addEventListener('click', () => {
            try {
                const step = Math.max(160, Math.round(inputSources.clientWidth * 0.7));
                inputSources.scrollBy({ left: -step, behavior: 'smooth' });
            } catch (err) {
                console.error('Scroll left error:', err);
            }
        });
    }
    if (scrollRight && inputSources) {
        scrollRight.addEventListener('click', () => {
            try {
                const step = Math.max(160, Math.round(inputSources.clientWidth * 0.7));
                inputSources.scrollBy({ left: step, behavior: 'smooth' });
            } catch (err) {
                console.error('Scroll right error:', err);
            }
        });
    }
    if (inputSources) {
        inputSources.addEventListener('wheel', (e) => {
            try {
                const dx = Math.abs(e.deltaX);
                const dy = Math.abs(e.deltaY);
                if (dy > dx) {
                    inputSources.scrollLeft += e.deltaY;
                    e.preventDefault();
                }
            } catch (err) {
                console.error('Wheel scroll error:', err);
            }
        }, { passive: false });
    }
    
    const canvasInnerForSelect = $.get('.layout-canvas-inner');
    if (canvasInnerForSelect) {
        canvasInnerForSelect.addEventListener('click', (e) => {
            try {
                if (e.target === canvasInnerForSelect) {
                    $.all('.layout-segment').forEach(s => s.classList.remove('selected'));
                }
            } catch (err) {
                console.error('Canvas click error:', err);
            }
        });
    }
    
    document.querySelectorAll('.control-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            try {
                const action = btn.getAttribute('data-action');
                if (action === 'expand') {
                    await ui.alert('Beacon Video Manager Demo for GE', { title: 'Notice' });
                } else if (action === 'duplicate') {
                    await duplicateSelectedSegment();
                } else if (action === 'delete') {
                    await deleteSelectedSegment();
                } else if (action === 'settings') {
                    await ui.alert('Beacon Video Manager Demo for GE', { title: 'Notice' });
                }
            } catch (err) {
                handleApiError(`controlBtn.${btn.getAttribute('data-action')}`, err, { userMessage: 'Operation failed', warningDuration: 2500 });
            }
        });
    });

    const saveBtn = $.get('.view-custom .save-circle[data-action="save"]');
    if (saveBtn) {
        saveBtn.addEventListener('click', async () => {
            try {
                if (backupLayoutId) {
                    hasManuallySaved = true;
                    $.showWarning('Layout saved, backup will be discarded on exit', 1500, 'success');
                } else {
                    await saveCurrentLayout();
                }
            } catch (err) {
                handleApiError('saveBtn.click', err, { userMessage: 'Save failed', warningDuration: 2500 });
            }
        });
    }

    document.addEventListener('pointermove', handleMouseMove);
    document.addEventListener('pointerup', async (e) => {
        try {
            await handleMouseUp(e);
        } catch (err) {
            handleApiError('global.pointerup', err, { userMessage: 'Drag operation failed', warningDuration: 2500 });
        }
    });
    document.addEventListener('pointercancel', async (e) => {
        try {
            await handleMouseUp(e);
        } catch (err) {
            handleApiError('global.pointercancel', err, { userMessage: 'Drag operation failed', warningDuration: 2500 });
        }
    });
    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', async (e) => {
        try {
            await handleMouseUp(e);
        } catch (err) {
            handleApiError('global.mouseup', err, { userMessage: 'Drag operation failed', warningDuration: 2500 });
        }
    });
    
    const canvas = $.get('.layout-canvas-inner');
    if (canvas) {
        canvas.addEventListener('dragover', (e) => {
            e.preventDefault();
        });
        canvas.addEventListener('drop', handleDrop);
    }

    window.addEventListener('resize', debounce(() => {
        if (dragState.isDragging) {
            refreshDragCanvasMetrics();
        }
        $.all('.layout-canvas-inner .layout-segment').forEach(seg => {
            setElFromURect(seg, getURectFromEl(seg));
        });
    }, 150));
}

let dragDropController = null;
let segmentEditorController = null;
function ensureDragDropController() {
    if (dragDropController) return dragDropController;
    const layoutCanvas = window.LayoutCanvas;
    if (!layoutCanvas || typeof layoutCanvas.createDragDropController !== 'function') {
        throw new Error('LayoutCanvas drag-drop controller not found. Please load layout-canvas.js before renderer.js');
    }
    dragDropController = layoutCanvas.createDragDropController({
        dollar: $,
        dragState,
        appState,
        px2nX,
        px2nY,
        n2pxX,
        n2pxY,
        n2pxW,
        n2pxH,
        clamp,
        rectsOverlap,
        getAllSegments,
        getURectFromEl,
        updateDropPlaceholder,
        markCustomDirty,
        createNewSegment,
        getApi: () => api,
        getCurrentLayoutId: () => currentLayoutId,
        isDeferPutUntilSave: () => DEFER_PUT_UNTIL_SAVE,
        resetDragUI,
        handleApiError,
        showWarning,
        debugLog,
    });
    return dragDropController;
}

function ensureSegmentEditorController() {
    if (segmentEditorController) return segmentEditorController;
    const layoutCanvas = window.LayoutCanvas;
    if (!layoutCanvas || typeof layoutCanvas.createSegmentEditorController !== 'function') {
        throw new Error('LayoutCanvas segment-editor controller not found. Please load layout-canvas.js before renderer.js');
    }
    segmentEditorController = layoutCanvas.createSegmentEditorController({
        dollar: $,
        ui,
        getApi: () => api,
        getCurrentLayoutId: () => currentLayoutId,
        isDeferPutUntilSave: () => DEFER_PUT_UNTIL_SAVE,
        constants: CONSTANTS,
        clamp,
        px2nX,
        px2nY,
        getURectFromEl,
        getCanvasSizePx,
        rectsOverlap,
        buildSegmentElement,
        allocTempSegmentId,
        invalidateSegmentsCache,
        markCustomDirty,
        getInstanceName,
        addSegmentSafe,
        renderLayout,
        uRectToDevRectSafe,
        deviceSize: { w: DEVICE_W, h: DEVICE_H },
    });
    return segmentEditorController;
}

function createDragPreview(sourceElement) {
    return ensureDragDropController().createDragPreview(sourceElement);
}

function computeDropPlacement(clientX, clientY) {
    return ensureDragDropController().computeDropPlacement(clientX, clientY);
}

function handleMouseMove(e) {
    return ensureDragDropController().handleMouseMove(e);
}

async function handleMouseUp(e) {
    return await ensureDragDropController().handleMouseUp(e);
}

function handleDrop(e) {
    return ensureDragDropController().handleDrop(e);
}

async function createNewSegment(x, y, sourceText, instanceId, preset) {
    return await ensureSegmentEditorController().createNewSegment(x, y, sourceText, instanceId, preset);
}

async function deleteSelectedSegment() {
    return await ensureSegmentEditorController().deleteSelectedSegment();
}

async function duplicateSelectedSegment() {
    return await ensureSegmentEditorController().duplicateSelectedSegment();
}

function getSegmentsSorted() {
    return getAllSegments()
        .sort((a, b) => (a.offsetTop - b.offsetTop) || (a.offsetLeft - b.offsetLeft));
}

async function saveCurrentLayout() {
    return await runSingleFlight('saveCurrentLayout', async () => {
        const t0 = nowMs();
        cancelAutoSaveTimer();
        if (DEFER_PUT_UNTIL_SAVE && appState.customDirty) {
            await commitCanvasEditsToDevice(currentLayoutId);
            $.showWarning('Layout saved to device (not activated)', 1800, 'success');
            await renderLayoutsTemplatesList();
        }
        debugPerf('saveCurrentLayout', t0);
    });
}

function scrollToLayoutInSidebar(layoutId) {
    if (!layoutId) return;
    
    const container = $.get('.templates-layouts-list');
    if (!container) return;
    
    const targetItem = container.querySelector(`.layout-item[data-layout-id="${layoutId}"]`);
    if (!targetItem) return;
    
    container.querySelectorAll('.layout-item').forEach(item => item.classList.remove('active'));
    targetItem.classList.add('active');
    
    targetItem.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
