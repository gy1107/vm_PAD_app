(() => {
    /**
     * 视图路由模块：
     * - 统一 showView 行为
     * - 负责请求作用域切换与旧视图在途请求取消
     */
    function createViewRouter(deps = {}) {
        const {
            getAppState,
            setRequestScope,
            cancelScopeRequests,
            dollar,
            resetDragUI,
        } = deps;
        if (typeof getAppState !== 'function') throw new Error('createViewRouter requires getAppState');
        if (typeof setRequestScope !== 'function') throw new Error('createViewRouter requires setRequestScope');
        if (typeof cancelScopeRequests !== 'function') throw new Error('createViewRouter requires cancelScopeRequests');
        if (!dollar || typeof dollar.all !== 'function' || typeof dollar.get !== 'function') {
            throw new Error('createViewRouter requires dollar util');
        }
        if (typeof resetDragUI !== 'function') throw new Error('createViewRouter requires resetDragUI');

        const SCOPES = ['layouts', 'filters', 'matching', 'custom'];

        function showView(name) {
            const appState = getAppState();
            const prev = appState.view;
            appState.view = name;
            setRequestScope(name);
            SCOPES.forEach((scope) => {
                if (scope !== name && scope !== prev) cancelScopeRequests(scope);
            });
            if (prev && prev !== name) cancelScopeRequests(prev);
            dollar.all('.view').forEach((v) => v.classList.remove('active'));
            const el = dollar.get(`.view[data-view="${name}"]`);
            if (el) el.classList.add('active');
            resetDragUI();
        }

        return { showView };
    }

    window.ViewRouting = { createViewRouter };
})();