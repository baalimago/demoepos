// The index at the back of the book (Lorentz 2026-12-19: "For obscure pivotal things like that,
// let's add an index. We point it out in the image, and then describe what it is, what it's used
// for, etc. Objectively, not through the lens of the story"). Entries come with each chapter of
// GET /api/story (chapter.index: term, also, what, how, page); a picture's marks (panel.marks:
// term + box, fractions of the painting) say where the thing is in the picture.
// On a page: the first mention of an entry in a chapter is underlined, and the picture carries a
// small marker with the entry's name on the thing itself. Either opens the index at that entry.
// The index holds only entries of chapters up to the one on screen, so nothing is told early.

const h = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text != null) node.textContent = text; return node; };
const keyOf = term => String(term || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function makeIndex({ getView, getShown }) {
  const button = document.getElementById('index-tab'), sheet = document.getElementById('index-sheet'), list = sheet.querySelector('.index-list');

  // Every entry of the chapters up to n, alphabetically: { term, also, what, how, n, page }.
  function entriesUpTo(n) {
    const out = [];
    for (const chapter of getView()?.chapters || []) {
      if (chapter.n > n) continue;
      for (const entry of chapter.index || []) if (!out.some(one => keyOf(one.term) === keyOf(entry.term))) out.push({ ...entry, n: chapter.n });
    }
    return out.sort((a, b) => a.term.localeCompare(b.term));
  }

  function open(term = null) {
    const shown = getShown();
    const entries = entriesUpTo(shown);
    list.replaceChildren();
    if (!entries.length) list.append(h('p', 'sheet-note', 'Nothing in the index yet.'));
    let focus = null;
    for (const entry of entries) {
      const item = h('section', 'index-entry');
      item.id = `ix-${keyOf(entry.term).replace(/ /g, '-')}`;
      item.append(h('h3', 'index-term', entry.term));
      if (entry.also?.length) item.append(h('p', 'index-also', `Also: ${entry.also.join(', ')}`));
      item.append(h('p', 'index-what', entry.what));
      if (entry.how) item.append(h('p', 'index-how', entry.how));
      item.append(h('p', 'index-where', `First in chapter ${entry.n}${entry.page ? `, page ${entry.page}` : ''}`));
      list.append(item);
      if (term && keyOf(term) === keyOf(entry.term)) focus = item;
    }
    if (!sheet.open) sheet.showModal();
    list.querySelectorAll('.index-entry.on').forEach(item => item.classList.remove('on'));
    if (focus) { focus.classList.add('on'); focus.scrollIntoView({ block: 'center', behavior: 'instant' }); } else list.scrollTop = 0;
  }
  button.onclick = () => open();

  // The first mention of each entry known by this chapter, in this chapter's words, becomes a link.
  // Words are matched whole and case-blind; the longest names first, so "cracked hearthstone" wins over "hearthstone".
  function decorateText(root, n, used) {
    const entries = entriesUpTo(n);
    if (!entries.length) return;
    // An other name that is only a piece of the term ("pan" of "alder pan", "hearth" of "hearthstone")
    // is an everyday word and is never linked.
    const squash = word => keyOf(word).replace(/ /g, '');
    const names = entries.flatMap(entry => [entry.term, ...(entry.also || []).filter(word => !squash(entry.term).includes(squash(word)))].map(word => ({ word, entry }))).filter(item => item.word.length > 2).sort((a, b) => b.word.length - a.word.length);
    const pattern = new RegExp(`\\b(${names.map(item => escape(item.word)).join('|')})\\b`, 'i');
    for (const para of root.querySelectorAll('.page-text')) {
      const walker = document.createTreeWalker(para, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      for (let node of nodes) {
        if (node.parentElement?.closest('.ix, .page-speaker')) continue;
        for (;;) {
          const match = pattern.exec(node.nodeValue);
          if (!match) break;
          const hit = names.find(item => item.word.toLowerCase() === match[1].toLowerCase());
          const key = keyOf(hit.entry.term);
          if (used.has(key)) {
            // Already linked in this chapter: look further along the same text.
            const rest = node.splitText(match.index + match[1].length);
            node = rest;
            continue;
          }
          used.add(key);
          const word = node.splitText(match.index);
          const rest = word.splitText(match[1].length);
          const link = h('button', 'ix', word.nodeValue);
          link.type = 'button';
          link.title = `In the index: ${hit.entry.term}`;
          link.addEventListener('click', event => { event.stopPropagation(); open(hit.entry.term); });
          word.replaceWith(link);
          node = rest;
        }
      }
    }
  }

  // Markers on the picture, in the painting's own fractions: placed inside the parallax layer, so
  // they move with the painting, through the same cover fit the painting is drawn with.
  function decoratePicture(page, panel, n) {
    const depth = page.querySelector('.page-art .depth'), img = depth?.querySelector('img');
    if (!depth || !img || !panel.marks?.length) return;
    const known = entriesUpTo(n);
    const pins = panel.marks.map(mark => {
      const entry = known.find(one => keyOf(one.term) === keyOf(mark.term));
      if (!entry) return null;
      const pin = h('button', 'ix-pin');
      pin.type = 'button';
      pin.append(h('span', 'ix-dot'), h('span', 'ix-label', entry.term));
      pin.setAttribute('aria-label', `In the index: ${entry.term}`);
      pin.addEventListener('click', event => { event.stopPropagation(); open(entry.term); });
      depth.append(pin);
      return { pin, mark };
    }).filter(Boolean);
    if (!pins.length) return;
    const place = () => {
      const dw = depth.offsetWidth, dh = depth.offsetHeight;
      if (!dw || !dh || !img.naturalWidth) return;
      const s = Math.max(dw / img.naturalWidth, dh / img.naturalHeight), pw = img.naturalWidth * s, ph = img.naturalHeight * s;
      const ox = (dw - pw) / 2, oy = (dh - ph) / 2;
      for (const { pin, mark } of pins) {
        const [x0, y0, x1, y1] = mark.box;
        const x = ox + (x0 + x1) / 2 * pw, y = oy + (y0 + y1) / 2 * ph;
        pin.style.left = `${(x / dw) * 100}%`;
        pin.style.top = `${(y / dh) * 100}%`;
        pin.classList.toggle('flip', x / dw > 0.62);
      }
    };
    if (img.complete) requestAnimationFrame(place);
    img.addEventListener('load', place, { once: true });
    new ResizeObserver(place).observe(depth);
  }

  // Called by the reader for each book page it draws. `used` is shared by the pages of one chapter.
  function decorate(page, chapter, panel, used) {
    decorateText(page, chapter.n, used);
    decoratePicture(page, panel, chapter.n);
  }

  function tick() {
    const any = entriesUpTo(getShown()).length > 0;
    button.hidden = !any || !document.body.classList.contains('reading');
    const map = document.getElementById('map-scroll');
    // Under the map's scroll, in the same column beside the page.
    button.style.left = map && !map.hidden && map.style.left ? map.style.left : (() => {
      const page = document.querySelector('#chapter:not([hidden]) .panel.page') || document.querySelector('#chapter:not([hidden])');
      const rect = page ? page.getBoundingClientRect() : null;
      return rect && rect.width && rect.right + 14 + 62 < innerWidth ? `${Math.round(rect.right + 14)}px` : '';
    })();
    button.classList.toggle('alone', Boolean(map?.hidden));
  }
  addEventListener('resize', tick);
  return { decorate, tick, open };
}
