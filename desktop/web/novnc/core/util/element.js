/*
 * noVNC: HTML5 VNC client
 * Copyright (C) 2020 The noVNC authors
 * Licensed under MPL 2.0 (see LICENSE.txt)
 *
 * See README.md for usage and integration instructions.
 */

/*
 * HTML element utility functions
 */

export function clientToElement(x, y, elem) {
    const bounds = elem.getBoundingClientRect();
    let pos = { x: 0, y: 0 };
    // VMForge: крайняя точка окна — крайняя точка экрана машины и при масштабе 125–150 %
    // Clip to target bounds
    if (x < bounds.left) {
        pos.x = 0;
    } else if (x >= bounds.right - 1) {
        pos.x = Math.max(0, bounds.width - 0.01);
    } else {
        pos.x = x - bounds.left;
    }
    if (y < bounds.top) {
        pos.y = 0;
    } else if (y >= bounds.bottom - 1) {
        pos.y = Math.max(0, bounds.height - 0.01);
    } else {
        pos.y = y - bounds.top;
    }
    return pos;
}
