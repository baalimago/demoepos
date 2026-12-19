// The map scroll and the index book are fixed on the screen while the page scrolls under them,
// so a talk bubble that pops out over the picture's edge, or a bubble on a phone, would sooner
// or later pass beneath them. They must never overlap (Lorentz 2026-12-19): on every scroll,
// step and resize the two buttons slide together, up or down their column, to the nearest spot
// where no lettering or index marker is; the left margin is tried when the right has none.

const LETTERING = '#chapter:not([hidden]) .say, #chapter:not([hidden]) .lettering.in, #chapter:not([hidden]) .ix-pin';
const GAP = 8;

// Pure: the smallest shift { dx, dy } for a group of boxes so none of them meets an obstacle.
// boxes/obstacles: [{ x, y, w, h }]; bounds: { top, bottom } of the screen they must stay in;
// columns: extra horizontal shifts to try when the home column has no free spot.
export function findShift(boxes, obstacles, { top, bottom, columns = [0], step = 6 } = {}) {
  if (!boxes.length) return { dx: 0, dy: 0 };
  const y0 = Math.min(...boxes.map(b => b.y)), y1 = Math.max(...boxes.map(b => b.y + b.h));
  const meets = (dx, dy) => {
    let hit = 0;
    for (const b of boxes) for (const o of obstacles) {
      const w = Math.min(b.x + dx + b.w + GAP, o.x + o.w) - Math.max(b.x + dx - GAP, o.x);
      const h = Math.min(b.y + dy + b.h + GAP, o.y + o.h) - Math.max(b.y + dy - GAP, o.y);
      if (w > 0 && h > 0) hit += w * h;
    }
    return hit;
  };
  const lo = top - y0, hi = bottom - y1;
  let least = null;
  for (const dx of columns) {
    // Nearest first: 0, +step, -step, +2 step, ...
    const reach = Math.max(Math.abs(lo), Math.abs(hi));
    for (let k = 0; k <= reach / step + 1; k += 1) {
      for (const dy of k ? [k * step, -k * step] : [0]) {
        if (dy < Math.min(0, lo) || dy > Math.max(0, hi)) continue;
        const hit = meets(dx, dy);
        if (!hit) return { dx, dy };
        if (!least || hit < least.hit) least = { dx, dy, hit };
      }
    }
  }
  return least ? { dx: least.dx, dy: least.dy } : { dx: 0, dy: 0 };
}

export function makeDock(ids = ['map-scroll', 'index-tab']) {
  let queued = false, last = '';
  function dodge() {
    queued = false;
    const buttons = ids.map(id => document.getElementById(id)).filter(button => button && !button.hidden);
    if (!buttons.length) return;
    // Where each button sits with no shift: its box minus the shift it has now.
    // The computed value, which is the one on screen while a slide is still under way.
    const shift = buttons.map(button => { const t = getComputedStyle(button).translate; return t && t !== 'none' ? t.split(/\s+/).map(parseFloat) : [0, 0]; });
    const boxes = buttons.map((button, i) => {
      const r = button.getBoundingClientRect();
      return { x: r.left - (shift[i][0] || 0), y: r.top - (shift[i][1] || 0), w: r.width, h: r.height };
    }).filter(box => box.w && box.h);
    if (!boxes.length) return;
    const obstacles = [];
    for (const node of document.querySelectorAll(LETTERING)) {
      const r = node.getBoundingClientRect();
      if (r.width && r.height && r.bottom > 0 && r.top < innerHeight) obstacles.push({ x: r.left, y: r.top, w: r.width, h: r.height });
    }
    // The left margin beside the page, mirrored, when it has room.
    const columns = [0];
    const page = document.querySelector('#chapter:not([hidden]) .panel.page') || document.querySelector('#chapter:not([hidden])');
    const pr = page?.getBoundingClientRect();
    const left = Math.min(...boxes.map(b => b.x)), width = Math.max(...boxes.map(b => b.x + b.w)) - left;
    if (pr?.width && left >= pr.right && pr.left - 14 - width >= 4) columns.push(Math.round(pr.left - 14 - width - left));
    const { dx, dy } = findShift(boxes, obstacles, { top: 58, bottom: innerHeight - 8, columns });
    const value = dx || dy ? `${Math.round(dx)}px ${Math.round(dy)}px` : '';
    if (value === last) return;
    last = value;
    for (const button of buttons) button.style.translate = value;
  }
  const queue = () => { if (!queued) { queued = true; requestAnimationFrame(dodge); } };
  addEventListener('scroll', queue, { passive: true });
  addEventListener('resize', queue);
  document.addEventListener('reader:step', queue);
  // Bubbles appear, move and grow as a page is read; follow them.
  new MutationObserver(queue).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class', 'style'], childList: true });
  return { tick: queue };
}
