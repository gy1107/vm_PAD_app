(() => {
    /**
     * 解析模块职责：
     * - 输入：设备返回的 XML / JSON / 原始 payload
     * - 输出：前端统一使用的布局模型
     * 该模块只做纯解析，不发请求、不操作 DOM。
     */

    /**
     * 解析 XML 字符串并校验 parse 错误。
     * @param {string} xmlText XML 文本。
     * @returns {Document}
     */
    function parseXml(xmlText) {
        const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
        if (doc.getElementsByTagName('parsererror').length) {
            throw new Error('XML parse error');
        }
        return doc;
    }

    /**
     * 解析 JSON 字符串。
     * @param {string} jsonText JSON 文本。
     * @returns {any}
     */
    function parseJson(jsonText) {
        return JSON.parse(jsonText);
    }

    /**
     * 按响应内容自动识别 JSON 或 XML 并解析。
     * @param {{text:string,contentType?:string}} payload 原始响应体。
     * @returns {any|Document}
     */
    function parseAnyResponse(payload) {
        const s = (payload.text || '').trim();
        const ct = (payload.contentType || '').toLowerCase();
        if (ct.includes('json') || s.startsWith('{') || s.startsWith('[')) return parseJson(payload.text);
        return parseXml(payload.text);
    }

    /**
     * 读取指定 XML 节点首个子标签文本。
     * @param {Element} el 父节点。
     * @param {string} tag 子标签名。
     * @returns {string}
     */
    function firstText(el, tag) {
        const n = el.getElementsByTagName(tag)[0];
        return n ? (n.textContent || '').trim() : '';
    }

    /**
     * 将 inputs 的 XML 响应解析为统一数组结构。
     * @param {string} xmlText XML 文本。
     * @returns {Array<{id:number,resolution:{width:number,height:number}}>}
     */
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

    /**
     * 将 inputs 的 JSON 响应解析为统一数组结构。
     * @param {any} obj JSON 对象。
     * @returns {Array<{id:number,resolution:{width:number,height:number}}>}
     */
    function parseInputsJson(obj) {
        const arr = Array.isArray(obj) ? obj : (obj.inputs || obj.data || []);
        return (arr || []).map((it) => {
            const id = Number(it.id);
            const w = Number(it.width ?? it.resolution?.width ?? it.resolution?.w ?? 0);
            const h = Number(it.height ?? it.resolution?.height ?? it.resolution?.h ?? 0);
            return { id, resolution: { width: w || 0, height: h || 0 } };
        }).filter((x) => Number.isFinite(x.id));
    }

    /**
     * 将 instances 的 XML 响应解析为统一数组结构。
     * @param {string} xmlText XML 文本。
     * @returns {Array<{id:number,name:string,input:number,crop?:string}>}
     */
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

    /**
     * 将 instances 的 JSON 响应解析为统一数组结构。
     * @param {any} obj JSON 对象。
     * @returns {Array<{id:number,name:string,input:number,crop?:string}>}
     */
    function parseInstancesJson(obj) {
        const arr = Array.isArray(obj) ? obj : (obj.instances || obj.data || []);
        return (arr || []).map((it) => ({
            id: Number(it.id),
            name: String(it.name ?? ''),
            input: Number(it.input ?? -1),
            crop: it.crop ?? undefined,
        })).filter((x) => Number.isFinite(x.id));
    }

    /**
     * 解析单个 `<layout>` XML 节点为统一布局对象。
     * @param {Element} layoutEl layout 节点。
     * @returns {{id:number,name:string,segments:Array<Object>}}
     */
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

    /**
     * /layouts XML 常用于列表展示，默认只返回 id/name。
     * 明细由 getLayout 或后续补全流程处理。
     */
    /**
     * 解析 layouts 列表 XML（默认仅提取 id/name）。
     * @param {string} xmlText XML 文本。
     * @returns {Array<{id:number,name:string}>}
     */
    function parseLayoutsXml(xmlText) {
        const doc = parseXml(xmlText);
        const layouts = Array.from(doc.getElementsByTagName('layout'));
        return layouts.map((l) => ({
            id: parseInt(firstText(l, 'id'), 10),
            name: firstText(l, 'name'),
        })).filter((x) => Number.isFinite(x.id));
    }

    /**
     * 标准化 layout JSON 结构（兼容多种字段命名）。
     * @param {any} obj 原始对象。
     * @returns {{id:number,name:string,segments:Array<Object>}}
     */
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

    /**
     * 解析 layouts 列表 JSON（保留可能存在的 segments）。
     * @param {any} obj 原始对象。
     * @returns {Array<{id:number,name:string,segments?:Array<Object>}>}
     */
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

    /**
     * 解析单布局 XML 响应（必须包含 `<layout>`）。
     * @param {string} xmlText XML 文本。
     * @returns {{id:number,name:string,segments:Array<Object>}}
     */
    function parseSingleLayoutXml(xmlText) {
        const doc = parseXml(xmlText);
        const layoutEl = doc.getElementsByTagName('layout')[0];
        if (!layoutEl) throw new Error('No <layout> in response');
        return parseLayoutEl(layoutEl);
    }

    window.LayoutParsers = {
        parseXml,
        parseJson,
        parseAnyResponse,
        firstText,
        parseInputsXml,
        parseInputsJson,
        parseInstancesXml,
        parseInstancesJson,
        parseLayoutEl,
        parseLayoutsXml,
        normalizeLayoutJson,
        parseLayoutsJson,
        parseSingleLayoutXml,
    };
})();