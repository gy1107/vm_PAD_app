(() => {
    /**
     * 连接状态机：
     * idle -> connecting -> ready
     *                      \-> failed -> retrying -> connecting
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

    window.ConnectionState = {
        createConnectionStateMachine,
    };
})();