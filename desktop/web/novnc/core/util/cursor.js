/*
 * noVNC: HTML5 VNC client
 * Copyright (C) 2019 The noVNC authors
 * Licensed under MPL 2.0 or any later version (see LICENSE.txt)
 */

import { supportsCursorURIs } from './browser.js';

// VMForge: на ПК с сенсорным экраном тоже нужен системный курсор, рисованный отстаёт от мыши
const useFallback = !supportsCursorURIs;

// Chromium заменяет свой курсор обычной стрелкой, если картинка хоть немного выходит за край окна:
// там её рисует сама страница (см. _updateEdge)

export default class Cursor {
    constructor() {
        this._target = null;

        this._canvas = document.createElement('canvas');

        if (useFallback) {
            this._canvas.style.position = 'fixed';
            this._canvas.style.zIndex = '65535';
            this._canvas.style.pointerEvents = 'none';
            // Safari on iOS can select the cursor image
            // https://bugs.webkit.org/show_bug.cgi?id=249223
            this._canvas.style.userSelect = 'none';
            this._canvas.style.WebkitUserSelect = 'none';
            // Can't use "display" because of Firefox bug #1445997
            this._canvas.style.visibility = 'hidden';
        }

        this._position = { x: 0, y: 0 };
        this._hotSpot = { x: 0, y: 0 };

        this._eventHandlers = {
            'mouseover': this._handleMouseOver.bind(this),
            'mouseleave': this._handleMouseLeave.bind(this),
            'mousemove': this._handleMouseMove.bind(this),
            'mouseup': this._handleMouseUp.bind(this),
        };

        // VMForge: у края окна курсор дорисовывается этой картинкой
        this._image = null;
        this._edge = null;
        this._point = null;
        this._edgeMove = (ev) => { this._point = [ev.clientX, ev.clientY]; this._updateEdge(); };
        this._edgeLeave = () => { if (document.captureElement) { return; } this._point = null; this._updateEdge(); };
    }

    attach(target) {
        if (this._target) {
            this.detach();
        }

        this._target = target;

        if (useFallback) {
            document.body.appendChild(this._canvas);

            const options = { capture: true, passive: true };
            this._target.addEventListener('mouseover', this._eventHandlers.mouseover, options);
            this._target.addEventListener('mouseleave', this._eventHandlers.mouseleave, options);
            this._target.addEventListener('mousemove', this._eventHandlers.mousemove, options);
            this._target.addEventListener('mouseup', this._eventHandlers.mouseup, options);
        } else {
            this._target.addEventListener('mousemove', this._edgeMove, true);
            this._target.addEventListener('mouseleave', this._edgeLeave, true);
        }

        this.clear();
    }

    detach() {
        if (!this._target) {
            return;
        }

        if (useFallback) {
            const options = { capture: true, passive: true };
            this._target.removeEventListener('mouseover', this._eventHandlers.mouseover, options);
            this._target.removeEventListener('mouseleave', this._eventHandlers.mouseleave, options);
            this._target.removeEventListener('mousemove', this._eventHandlers.mousemove, options);
            this._target.removeEventListener('mouseup', this._eventHandlers.mouseup, options);

            if (document.contains(this._canvas)) {
                document.body.removeChild(this._canvas);
            }
        } else {
            this._target.removeEventListener('mousemove', this._edgeMove, true);
            this._target.removeEventListener('mouseleave', this._edgeLeave, true);
            this._image = null;
            this._updateEdge();
        }

        this._target = null;
    }

    change(rgba, hotx, hoty, w, h) {
        if ((w === 0) || (h === 0)) {
            this.clear();
            return;
        }

        if (!useFallback) {
            this._changeNative(rgba, hotx, hoty, w, h);
            return;
        }

        this._position.x = this._position.x + this._hotSpot.x - hotx;
        this._position.y = this._position.y + this._hotSpot.y - hoty;
        this._hotSpot.x = hotx;
        this._hotSpot.y = hoty;

        let ctx = this._canvas.getContext('2d');

        this._canvas.width = w;
        this._canvas.height = h;

        let img = new ImageData(new Uint8ClampedArray(rgba), w, h);
        ctx.clearRect(0, 0, w, h);
        ctx.putImageData(img, 0, 0);

        this._updatePosition();
    }

    // VMForge: из картинки 64x64 берётся только видимая часть, точка в точку на любом масштабе Windows
    _changeNative(rgba, hotx, hoty, w, h) {
        let x0 = w, y0 = h, x1 = -1, y1 = -1;
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                if (rgba[(y * w + x) * 4 + 3]) {
                    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
                    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
                }
            }
        }
        // машина прислала пустую картинку: лучше обычная стрелка, чем никакого курсора
        if (x1 < 0) {
            this.clear();
            return;
        }
        // точка щелчка обязана попасть внутрь картинки
        hotx = Math.min(hotx, w - 1); hoty = Math.min(hoty, h - 1);
        x0 = Math.min(x0, hotx); x1 = Math.max(x1, hotx);
        y0 = Math.min(y0, hoty); y1 = Math.max(y1, hoty);

        const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
        this._canvas.width = cw;
        this._canvas.height = ch;
        this._canvas.getContext('2d').putImageData(
            new ImageData(new Uint8ClampedArray(rgba), w, h), -x0, -y0, x0, y0, cw, ch);

        const ratio = window.devicePixelRatio || 1;
        const url = this._canvas.toDataURL();
        const hx = (hotx - x0) / ratio, hy = (hoty - y0) / ratio;
        this._css = 'image-set(url(' + url + ') ' + ratio + 'x) ' + hx + ' ' + hy + ', default';
        this._image = { url, hx, hy, w: cw / ratio, h: ch / ratio };
        this._target.style.cursor = this._css;
        this._updateEdge();
    }

    _updateEdge() {
        const b = this._image, p = this._point;
        const over = b && p && (p[0] - b.hx < 1 || p[1] - b.hy < 1 ||
                                p[0] - b.hx + b.w > window.innerWidth - 1 ||
                                p[1] - b.hy + b.h > window.innerHeight - 1);
        if (!over) {
            if (this._edge) {
                this._edge.remove();
                this._edge = null;
                if (b) { this._target.style.cursor = this._css; }
            }
            return;
        }
        if (!this._edge) {
            this._edge = document.createElement('img');
            this._edge.style.cssText = 'position:fixed;left:0;top:0;z-index:5;pointer-events:none;user-select:none';
            document.body.appendChild(this._edge);
        }
        if (this._edge.src !== b.url) { this._edge.src = b.url; }
        this._edge.style.width = b.w + 'px';
        this._edge.style.height = b.h + 'px';
        const ratio = window.devicePixelRatio || 1;   // ровно по точкам монитора, иначе край смазан
        const snap = v => Math.round(v * ratio) / ratio;
        this._edge.style.transform = 'translate(' + snap(p[0] - b.hx) + 'px,' + snap(p[1] - b.hy) + 'px)';
        this._target.style.cursor = 'none';
    }

    clear() {
        // VMForge: пока форма неизвестна, виден обычный курсор ПК
        this._target.style.cursor = useFallback ? 'none' : 'default';
        this._image = null;
        this._updateEdge();
        this._canvas.width = 0;
        this._canvas.height = 0;
        this._position.x = this._position.x + this._hotSpot.x;
        this._position.y = this._position.y + this._hotSpot.y;
        this._hotSpot.x = 0;
        this._hotSpot.y = 0;
    }

    // Mouse events might be emulated, this allows
    // moving the cursor in such cases
    move(clientX, clientY) {
        if (!useFallback) {
            return;
        }
        // clientX/clientY are relative the _visual viewport_,
        // but our position is relative the _layout viewport_,
        // so try to compensate when we can
        if (window.visualViewport) {
            this._position.x = clientX + window.visualViewport.offsetLeft;
            this._position.y = clientY + window.visualViewport.offsetTop;
        } else {
            this._position.x = clientX;
            this._position.y = clientY;
        }
        this._updatePosition();
        let target = document.elementFromPoint(clientX, clientY);
        this._updateVisibility(target);
    }

    _handleMouseOver(event) {
        // This event could be because we're entering the target, or
        // moving around amongst its sub elements. Let the move handler
        // sort things out.
        this._handleMouseMove(event);
    }

    _handleMouseLeave(event) {
        // Check if we should show the cursor on the element we are leaving to
        this._updateVisibility(event.relatedTarget);
    }

    _handleMouseMove(event) {
        this._updateVisibility(event.target);

        this._position.x = event.clientX - this._hotSpot.x;
        this._position.y = event.clientY - this._hotSpot.y;

        this._updatePosition();
    }

    _handleMouseUp(event) {
        // We might get this event because of a drag operation that
        // moved outside of the target. Check what's under the cursor
        // now and adjust visibility based on that.
        let target = document.elementFromPoint(event.clientX, event.clientY);
        this._updateVisibility(target);

        // Captures end with a mouseup but we can't know the event order of
        // mouseup vs releaseCapture.
        //
        // In the cases when releaseCapture comes first, the code above is
        // enough.
        //
        // In the cases when the mouseup comes first, we need wait for the
        // browser to flush all events and then check again if the cursor
        // should be visible.
        if (this._captureIsActive()) {
            window.setTimeout(() => {
                // We might have detached at this point
                if (!this._target) {
                    return;
                }
                // Refresh the target from elementFromPoint since queued events
                // might have altered the DOM
                target = document.elementFromPoint(event.clientX,
                                                   event.clientY);
                this._updateVisibility(target);
            }, 0);
        }
    }

    _showCursor() {
        if (this._canvas.style.visibility === 'hidden') {
            this._canvas.style.visibility = '';
        }
    }

    _hideCursor() {
        if (this._canvas.style.visibility !== 'hidden') {
            this._canvas.style.visibility = 'hidden';
        }
    }

    // Should we currently display the cursor?
    // (i.e. are we over the target, or a child of the target without a
    // different cursor set)
    _shouldShowCursor(target) {
        if (!target) {
            return false;
        }
        // Easy case
        if (target === this._target) {
            return true;
        }
        // Other part of the DOM?
        if (!this._target.contains(target)) {
            return false;
        }
        // Has the child its own cursor?
        // FIXME: How can we tell that a sub element has an
        //        explicit "cursor: none;"?
        if (window.getComputedStyle(target).cursor !== 'none') {
            return false;
        }
        return true;
    }

    _updateVisibility(target) {
        // When the cursor target has capture we want to show the cursor.
        // So, if a capture is active - look at the captured element instead.
        if (this._captureIsActive()) {
            target = document.captureElement;
        }
        if (this._shouldShowCursor(target)) {
            this._showCursor();
        } else {
            this._hideCursor();
        }
    }

    _updatePosition() {
        this._canvas.style.left = this._position.x + "px";
        this._canvas.style.top = this._position.y + "px";
    }

    _captureIsActive() {
        return document.captureElement &&
            document.documentElement.contains(document.captureElement);
    }
}
