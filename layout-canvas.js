// layout-canvas.js
(() => {
    const SEGMENT_CONTROLS_HTML = `
                    <div class="control-point top-left"></div>
                    <div class="control-point mid-top"></div>
                    <div class="control-point top-right"></div>
                    <div class="control-point mid-left"></div>
                    <div class="control-point mid-right"></div>
                    <div class="control-point bottom-left"></div>
                    <div class="control-point mid-bottom"></div>
                    <div class="control-point bottom-right"></div>
                `;

    function createLayoutCanvasRenderer(deps = {}) {
        const {
            dollar,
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
        } = deps;

        if (!dollar || typeof dollar.get !== 'function') throw new Error('createLayoutCanvasRenderer requires dollar util');
        if (typeof resetDragUI !== 'function') throw new Error('createLayoutCanvasRenderer requires resetDragUI');
        if (typeof setElFromURect !== 'function') throw new Error('createLayoutCanvasRenderer requires setElFromURect');
        if (typeof getInstanceName !== 'function') throw new Error('createLayoutCanvasRenderer requires getInstanceName');
        if (typeof normalizeSegmentRect !== 'function') throw new Error('createLayoutCanvasRenderer requires normalizeSegmentRect');
        if (typeof renderLayoutsTemplatesList !== 'function') throw new Error('createLayoutCanvasRenderer requires renderLayoutsTemplatesList');
        if (typeof setCustomBaseline !== 'function') throw new Error('createLayoutCanvasRenderer requires setCustomBaseline');
        if (typeof getURectFromEl !== 'function') throw new Error('createLayoutCanvasRenderer requires getURectFromEl');
        if (typeof getCanvasSizePx !== 'function') throw new Error('createLayoutCanvasRenderer requires getCanvasSizePx');
        if (typeof clamp !== 'function') throw new Error('createLayoutCanvasRenderer requires clamp');
        if (typeof rectsOverlap !== 'function') throw new Error('createLayoutCanvasRenderer requires rectsOverlap');
        if (typeof updateSegmentRectSafe !== 'function') throw new Error('createLayoutCanvasRenderer requires updateSegmentRectSafe');
        if (typeof markCustomDirty !== 'function') throw new Error('createLayoutCanvasRenderer requires markCustomDirty');

        const segmentById = new Map();
        const segmentList = [];
        const SEG_QUERY = '.layout-canvas-inner .layout-segment';
        const toKey = (segmentId) => String(segmentId);
        const isSameURect = (a, b) =>
            Math.abs((a.x || 0) - (b.x || 0)) < 1e-6 &&
            Math.abs((a.y || 0) - (b.y || 0)) < 1e-6 &&
            Math.abs((a.width || 0) - (b.width || 0)) < 1e-6 &&
            Math.abs((a.height || 0) - (b.height || 0)) < 1e-6;
        const appendUnique = (el) => {
            if (!el || segmentList.includes(el)) return;
            segmentList.push(el);
        };
        const removeFromList = (el) => {
            const idx = segmentList.indexOf(el);
            if (idx >= 0) segmentList.splice(idx, 1);
        };
        const registerSegment = (el) => {
            if (!el) return;
            appendUnique(el);
            const key = toKey(el.getAttribute('data-segment-id'));
            segmentById.set(key, el);
        };
        const unregisterSegment = (el) => {
            if (!el) return;
            removeFromList(el);
            const key = toKey(el.getAttribute('data-segment-id'));
            if (segmentById.get(key) === el) segmentById.delete(key);
        };
        const syncSegmentsFromDom = () => {
            segmentById.clear();
            segmentList.length = 0;
            Array.from(dollar.all(SEG_QUERY)).forEach((el) => registerSegment(el));
        };
        const getSegmentElements = () => {
            if (!segmentList.length) syncSegmentsFromDom();
            return segmentList.slice();
        };
        const invalidateSegmentCache = () => {
            syncSegmentsFromDom();
        };

        let lastRenderedLayoutId = null;
        let lastRenderedSegmentsHash = null;

        function computeSegmentsHash(segments) {
            if (!segments || !segments.length) return 'empty';
            return segments.map(s => `${s.id}|${s.instance}|${s.x}|${s.y}|${s.width}|${s.height}`).join(';');
        }

        function attachSegmentHandlers(segEl) {
            const newSegment = segEl;

            const getAllOtherSegments = () => 
                Array.from(dollar.all('.layout-canvas-inner .layout-segment')).filter(seg => seg !== newSegment);

            // ----- 拖拽启动（鼠标 + 触摸）-----
            const handleDragStart = (e) => {
                e.preventDefault();
                const clientX = e.touches ? e.touches[0].clientX : e.clientX;
                const clientY = e.touches ? e.touches[0].clientY : e.clientY;

                dollar.removeSelected('.layout-segment');
                newSegment.classList.add('selected');

                let isDragging = true;
                const startClientX = clientX;
                const startClientY = clientY;
                const startRect = getURectFromEl(newSegment);
                const otherSegs = getAllOtherSegments();

                const moveHandler = (moveEvent) => {
                    if (!isDragging) return;
                    moveEvent.preventDefault();
                    const moveClientX = moveEvent.touches ? moveEvent.touches[0].clientX : moveEvent.clientX;
                    const moveClientY = moveEvent.touches ? moveEvent.touches[0].clientY : moveEvent.clientY;
                    const dxPx = moveClientX - startClientX;
                    const dyPx = moveClientY - startClientY;
                    const canvasSize = getCanvasSizePx();
                    const dxU = dxPx / canvasSize.w;
                    const dyU = dyPx / canvasSize.h;

                    const nx = clamp(startRect.x + dxU, 0, 1 - startRect.width);
                    const ny = clamp(startRect.y + dyU, 0, 1 - startRect.height);
                    const cand = { x: nx, y: ny, width: startRect.width, height: startRect.height };

                    setElFromURect(newSegment, cand);
                    markCustomDirty();
                };

                const upHandler = async (e) => {
                    if (isDragging) {
                        const finalRect = getURectFromEl(newSegment);
                        const hasConflict = otherSegs.some(seg => rectsOverlap(finalRect, getURectFromEl(seg)));
                        if (hasConflict) {
                            setElFromURect(newSegment, startRect);
                            dollar.showWarning('Cannot place: overlaps with other segment');
                        } else {
                            markCustomDirty();
                            const editedId = newSegment.getAttribute('data-segment-id');
                            if (editedId) window.lastEditedSegmentId = editedId;
                        }
                        // ★ 如果是点击选择（无实际移动），也要记录，覆盖旧值
                        const clientX = e.clientX !== undefined ? e.clientX : (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : startClientX);
                        const clientY = e.clientY !== undefined ? e.clientY : (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : startClientY);
                        const dx = clientX - startClientX;
                        const dy = clientY - startClientY;
                        if (Math.abs(dx) < 3 && Math.abs(dy) < 3) {
                            const clickedId = newSegment.getAttribute('data-segment-id');
                            if (clickedId) window.lastEditedSegmentId = clickedId;
                        }
                    }
                    isDragging = false;
                    document.removeEventListener('mousemove', moveHandler);
                    document.removeEventListener('mouseup', upHandler);
                    document.removeEventListener('touchmove', moveHandler);
                    document.removeEventListener('touchend', upHandler);
                    document.removeEventListener('touchcancel', upHandler);
                };

                document.addEventListener('mousemove', moveHandler);
                document.addEventListener('mouseup', upHandler);
                document.addEventListener('touchmove', moveHandler, { passive: false });
                document.addEventListener('touchend', upHandler);
                document.addEventListener('touchcancel', upHandler);
            };

            newSegment.addEventListener('mousedown', handleDragStart);
            newSegment.addEventListener('touchstart', handleDragStart, { passive: false });

            // ----- 调整大小启动（鼠标 + 触摸）-----
            const controlPoints = newSegment.querySelectorAll('.control-point');
            controlPoints.forEach((point) => {
                const handleResizeStart = (e) => {
                    e.preventDefault();
                    e.stopPropagation();

                    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
                    const clientY = e.touches ? e.touches[0].clientY : e.clientY;

                    let isResizing = true;
                    const startX = clientX;
                    const startY = clientY;
                    const startRect = getURectFromEl(newSegment);
                    const otherSegs = getAllOtherSegments();

                    const moveHandler = (moveEvent) => {
                        if (!isResizing) return;
                        moveEvent.preventDefault();
                        const moveClientX = moveEvent.touches ? moveEvent.touches[0].clientX : moveEvent.clientX;
                        const moveClientY = moveEvent.touches ? moveEvent.touches[0].clientY : moveEvent.clientY;

                        const canvasSize = getCanvasSizePx();
                        const deltaX = (moveClientX - startX) / canvasSize.w;
                        const deltaY = (moveClientY - startY) / canvasSize.h;
                        const minW = 0.05;
                        const minH = 0.05;

                        let newWidth = startRect.width;
                        let newHeight = startRect.height;
                        let newLeft = startRect.x;
                        let newTop = startRect.y;

                        if (point.classList.contains('top-left')) {
                            newWidth = Math.max(minW, startRect.width - deltaX);
                            newHeight = Math.max(minH, startRect.height - deltaY);
                            newLeft = startRect.x + deltaX;
                            newTop = startRect.y + deltaY;
                        } else if (point.classList.contains('top-right')) {
                            newWidth = Math.max(minW, startRect.width + deltaX);
                            newHeight = Math.max(minH, startRect.height - deltaY);
                            newTop = startRect.y + deltaY;
                        } else if (point.classList.contains('bottom-left')) {
                            newWidth = Math.max(minW, startRect.width - deltaX);
                            newHeight = Math.max(minH, startRect.height + deltaY);
                            newLeft = startRect.x + deltaX;
                        } else if (point.classList.contains('bottom-right')) {
                            newWidth = Math.max(minW, startRect.width + deltaX);
                            newHeight = Math.max(minH, startRect.height + deltaY);
                        } else if (point.classList.contains('mid-top')) {
                            newHeight = Math.max(minH, startRect.height - deltaY);
                            newTop = startRect.y + deltaY;
                        } else if (point.classList.contains('mid-bottom')) {
                            newHeight = Math.max(minH, startRect.height + deltaY);
                        } else if (point.classList.contains('mid-left')) {
                            newWidth = Math.max(minW, startRect.width - deltaX);
                            newLeft = startRect.x + deltaX;
                        } else if (point.classList.contains('mid-right')) {
                            newWidth = Math.max(minW, startRect.width + deltaX);
                        }

                        if (newLeft < 0) { newWidth += newLeft; newLeft = 0; }
                        if (newTop < 0) { newHeight += newTop; newTop = 0; }
                        if (newLeft + newWidth > 1) newWidth = 1 - newLeft;
                        if (newTop + newHeight > 1) newHeight = 1 - newTop;
                        newWidth = Math.max(minW, newWidth);
                        newHeight = Math.max(minH, newHeight);

                        const cand = { x: newLeft, y: newTop, width: newWidth, height: newHeight };
                        setElFromURect(newSegment, cand);
                        markCustomDirty();
                    };

                    const upHandler = async (e) => {
                        if (isResizing) {
                            const finalRect = getURectFromEl(newSegment);
                            const hasConflict = otherSegs.some(seg => rectsOverlap(finalRect, getURectFromEl(seg)));
                            if (hasConflict) {
                                setElFromURect(newSegment, startRect);
                                dollar.showWarning('Cannot place: overlaps with other segment');
                            } else {
                                markCustomDirty();
                                const editedId = newSegment.getAttribute('data-segment-id');
                                if (editedId) window.lastEditedSegmentId = editedId;
                            }
                            // ★ 如果尺寸未变，视为点击选择
                            if (Math.abs(finalRect.width - startRect.width) < 0.001 && Math.abs(finalRect.height - startRect.height) < 0.001) {
                                const clickedId = newSegment.getAttribute('data-segment-id');
                                if (clickedId) window.lastEditedSegmentId = clickedId;
                            }
                        }
                        isResizing = false;
                        document.removeEventListener('mousemove', moveHandler);
                        document.removeEventListener('mouseup', upHandler);
                        document.removeEventListener('touchmove', moveHandler);
                        document.removeEventListener('touchend', upHandler);
                        document.removeEventListener('touchcancel', upHandler);
                    };

                    document.addEventListener('mousemove', moveHandler);
                    document.addEventListener('mouseup', upHandler);
                    document.addEventListener('touchmove', moveHandler, { passive: false });
                    document.addEventListener('touchend', upHandler);
                    document.addEventListener('touchcancel', upHandler);
                };

                point.addEventListener('mousedown', handleResizeStart);
                point.addEventListener('touchstart', handleResizeStart, { passive: false });
            });
        }

        function buildSegmentElement({ segmentId, instanceId, instanceName, zoom = 70, uRect, selected = false }) {
            const el = document.createElement('div');
            el.className = 'layout-segment';
            el.classList.add(instanceId % 2 === 0 ? 'blue' : 'gray');
            el.setAttribute('data-instance-id', String(instanceId));
            el.setAttribute('data-segment-id', String(segmentId));
            setElFromURect(el, uRect);
            if (selected) el.classList.add('selected');
            el.innerHTML = `<div>${instanceName}</div>`;

            const controls = document.createElement('div');
            controls.className = 'segment-controls';
            controls.innerHTML = SEGMENT_CONTROLS_HTML;
            el.appendChild(controls);

            attachSegmentHandlers(el);
            registerSegment(el);
            return el;
        }

        function updateSegmentElement(el, segment, selected, force = false) {
            const instanceId = Number(segment.instance);
            const nextId = String(segment.id);
            if (el.getAttribute('data-segment-id') !== nextId) {
                const oldKey = toKey(el.getAttribute('data-segment-id'));
                if (segmentById.get(oldKey) === el) segmentById.delete(oldKey);
                el.setAttribute('data-segment-id', nextId);
                segmentById.set(toKey(nextId), el);
            }
            if (el.getAttribute('data-instance-id') !== String(instanceId)) {
                el.setAttribute('data-instance-id', String(instanceId));
            }
            el.classList.remove('blue', 'gray');
            el.classList.add(instanceId % 2 === 0 ? 'blue' : 'gray');
            if (selected) el.classList.add('selected');
            else el.classList.remove('selected');
        
            const nextRect = normalizeSegmentRect(segment);
            const currentRect = getURectFromEl(el);
            if (force || !isSameURect(nextRect, currentRect)) {
                setElFromURect(el, nextRect);
            }
        
            const label = el.querySelector(':scope > div');
            const nextLabel = getInstanceName(segment.instance);
            if (label) {
                if (label.textContent !== nextLabel) label.textContent = nextLabel;
            } else {
                el.innerHTML = `<div>${nextLabel}</div>`;
                const controls = document.createElement('div');
                controls.className = 'segment-controls';
                controls.innerHTML = SEGMENT_CONTROLS_HTML;
                el.appendChild(controls);
            }
        }

        function renderLayout(layout, force = false) {
            if (!layout || !Number.isFinite(Number(layout.id))) return;
            console.log(`[seg-debug] canvasRender | Layout #${layout.id} has ${(layout.segments||[]).length} segment(s)`);
            
        
            const layoutId = layout.id;
            const segments = layout.segments || [];
            const newHash = computeSegmentsHash(segments);
        
            if (!force && lastRenderedLayoutId === layoutId && lastRenderedSegmentsHash === newHash) {
                return;
            }
        
            lastRenderedLayoutId = layoutId;
            lastRenderedSegmentsHash = newHash;
        
            resetDragUI();
            const canvas = dollar.get('.layout-canvas-inner');
            const currentSegmentIds = Array.from(canvas.children)
                .filter(el => el.classList.contains('layout-segment'))
                .map(el => el.getAttribute('data-segment-id'));
            console.log(
                '[render] Before update - canvas segment IDs:',
                currentSegmentIds,
                'Incoming layout segments:',
                (layout.segments || []).map(s => s.id)
            );
            const existingEls = new Map();
            Array.from(canvas.children).forEach(el => {
                if (el.classList.contains('layout-segment')) {
                    const id = el.getAttribute('data-segment-id');
                    if (id) existingEls.set(id, el);
                }
            });
        
            segments.forEach(segment => {
                const id = String(segment.id);
                const existing = existingEls.get(id);
                if (existing) {
                    // 原先为 segment.id === 2，改为 false（不选中任何段）
                    updateSegmentElement(existing, segment, false, force);
                    existingEls.delete(id);
                } else {
                    const segmentEl = buildSegmentElement({
                        segmentId: segment.id,
                        instanceId: segment.instance,
                        instanceName: getInstanceName(segment.instance),
                        zoom: typeof segment.zoom === 'number' ? segment.zoom : 70,
                        uRect: normalizeSegmentRect(segment),
                        selected: false,  // 不再默认选中
                    });
                    canvas.appendChild(segmentEl);
                }
            });
        
            existingEls.forEach(el => {
                unregisterSegment(el);
                el.remove();
            });
        
            syncSegmentsFromDom();
        
            renderLayoutsTemplatesList();
            setCustomBaseline(layout);
        }

        return {
            renderLayout: (layout) => renderLayout(layout, false),
            forceRenderLayout: (layout) => renderLayout(layout, true),
            buildSegmentElement,
            updateSegmentElement,
            getSegmentElements,
            invalidateSegmentCache,
        };
    }

    const DROP_OFFSETS = [
        [0, 0], [0.02, 0], [-0.02, 0], [0, 0.02], [0, -0.02],
        [0.02, 0.02], [0.02, -0.02], [-0.02, 0.02], [-0.02, -0.02],
        [0.05, 0], [-0.05, 0], [0, 0.05], [0, -0.05],
    ];

    function createDragDropController(deps = {}) {
        const {
            dollar,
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
            getApi,
            getCurrentLayoutId,
            isDeferPutUntilSave,
            resetDragUI,
            handleApiError,
            showWarning,
            debugLog,
        } = deps;

        if (!dollar || typeof dollar.get !== 'function' || typeof dollar.id !== 'function') throw new Error('createDragDropController requires dollar util');
        if (!dragState || typeof dragState !== 'object') throw new Error('createDragDropController requires dragState');
        if (!appState || typeof appState !== 'object') throw new Error('createDragDropController requires appState');
        if (typeof px2nX !== 'function' || typeof px2nY !== 'function') throw new Error('createDragDropController requires px2n helpers');
        if (typeof n2pxX !== 'function' || typeof n2pxY !== 'function' || typeof n2pxW !== 'function' || typeof n2pxH !== 'function') throw new Error('createDragDropController requires n2px helpers');
        if (typeof clamp !== 'function') throw new Error('createDragDropController requires clamp');
        if (typeof rectsOverlap !== 'function') throw new Error('createDragDropController requires rectsOverlap');
        if (typeof getAllSegments !== 'function' || typeof getURectFromEl !== 'function') throw new Error('createDragDropController requires segment getters');
        if (typeof updateDropPlaceholder !== 'function') throw new Error('createDragDropController requires updateDropPlaceholder');
        if (typeof markCustomDirty !== 'function') throw new Error('createDragDropController requires markCustomDirty');
        if (typeof createNewSegment !== 'function') throw new Error('createDragDropController requires createNewSegment');
        if (typeof getApi !== 'function') throw new Error('createDragDropController requires getApi');
        if (typeof getCurrentLayoutId !== 'function') throw new Error('createDragDropController requires getCurrentLayoutId');
        if (typeof isDeferPutUntilSave !== 'function') throw new Error('createDragDropController requires isDeferPutUntilSave');
        if (typeof resetDragUI !== 'function') throw new Error('createDragDropController requires resetDragUI');
        if (typeof handleApiError !== 'function') throw new Error('createDragDropController requires handleApiError');
        if (typeof showWarning !== 'function') throw new Error('createDragDropController requires showWarning');
        if (typeof debugLog !== 'function') throw new Error('createDragDropController requires debugLog');

        function createDragPreview(sourceElement) {
            const preview = dollar.id('dragPreview');
            const sourceText = (sourceElement && (sourceElement.getAttribute('data-source') || sourceElement.textContent)) || (dragState.dragPayload && dragState.dragPayload.name) || '';
            const w = (sourceElement && sourceElement.getAttribute('data-w')) || (dragState.dragPayload && String(dragState.dragPayload.w || '')) || '';
            const h = (sourceElement && sourceElement.getAttribute('data-h')) || (dragState.dragPayload && String(dragState.dragPayload.h || '')) || '';
            const wNum = parseFloat(w);
            const hNum = parseFloat(h);

            preview.style.display = 'block';
            const sizeText = (Number.isFinite(wNum) && Number.isFinite(hNum) && wNum > 0 && hNum > 0) ? `${wNum}x${hNum}` : 'Size unknown';
            preview.innerHTML = `${sourceText}<br><span style="opacity:.9;font-weight:800">${sizeText}</span>`;

            const maxW = 180;
            const maxH = 110;
            let pvW = 120;
            let pvH = 72;
            if (Number.isFinite(wNum) && Number.isFinite(hNum) && wNum > 0 && hNum > 0) {
                const aspect = wNum / hNum;
                pvW = Math.min(maxW, Math.max(90, maxH * aspect));
                pvH = pvW / aspect;
                if (pvH > maxH) {
                    pvH = maxH;
                    pvW = pvH * aspect;
                }
            }
            preview.style.width = `${Math.round(pvW)}px`;
            preview.style.height = `${Math.round(pvH)}px`;
            preview.style.backgroundColor = '#0066cc';
            preview.style.color = 'white';
            preview.style.borderRadius = '3px';
            preview.style.textAlign = 'center';
            preview.style.display = 'flex';
            preview.style.flexDirection = 'column';
            preview.style.alignItems = 'center';
            preview.style.justifyContent = 'center';
            preview.style.fontSize = '12px';
            preview.style.fontWeight = 'bold';
            preview.style.position = 'fixed';
            preview.style.left = `${dragState.startX}px`;
            preview.style.top = `${dragState.startY}px`;
            preview.style.pointerEvents = 'none';
            preview.style.zIndex = '1000';
            preview.style.boxSizing = 'border-box';
            dragState.dragPreview = preview;
        }

        function getDropSizeCandidates() {
            return [{ w: 0.15, h: 0.15 }];
        }

        function findFirstFitCentered(dropNx, dropNy, w, h, occupiedRects) {
            const getRectAt = (cx, cy) => ({
                x: clamp(cx - w / 2, 0, 1 - w),
                y: clamp(cy - h / 2, 0, 1 - h),
                width: w,
                height: h,
            });
            const fits = (r) => r && !occupiedRects.some((o) => rectsOverlap(r, o));
            const primary = getRectAt(dropNx, dropNy);
            if (fits(primary)) return primary;
            for (const [dx, dy] of DROP_OFFSETS) {
                const cand = getRectAt(dropNx + dx, dropNy + dy);
                if (fits(cand)) return cand;
            }
            return null;
        }

        function computeDropPlacement(clientX, clientY) {
            const canvasOuter = dragState.canvasOuter || (dragState.canvasOuter = dollar.get('.layout-canvas'));
            const canvasInner = dragState.canvasInner || (dragState.canvasInner = dollar.get('.layout-canvas-inner'));
            if (!canvasOuter || !canvasInner) return { inside: false, aligned: null, innerRect: null };
            const outerRect = dragState.canvasOuterRect || canvasOuter.getBoundingClientRect();
            const inside = clientX >= outerRect.left && clientX <= outerRect.right && clientY >= outerRect.top && clientY <= outerRect.bottom;
            if (!inside) return { inside: false, aligned: null, innerRect: null };

            const innerRect = dragState.canvasInnerRect || canvasInner.getBoundingClientRect();
            const bx = dragState.canvasBorderX || (canvasInner.clientLeft || 0);
            const by = dragState.canvasBorderY || (canvasInner.clientTop || 0);
            const dropNx = px2nX(clientX - innerRect.left - bx);
            const dropNy = px2nY(clientY - innerRect.top - by);
            const occupiedRects = getAllSegments().map((seg) => getURectFromEl(seg));
            const { w, h } = getDropSizeCandidates()[0];
            const aligned = findFirstFitCentered(dropNx, dropNy, w, h, occupiedRects);
            return { inside: true, aligned, innerRect };
        }

        function handleMouseMove(e) {
            if (dragState.isDragging && e.cancelable) {
                e.preventDefault();
            }
        
            if (!dragState.isDragging) return;
            dragState.lastMoveEvent = e;
            if (dragState.rafId) return;

            dragState.rafId = requestAnimationFrame(() => {
                dragState.rafId = 0;
                if (!dragState.isDragging || !dragState.lastMoveEvent) return;
                const { clientX: x, clientY: y } = dragState.lastMoveEvent;

                if (dragState.dragPreview) {
                    if (dragState.lastPreviewLeft !== x) {
                        dragState.dragPreview.style.left = `${x}px`;
                        dragState.lastPreviewLeft = x;
                    }
                    if (dragState.lastPreviewTop !== y) {
                        dragState.dragPreview.style.top = `${y}px`;
                        dragState.lastPreviewTop = y;
                    }
                }

                const canvasOuter = dragState.canvasOuter || (dragState.canvasOuter = dollar.get('.layout-canvas'));
                const canvasRect = dragState.canvasOuterRect;
                if (!canvasOuter || !canvasRect) return;
                const inside = x >= canvasRect.left && x <= canvasRect.right && y >= canvasRect.top && y <= canvasRect.bottom;

                if (inside) {
                    if (!dragState.isOverCanvas) {
                        canvasOuter.classList.add('drop-target');
                        dragState.isOverCanvas = true;
                    }
                    if (dragState.dragSource || dragState.dragPayload) {
                        const { inside: ok, aligned, innerRect } = computeDropPlacement(x, y);
                        if (ok && aligned && innerRect) {
                            const bx = dragState.canvasBorderX || 0;
                            const by = dragState.canvasBorderY || 0;
                            updateDropPlaceholder({
                                mode: 'ok',
                                left: innerRect.left + bx + n2pxX(aligned.x),
                                top: innerRect.top + by + n2pxY(aligned.y),
                                width: n2pxW(aligned.width),
                                height: n2pxH(aligned.height),
                            });
                        } else {
                            updateDropPlaceholder({ mode: 'bad', left: x - 30, top: y - 30, width: 60, height: 60 });
                        }
                    }

                    const movedEnough = dragState.lastHitTestX === null || Math.abs(x - dragState.lastHitTestX) >= 2 || Math.abs(y - dragState.lastHitTestY) >= 2;
                    if (movedEnough) {
                        dragState.lastHitTestX = x;
                        dragState.lastHitTestY = y;
                        const el = document.elementFromPoint(x, y);
                        const seg = el && el.closest ? el.closest('.layout-segment') : null;
                        if (seg !== dragState.lastHoverSeg) {
                            if (dragState.lastHoverSeg) dragState.lastHoverSeg.classList.remove('drop-hover');
                            dragState.lastHoverSeg = seg;
                            if (seg) seg.classList.add('drop-hover');
                        }
                    }
                } else {
                    if (dragState.isOverCanvas) {
                        canvasOuter.classList.remove('drop-target');
                        dragState.isOverCanvas = false;
                    }
                    if (dragState.lastHoverSeg) {
                        dragState.lastHoverSeg.classList.remove('drop-hover');
                        dragState.lastHoverSeg = null;
                    }
                    updateDropPlaceholder(null);
                }
            });
        }

        async function handleMouseUp(e) {
            if (!dragState.isDragging) return;
            dragState.isDragging = false;
            if (dragState.dragPreview) dragState.dragPreview.style.display = 'none';
            if (dragState.dragSource) dragState.dragSource.classList.remove('dragging');

            const canvasOuter = dragState.canvasOuter || dollar.get('.layout-canvas');
            if (canvasOuter) canvasOuter.classList.remove('drop-target');
            dragState.isOverCanvas = false;
            if (dragState.lastHoverSeg) {
                dragState.lastHoverSeg.classList.remove('drop-hover');
                dragState.lastHoverSeg = null;
            }

            const canvasInner = dragState.canvasInner || dollar.get('.layout-canvas-inner');
            if (!canvasOuter || !canvasInner) {
                resetDragUI();
                return;
            }
            const outerRect = canvasOuter.getBoundingClientRect();
            const innerRect = canvasInner.getBoundingClientRect();

            if (e.clientX >= outerRect.left && e.clientX <= outerRect.right && e.clientY >= outerRect.top && e.clientY <= outerRect.bottom) {
                const sourceText = (dragState.dragSource && dragState.dragSource.getAttribute('data-source')) || (dragState.dragPayload && dragState.dragPayload.name) || '';
                let instanceId = dragState.dragSource ? parseInt(dragState.dragSource.getAttribute('data-instance-id')) : Number(dragState.dragPayload && dragState.dragPayload.instanceId);
                if ((!Number.isFinite(instanceId) || instanceId < 0) && appState.inputs && appState.inputs.length > 0) {
                    instanceId = appState.inputs[0].instanceId;
                    debugLog('Using fallback instanceId from inputs:', instanceId);
                }

                const el = document.elementFromPoint(e.clientX, e.clientY);
                const targetSegment = el && el.closest ? el.closest('.layout-segment') : null;
                if (targetSegment) {
                    targetSegment.setAttribute('data-instance-id', instanceId);
                    targetSegment.classList.remove('blue', 'gray');
                    targetSegment.classList.add(instanceId % 2 === 0 ? 'blue' : 'gray');
                    const labelDiv = targetSegment.querySelector(':scope > div');
                    if (labelDiv) labelDiv.innerHTML = `${sourceText}<br>70%`;
                    const segmentId = parseInt(targetSegment.getAttribute('data-segment-id'), 10);
                    if (Number.isFinite(segmentId)) {
                        if (isDeferPutUntilSave() || segmentId < 0) {
                            markCustomDirty();
                        } else {
                            try {
                                await getApi().updateSegment(getCurrentLayoutId(), segmentId, { instance: instanceId });
                            } catch (err) {
                                handleApiError('drop.updateSegmentInstance', err, { userMessage: 'Update failed: device rejected or network error', warningDuration: 2500 });
                            }
                        }
                    }
                    return;
                }

                const { aligned } = computeDropPlacement(e.clientX, e.clientY);
                if (!aligned) {
                    showWarning('Cannot place: no empty slot nearby');
                    return;
                }
                const bx = canvasInner.clientLeft || 0;
                const by = canvasInner.clientTop || 0;
                const px = e.clientX - innerRect.left - bx;
                const py = e.clientY - innerRect.top - by;
                createNewSegment(px, py, sourceText, instanceId, { ux: aligned.x, uy: aligned.y, w: aligned.width, h: aligned.height });
            }
            resetDragUI();
        }

        function handleDrop(e) {
            e.preventDefault();
        }

        return {
            createDragPreview,
            computeDropPlacement,
            handleMouseMove,
            handleMouseUp,
            handleDrop,
        };
    }

    function createSegmentEditorController(deps = {}) {
        const {
            dollar,
            ui,
            getApi,
            getCurrentLayoutId,
            isDeferPutUntilSave,
            constants,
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
            deviceSize,
        } = deps;

        if (!dollar || typeof dollar.get !== 'function' || typeof dollar.all !== 'function') throw new Error('createSegmentEditorController requires dollar util');
        if (!ui || typeof ui.alert !== 'function') throw new Error('createSegmentEditorController requires ui api');
        if (typeof getApi !== 'function') throw new Error('createSegmentEditorController requires getApi');
        if (typeof getCurrentLayoutId !== 'function') throw new Error('createSegmentEditorController requires getCurrentLayoutId');
        if (typeof isDeferPutUntilSave !== 'function') throw new Error('createSegmentEditorController requires isDeferPutUntilSave');
        if (!constants) throw new Error('createSegmentEditorController requires constants');
        if (typeof clamp !== 'function' || typeof px2nX !== 'function' || typeof px2nY !== 'function') throw new Error('createSegmentEditorController requires coordinate helpers');
        if (typeof getURectFromEl !== 'function' || typeof getCanvasSizePx !== 'function') throw new Error('createSegmentEditorController requires canvas rect helpers');
        if (typeof rectsOverlap !== 'function') throw new Error('createSegmentEditorController requires rectsOverlap');
        if (typeof buildSegmentElement !== 'function') throw new Error('createSegmentEditorController requires buildSegmentElement');
        if (typeof allocTempSegmentId !== 'function') throw new Error('createSegmentEditorController requires allocTempSegmentId');
        if (typeof invalidateSegmentsCache !== 'function') throw new Error('createSegmentEditorController requires invalidateSegmentsCache');
        if (typeof markCustomDirty !== 'function') throw new Error('createSegmentEditorController requires markCustomDirty');
        if (typeof getInstanceName !== 'function') throw new Error('createSegmentEditorController requires getInstanceName');
        if (typeof addSegmentSafe !== 'function' || typeof renderLayout !== 'function') throw new Error('createSegmentEditorController requires segment add/render');
        if (typeof uRectToDevRectSafe !== 'function') throw new Error('createSegmentEditorController requires uRectToDevRectSafe');
        if (!deviceSize || !Number.isFinite(deviceSize.w) || !Number.isFinite(deviceSize.h)) throw new Error('createSegmentEditorController requires deviceSize');

        const getSelectedSegment = () => dollar.get('.layout-canvas-inner .layout-segment.selected');
        const getZoomFromSegment = (segEl) => {
            const label = segEl.querySelector(':scope > div');
            if (!label) return 70;
            const m = label.textContent.match(/(\d+)\s*%/);
            return m ? parseInt(m[1], 10) : 70;
        };

        async function createNewSegment(x, y, sourceText, instanceId, preset) {
            const ux = preset && Number.isFinite(preset.ux) ? preset.ux : clamp(px2nX(x), 0, 1 - constants.DEFAULT_W);
            const uy = preset && Number.isFinite(preset.uy) ? preset.uy : clamp(px2nY(y), 0, 1 - constants.DEFAULT_H);
            const w = preset && Number.isFinite(preset.w) ? preset.w : constants.DEFAULT_W;
            const h = preset && Number.isFinite(preset.h) ? preset.h : constants.DEFAULT_H;
            const api = getApi();
            const currentLayoutId = getCurrentLayoutId();

            if (isDeferPutUntilSave()) {
                const canvas = dollar.get('.layout-canvas-inner');
                const segId = allocTempSegmentId();
                const uRect = { x: ux, y: uy, width: w, height: h };
                const el = buildSegmentElement({
                    segmentId: segId,
                    instanceId,
                    instanceName: sourceText || getInstanceName(instanceId),
                    zoom: 70,
                    uRect,
                });
                canvas.appendChild(el);
                dollar.removeSelected('.layout-segment');
                el.classList.add('selected');
                invalidateSegmentsCache();
                markCustomDirty();
                return;
            }

            const before = await api.getLayout(currentLayoutId);
            const beforeMap = new Map((before.segments || []).map((s) => [Number(s.id), s]));
            const restore = async (afterLayout) => {
                const afterSegs = (afterLayout && afterLayout.segments) ? afterLayout.segments : [];
                const beforeIds = new Set(beforeMap.keys());
                const added = afterSegs.filter((s) => !beforeIds.has(Number(s.id)));
                for (const s of added) {
                    try { await api.deleteSegment(currentLayoutId, Number(s.id)); } catch (_) {}
                }
                for (const [id, b] of beforeMap.entries()) {
                    const cur = afterSegs.find((s) => Number(s.id) === id);
                    if (!cur) continue;
                    if (Number(cur.x) !== Number(b.x) || Number(cur.y) !== Number(b.y) || Number(cur.width) !== Number(b.width) || Number(cur.height) !== Number(b.height)) {
                        try { await api.updateSegment(currentLayoutId, id, { x: b.x, y: b.y, width: b.width, height: b.height }); } catch (_) {}
                    }
                    if (Number(cur.instance) !== Number(b.instance)) {
                        try { await api.updateSegment(currentLayoutId, id, { instance: b.instance }); } catch (_) {}
                    }
                }
            };

            const baseDev = uRectToDevRectSafe({ x: ux, y: uy, width: w, height: h }, true);
            const variants = [];
            const pushUnique = (r) => {
                if (!r) return;
                const key = `${r.x},${r.y},${r.width},${r.height}`;
                if (variants.some((v) => `${v.x},${v.y},${v.width},${v.height}` === key)) return;
                variants.push(r);
            };
            pushUnique(baseDev);
            for (let i = 1; i <= 3; i++) {
                const ratio = (baseDev.width - i * 4) / baseDev.width;
                if (ratio < 0.5) break;
                const ww = Math.max(2, Math.floor((baseDev.width * ratio) / 2) * 2);
                const hh = Math.max(2, Math.floor((baseDev.height * ratio) / 2) * 2);
                pushUnique({
                    x: baseDev.x,
                    y: baseDev.y,
                    width: Math.min(ww, deviceSize.w - baseDev.x),
                    height: Math.min(hh, deviceSize.h - baseDev.y),
                });
            }

            let lastAfter = null;
            for (const cand of variants) {
                const res = await addSegmentSafe(cand, instanceId);
                if (!res) continue;
                const after = await api.getLayout(currentLayoutId);
                lastAfter = after;
                const added = (after.segments || []).filter((s) => !beforeMap.has(Number(s.id)));
                if (!added.length) {
                    await restore(after);
                    continue;
                }
                const newSeg = added.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a), added[0]);
                const sx = Number(newSeg.x ?? 0);
                const sy = Number(newSeg.y ?? 0);
                const sw = Number(newSeg.width ?? 0);
                const sh = Number(newSeg.height ?? 0);
                const out = (sx < 0) || (sy < 0) || (sx + sw > deviceSize.w) || (sy + sh > deviceSize.h);
                if (out) {
                    await restore(after);
                    continue;
                }
                renderLayout(after);
                const el = document.querySelector(`.layout-canvas-inner .layout-segment[data-segment-id="${newSeg.id}"]`);
                if (el) {
                    document.querySelectorAll('.layout-segment').forEach((s) => s.classList.remove('selected'));
                    el.classList.add('selected');
                }
                return;
            }

            if (lastAfter) {
                showWarning('Create failed: size not satisfied (device did not add segment)');
                const fixed = await api.getLayout(currentLayoutId);
                renderLayout(fixed);
            } else {
                showWarning('Create failed: device rejected or network error');
            }
        }

        async function deleteSelectedSegment() {
            const seg = getSelectedSegment();
            if (!seg) {
                await ui.alert('Please select a segment to delete first', { title: 'Notice' });
                return;
            }
            const segmentId = parseInt(seg.getAttribute('data-segment-id'), 10);
            if (Number.isFinite(segmentId)) {
                try {
                    if (!isDeferPutUntilSave() && segmentId >= 0) {
                        await getApi().deleteSegment(getCurrentLayoutId(), segmentId);
                    } else {
                        markCustomDirty();
                    }
                } catch (e) {
                    handleApiError('segment.deleteSelected', e, {
                        userMessage: 'Delete failed: device rejected or network error',
                        warningDuration: 2500,
                    });
                    return;
                }
            }
            seg.remove();
            invalidateSegmentsCache();
            window.lastEditedSegmentId = null;   // 清除，防止恢复
        }

        async function duplicateSelectedSegment() {
            const seg = getSelectedSegment();
            if (!seg) {
                await ui.alert('Please select a segment to duplicate first', { title: 'Notice' });
                return;
            }
            const canvas = document.querySelector('.layout-canvas-inner');
            const instanceId = parseInt(seg.getAttribute('data-instance-id'), 10);
            const sourceText = getInstanceName(instanceId);
            const zoom = getZoomFromSegment(seg);

            const r = getURectFromEl(seg);
            const { w: cw, h: ch } = getCanvasSizePx();
            const segWidthPx = r.width * cw;
            const segHeightPx = r.height * ch;

            const offsetFactors = [
                [ 1.2,  0.0], [ 1.2,  0.3], [ 1.2, -0.3],
                [ 1.5,  0.0], [ 1.5,  0.5], [ 1.5, -0.5],
                [ 2.0,  0.0], [ 2.0,  0.8], [ 2.0, -0.8],
                [ 2.5,  0.0], [ 2.5,  1.0], [ 2.5, -1.0],
            ];

            let placed = false;
            let finalCand = null;

            for (const [fx, fy] of offsetFactors) {
                const dxPx = segWidthPx * fx;
                const dyPx = segHeightPx * fy;
                const cand = {
                    x: r.x + dxPx / cw,
                    y: r.y + dyPx / ch,
                    width: r.width,
                    height: r.height,
                };
                if (cand.x < 0 || cand.y < 0 || cand.x + cand.width > 1 || cand.y + cand.height > 1) {
                    continue;
                }
                const allSegments = Array.from(dollar.all('.layout-canvas-inner .layout-segment'));
                const hasConflict = allSegments.some((s) => s !== seg && rectsOverlap(cand, getURectFromEl(s)));
                if (!hasConflict) {
                    placed = true;
                    finalCand = cand;
                    break;
                }
            }

            if (!placed) {
                dollar.showWarning('Cannot place: no empty slot found on the right side');
                return;
            }

            if (isDeferPutUntilSave()) {
                const segId = allocTempSegmentId();
                const el = buildSegmentElement({
                    segmentId: segId,
                    instanceId,
                    instanceName: sourceText,
                    zoom,
                    uRect: finalCand,
                });
                canvas.appendChild(el);
                dollar.removeSelected('.layout-segment');
                el.classList.add('selected');
                invalidateSegmentsCache();
                markCustomDirty();
                return;
            }

            await addSegmentSafe(finalCand, instanceId, async (res) => {
                const layout = await getApi().getLayout(getCurrentLayoutId());
                renderLayout(layout);
                if (res && typeof res.id === 'number') {
                    const el = document.querySelector(`.layout-canvas-inner .layout-segment[data-segment-id="${res.id}"]`);
                    if (el) {
                        document.querySelectorAll('.layout-segment').forEach((s) => s.classList.remove('selected'));
                        el.classList.add('selected');
                        const label = el.querySelector(':scope > div');
                        if (label) label.innerHTML = `${sourceText}<br>${zoom}%`;
                    }
                }
            });
        }

        return { createNewSegment, deleteSelectedSegment, duplicateSelectedSegment, getSelectedSegment };
    }

    window.LayoutCanvas = {
        createLayoutCanvasRenderer,
        createDragDropController,
        createSegmentEditorController,
    };
})();