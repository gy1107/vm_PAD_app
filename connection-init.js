(() => {
    /**
     * 连接状态机（内联）
     */
    function createConnectionStateMachine(deps = {}) {
        const onChange = (typeof deps.onChange === 'function') ? deps.onChange : null;
        let state = 'idle';
        let context = {
            attempt: 0,
            lastError: null,
            updatedAt: Date.now(),
        };

        const emit = (event) => {
            if (!onChange) return;
            try {
                onChange({ state, context: { ...context }, event });
            } catch (_) {}
        };

        const transition = (event, payload = {}) => {
            switch (event) {
                case 'INIT_START': {
                    if (state === 'idle' || state === 'failed' || state === 'ready' || state === 'retrying') {
                        state = 'connecting';
                        context = {
                            ...context,
                            attempt: Math.max(1, Number(context.attempt || 0) + 1),
                            lastError: null,
                            updatedAt: Date.now(),
                        };
                    }
                    break;
                }
                case 'INIT_SUCCESS': {
                    if (state === 'connecting') {
                        state = 'ready';
                        context = { ...context, lastError: null, updatedAt: Date.now() };
                    }
                    break;
                }
                case 'INIT_FAIL': {
                    if (state === 'connecting' || state === 'retrying') {
                        state = 'failed';
                        context = { ...context, lastError: payload.error || null, updatedAt: Date.now() };
                    }
                    break;
                }
                case 'RETRY': {
                    if (state === 'failed') {
                        state = 'retrying';
                        context = { ...context, updatedAt: Date.now() };
                    }
                    break;
                }
                case 'RESET': {
                    state = 'idle';
                    context = { attempt: 0, lastError: null, updatedAt: Date.now() };
                    break;
                }
                default:
                    break;
            }
            emit(event);
            return { state, context: { ...context } };
        };

        return {
            getState: () => state,
            getContext: () => ({ ...context }),
            transition,
        };
    }

    /**
     * 连接初始化模块
     */
    function createConnectionInitializer(deps = {}) {
        const {
            retry,
            dollar,
            handleApiError,
            debugWarn,
            getApiRaw,
            appState,
            onInstancesReady,
            onActiveLayout,
            setCurrentLayoutId,
            timeoutMs = 5000,
            onStateChange,
        } = deps;
        if (typeof retry !== 'function') throw new Error('createConnectionInitializer requires retry');
        if (!dollar || typeof dollar.showWarning !== 'function') throw new Error('createConnectionInitializer requires dollar util');
        if (typeof handleApiError !== 'function') throw new Error('createConnectionInitializer requires handleApiError');
        if (typeof debugWarn !== 'function') throw new Error('createConnectionInitializer requires debugWarn');
        if (typeof getApiRaw !== 'function') throw new Error('createConnectionInitializer requires getApiRaw');
        if (!appState || typeof appState !== 'object') throw new Error('createConnectionInitializer requires appState');
        if (typeof onInstancesReady !== 'function') throw new Error('createConnectionInitializer requires onInstancesReady');
        if (typeof onActiveLayout !== 'function') throw new Error('createConnectionInitializer requires onActiveLayout');
        if (typeof setCurrentLayoutId !== 'function') throw new Error('createConnectionInitializer requires setCurrentLayoutId');

        const machine = createConnectionStateMachine({ onChange: onStateChange });
        let inflightInitPromise = null;

        const showConnectFailedDialog = (err) => new Promise((resolve) => {
            const overlay = document.createElement('div');
            overlay.style.cssText = [
                'position:fixed', 'left:0', 'top:0', 'right:0', 'bottom:0',
                'background:rgba(0,0,0,0.45)', 'z-index:99999', 'display:flex',
                'align-items:center', 'justify-content:center', 'padding:16px',
            ].join(';');
            const panel = document.createElement('div');
            panel.style.cssText = [
                'width:min(480px, 100%)', 'background:#1e1f24', 'color:#fff',
                'border:1px solid rgba(255,255,255,0.12)', 'border-radius:10px',
                'box-shadow:0 10px 30px rgba(0,0,0,0.35)', 'padding:14px',
                'font-size:14px', 'line-height:1.55',
            ].join(';');
            const title = document.createElement('div');
            title.textContent = 'Device connection error';
            title.style.cssText = 'font-weight:600;margin-bottom:10px;';
            const content = document.createElement('div');
            content.textContent =
                'Cannot access device.\n\n'
                + `Current error: ${String(err)}\n\n`
                + 'Tip: Device backend not ready, you can retry connection later.';
            content.style.cssText = 'white-space:pre-wrap;';
            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';
            const closeBtn = document.createElement('button');
            closeBtn.textContent = 'Close';
            closeBtn.style.cssText = 'padding:7px 12px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:transparent;color:#fff;cursor:pointer;';
            const retryBtn = document.createElement('button');
            retryBtn.textContent = 'Retry connection';
            retryBtn.style.cssText = 'padding:7px 12px;border-radius:6px;border:0;background:#3b82f6;color:#fff;cursor:pointer;';
            const done = (shouldRetry) => {
                try {
                    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                } catch (_) {}
                resolve(Boolean(shouldRetry));
            };
            closeBtn.onclick = () => done(false);
            retryBtn.onclick = () => done(true);
            actions.appendChild(closeBtn);
            actions.appendChild(retryBtn);
            panel.appendChild(title);
            panel.appendChild(content);
            panel.appendChild(actions);
            overlay.appendChild(panel);
            document.body.appendChild(overlay);
            retryBtn.focus();
        });

        async function runInitAttempt() {
            const initDeadlineAt = Date.now() + timeoutMs;
            let countdownTimer = null;
            let countdownLastSecond = -1;
            let connectingDialog = null;
            const initAbortController = new AbortController();
            let initAbortTimer = null;

            const clearInitCountdown = () => {
                if (!countdownTimer) return;
                clearInterval(countdownTimer);
                countdownTimer = null;
                countdownLastSecond = -1;
            };
            const openConnectingDialog = () => {
                if (connectingDialog) return;
                const overlay = document.createElement('div');
                overlay.style.cssText = [
                    'position:fixed', 'left:0', 'top:0', 'right:0', 'bottom:0',
                    'background:rgba(0,0,0,0.42)', 'z-index:99998', 'display:flex',
                    'align-items:center', 'justify-content:center', 'padding:16px',
                ].join(';');
                const panel = document.createElement('div');
                panel.style.cssText = [
                    'width:min(420px, 100%)', 'background:#1e1f24', 'color:#fff',
                    'border:1px solid rgba(255,255,255,0.12)', 'border-radius:10px',
                    'box-shadow:0 10px 30px rgba(0,0,0,0.35)', 'padding:14px',
                    'font-size:14px', 'line-height:1.55',
                ].join(';');
                const title = document.createElement('div');
                title.textContent = 'Connecting to device';
                title.style.cssText = 'font-weight:600;margin-bottom:10px;';
                const content = document.createElement('div');
                content.textContent = 'Connecting to device...';
                panel.appendChild(title);
                panel.appendChild(content);
                overlay.appendChild(panel);
                document.body.appendChild(overlay);
                connectingDialog = { overlay, content };
            };
            const closeConnectingDialog = () => {
                if (!connectingDialog) return;
                try {
                    if (connectingDialog.overlay && connectingDialog.overlay.parentNode) {
                        connectingDialog.overlay.parentNode.removeChild(connectingDialog.overlay);
                    }
                } catch (_) {}
                connectingDialog = null;
            };
            const createInitTimeoutError = () => {
                const timeoutErr = new Error(`init real api timeout after ${timeoutMs}ms`);
                timeoutErr.name = 'INIT_REAL_API_TIMEOUT';
                timeoutErr.status = 408;
                return timeoutErr;
            };
            const abortInitRequests = () => {
                if (initAbortTimer) {
                    clearTimeout(initAbortTimer);
                    initAbortTimer = null;
                }
                if (!initAbortController.signal.aborted) {
                    try {
                        initAbortController.abort(createInitTimeoutError());
                    } catch (_) {}
                }
            };
            const countdownTick = () => {
                const leftMs = Math.max(0, initDeadlineAt - Date.now());
                const leftSec = Math.ceil(leftMs / 1000);
                if (leftSec === countdownLastSecond) return;
                countdownLastSecond = leftSec;
                if (connectingDialog && connectingDialog.content) {
                    connectingDialog.content.textContent = `Connecting... ${leftSec}s `;
                }
                dollar.showWarning(`Connecting, ${leftSec}s `, 1100, 'warn');
            };
            const startInitCountdown = () => {
                if (countdownTimer) return;
                openConnectingDialog();
                countdownTick();
                countdownTimer = setInterval(() => {
                    countdownTick();
                    if (Date.now() >= initDeadlineAt) {
                        abortInitRequests();
                        clearInitCountdown();
                    }
                }, 250);
            };

            startInitCountdown();
            initAbortTimer = setTimeout(() => {
                abortInitRequests();
                clearInitCountdown();
            }, timeoutMs);

            const retryIpc = (fn, context) => retry(fn, {
                attempts: 20,
                delayMs: 180,
                backoffFactor: 1,
                shouldRetry: (e) => {
                    const retryable = e && (
                        e.name === 'IPC_FAILED'
                        || e.name === 'REQUEST_TIMEOUT'
                        || Number(e.status) === 503
                    );
                    if (e && e.name === 'REQUEST_ABORTED') return false;
                    return Boolean(retryable && Date.now() < initDeadlineAt && !initAbortController.signal.aborted);
                },
                onRetry: (e, attempt, total) => {
                    startInitCountdown();
                    handleApiError(context, e, { showUserWarning: false, logLevel: 'warn', includeRawError: false });
                    debugWarn(`[${context}] retry ${attempt + 1}/${total}`);
                },
            });

            try {
                const apiRaw = getApiRaw();
                const getInitRequestOptions = () => ({
                    signal: initAbortController.signal,
                    scope: 'init-connect',
                    timeoutMs: Math.max(1, initDeadlineAt - Date.now()),
                });

                const inputsTask = retryIpc(() => apiRaw.getInputs(getInitRequestOptions()), 'initLayouts.inputs');
                const instancesTask = retryIpc(() => apiRaw.getInstances(getInitRequestOptions()), 'initLayouts.instances');
                const layoutsTask = retryIpc(() => apiRaw.getLayouts(getInitRequestOptions()), 'initLayouts.layouts');
                const activeLayoutTask = retryIpc(() => apiRaw.getActiveLayout(getInitRequestOptions()), 'initLayouts.activeLayout');

                const [inputsResult, instancesResult, layoutsResult, activeLayoutResult] = await Promise.allSettled([
                    inputsTask, instancesTask, layoutsTask, activeLayoutTask,
                ]);

                if (inputsResult.status === 'fulfilled') {
                    appState.inputs = inputsResult.value;
                } else {
                    const e = inputsResult.reason;
                    if (e && e.name === 'IPC_FAILED') {
                        handleApiError('initLayouts.inputs', e, { logLevel: 'warn', userMessage: 'Device backend not ready (ipc_failed), Inputs temporarily unavailable', warningDuration: 4000 });
                    } else {
                        handleApiError('initLayouts.inputs', e, { logLevel: 'warn', userMessage: 'Inputs API unavailable (will continue loading layouts/instances)', warningDuration: 4000 });
                    }
                }

                const fatalError =
                    (instancesResult.status === 'rejected' && instancesResult.reason)
                    || (layoutsResult.status === 'rejected' && layoutsResult.reason)
                    || (activeLayoutResult.status === 'rejected' && activeLayoutResult.reason)
                    || null;
                if (fatalError) throw fatalError;

                appState.instances = instancesResult.value;
                appState.layouts = layoutsResult.value;
                onInstancesReady();
                appState.activeLayoutId = activeLayoutResult.value.id;
                setCurrentLayoutId(activeLayoutResult.value.id);
                onActiveLayout(activeLayoutResult.value);
            } finally {
                abortInitRequests();
                clearInitCountdown();
                closeConnectingDialog();
            }
        }

        async function initLayouts() {
            if (inflightInitPromise) return await inflightInitPromise;
            inflightInitPromise = (async () => {
                while (true) {
                    machine.transition('INIT_START');
                    try {
                        await runInitAttempt();
                        machine.transition('INIT_SUCCESS');
                        return;
                    } catch (e) {
                        machine.transition('INIT_FAIL', { error: e });
                        handleApiError('initLayouts.connectionFailed', e, { userMessage: 'Real device initialization failed', warningDuration: 5000 });
                        const shouldRetry = await showConnectFailedDialog(e);
                        if (!shouldRetry) throw e;
                        machine.transition('RETRY');
                    }
                }
            })().finally(() => {
                inflightInitPromise = null;
            });
            return await inflightInitPromise;
        }

        return {
            initLayouts,
            getConnectionState: () => machine.getState(),
            getConnectionContext: () => machine.getContext(),
        };
    }

    window.ConnectionInit = { createConnectionInitializer };
})();