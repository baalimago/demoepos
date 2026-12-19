// The desk's Overview: how popular the app is, at a glance (Lorentz, 2026-12-19). Charts of
// votes, reads, comments and visitors per day, the stories side by side, every chapter, and
// what each network address did. Data from /api/admin/stats (server/stats.mjs).
export function createStats({ h, api }) {
  const when = iso => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
  const T = { data: null, loading: false, error: '', at: 0, days: 30, story: '', sort: 'readers' };
  // Redraws the desk, keeping the caret in the address search if it was there.
  const redraw = () => {
    const box = document.activeElement?.id === 'stats-find' ? document.activeElement : null;
    const caret = box?.selectionStart;
    window.dispatchEvent(new Event('desk-redraw'));
    const again = box && document.getElementById('stats-find');
    if (again) { again.focus(); again.setSelectionRange(caret, caret); }
  };
  const n = value => Number(value || 0).toLocaleString();
  const day = iso => new Date(`${iso}T12:00:00Z`).toLocaleDateString([], { month: 'short', day: 'numeric' });

  async function load(force = false) {
    if (T.loading || (!force && T.data && Date.now() - T.at < 60_000 && T.data.days.length === T.days)) return;
    T.loading = true; T.error = '';
    try { T.data = await api(`stats?days=${T.days}`); T.at = Date.now(); }
    catch (error) { T.error = error.message; }
    finally { T.loading = false; redraw(); }
  }

  // A bar per day, one measure per chart (never two scales on one axis). Hovering a bar, or
  // focusing the chart and using the arrow keys, says the day and its number below the chart.
  function bars(title, rows, field, { note = '', from = null } = {}) {
    const W = 560, H = 150, left = 34, bottom = 20, top = 8;
    const values = rows.map(row => row[field] || 0);
    const max = Math.max(1, ...values);
    const step = Math.max(1, Math.ceil(max / 3));
    const ticks = [0, step, step * 2, step * 3];
    const scale = value => H - bottom - (value / (ticks.at(-1) || 1)) * (H - bottom - top);
    const slot = (W - left) / rows.length, width = Math.max(2, Math.min(18, slot - 2));
    const total = values.reduce((sum, value) => sum + value, 0);
    const readout = h('p', { class: 'chart-readout', 'aria-live': 'polite' }, `${n(total)} in ${rows.length} days`);
    const show = index => { readout.textContent = `${day(rows[index].day)}: ${n(values[index])}`; svg.querySelectorAll('.bar').forEach((bar, at) => bar.classList.toggle('hot', at === index)); };
    const ns = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs = {}, text) => { const node = document.createElementNS(ns, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); if (text != null) node.textContent = text; return node; };
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': `${title}: ${n(total)} over ${rows.length} days, at most ${n(max)} in one day`, tabindex: '0' });
    for (const value of ticks) {
      svg.append(el('line', { x1: left, x2: W, y1: scale(value), y2: scale(value), class: value ? 'grid' : 'axis' }));
      svg.append(el('text', { x: left - 6, y: scale(value) + 4, class: 'tick', 'text-anchor': 'end' }, n(value)));
    }
    const labelEvery = Math.ceil(rows.length / 6);
    rows.forEach((row, index) => {
      const x = left + index * slot + (slot - width) / 2, value = values[index];
      const muted = from && row.day < from;
      if (value) svg.append(el('rect', { x, y: scale(value), width, height: Math.max(1, H - bottom - scale(value)), rx: Math.min(4, width / 2), class: `bar${muted ? ' before' : ''}` }));
      else svg.append(el('rect', { x, y: H - bottom - 1, width, height: 1, class: 'bar zero' }));
      const hit = el('rect', { x: left + index * slot, y: top, width: slot, height: H - bottom - top, class: 'hit' });
      hit.append(el('title', {}, `${day(row.day)}: ${n(value)}`));
      hit.addEventListener('pointerenter', () => show(index));
      svg.append(hit);
      if ((rows.length - 1 - index) % labelEvery === 0) svg.append(el('text', { x: left + index * slot + slot / 2, y: H - 5, class: 'tick', 'text-anchor': 'middle' }, day(row.day)));
    });
    let at = rows.length - 1;
    svg.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault(); at = Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1))); show(at);
    });
    svg.addEventListener('pointerleave', () => { readout.textContent = `${n(total)} in ${rows.length} days`; svg.querySelectorAll('.bar.hot').forEach(bar => bar.classList.remove('hot')); });
    return h('figure', { class: 'chart-card' }, h('figcaption', {}, h('b', {}, title), note && h('small', {}, note)), svg, readout);
  }

  // A number with how it compares with the week before.
  function tile(label, rows, field) {
    const week = rows.slice(-7).reduce((sum, row) => sum + (row[field] || 0), 0);
    const before = rows.slice(-14, -7).reduce((sum, row) => sum + (row[field] || 0), 0);
    const change = before ? Math.round(((week - before) / before) * 100) : null;
    return h('div', { class: 'tile' }, h('dt', {}, label), h('dd', {}, n(week)),
      h('small', { class: change == null ? 'muted' : change >= 0 ? 'up' : 'down' }, change == null ? (week ? 'new this week' : 'none yet') : `${change >= 0 ? '▲' : '▼'} ${Math.abs(change)}% on the week before`));
  }

  function storiesCard(stories) {
    const head = ['Story', 'Chapters', 'Reads', 'Readers per chapter', 'Votes', 'Votes per chapter', 'Comments', 'Favourites', 'Voting networks'];
    return h('section', { class: 'card' }, h('h2', {}, 'Stories side by side'),
      h('p', { class: 'muted' }, 'Every story, running and archived, from its own files. "Readers" counts each reader once per chapter.'),
      h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
        h('thead', {}, h('tr', {}, head.map(label => h('th', {}, label)))),
        h('tbody', {}, stories.map(story => {
          const t = story.totals, per = value => (t.chapters ? (value / t.chapters).toFixed(1) : '0');
          return h('tr', { class: story.key === T.story ? 'on' : '' },
            h('td', {}, h('button', { class: 'link', type: 'button', onclick: () => { T.story = story.key; redraw(); } }, story.title), story.current ? h('span', { class: 'chip ok' }, 'running') : null),
            [t.chapters, t.reads, per(t.readers), t.votes, per(t.votes), t.comments, t.favourites, t.networks].map(value => h('td', { class: 'num' }, typeof value === 'number' ? n(value) : value)));
        })))));
  }

  function chaptersCard(stories) {
    const story = stories.find(item => item.key === T.story) || stories[0];
    if (!story) return null;
    const rows = story.chapters.filter(row => row.title || row.reads || row.votes);
    const cols = [['n', 'Chapter'], ['readers', 'Readers'], ['reads', 'Reads'], ['voters', 'Voters'], ['votes', 'Votes'], ['extra', 'Added votes'], ['comments', 'Comments'], ['favourites', 'Favourites']];
    const sorted = [...rows].sort((a, b) => (T.sort === 'n' ? a.n - b.n : (b[T.sort] || 0) - (a[T.sort] || 0) || a.n - b.n));
    const top = Math.max(1, ...rows.map(row => row[T.sort === 'n' ? 'readers' : T.sort] || 0));
    const best = (field, label) => { const row = [...rows].sort((a, b) => (b[field] || 0) - (a[field] || 0))[0]; return row && row[field] ? h('li', {}, h('small', {}, label), h('b', {}, `${row.n}. ${row.title || ''}`), h('span', {}, n(row[field]))) : null; };
    const picker = stories.length > 1 ? h('select', { 'aria-label': 'Which story', onchange: event => { T.story = event.target.value; redraw(); } }, stories.map(item => h('option', { value: item.key, selected: item.key === story.key }, item.title))) : null;
    return h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', {}, 'Chapters'), picker),
      h('ul', { class: 'best' }, best('readers', 'Most read'), best('voters', 'Most voted on'), best('favourites', 'Most kept as favourite'), best('comments', 'Most discussed')),
      !rows.length ? h('p', { class: 'muted' }, 'No chapter of this story has been read yet.') :
        h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
          h('thead', {}, h('tr', {}, cols.map(([key, label]) => h('th', { 'aria-sort': T.sort === key ? (key === 'n' ? 'ascending' : 'descending') : null },
            h('button', { class: 'link', type: 'button', onclick: () => { T.sort = key; redraw(); } }, label, T.sort === key ? ' ↓' : ''))))),
          h('tbody', {}, sorted.map(row => h('tr', {},
            h('td', {}, `${row.n}. ${row.title || '(not out)'}`),
            cols.slice(1).map(([key]) => h('td', { class: 'num' }, key === (T.sort === 'n' ? 'readers' : T.sort) ? h('span', { class: 'cell-bar', style: `--w:${Math.round(((row[key] || 0) / top) * 100)}%` }, n(row[key])) : n(row[key])))))))));
  }

  // The leaderboard by network address: sorted, filtered and paged by the server (/api/admin/visitors).
  const V = { sort: 'requests', who: 'people', find: '', page: 1, size: 15, data: null, loading: false, error: '', key: '', timer: 0 };
  const queryOf = () => `sort=${V.sort}&who=${V.who}&page=${V.page}&size=${V.size}&find=${encodeURIComponent(V.find.trim())}`;
  async function loadVisitors(force = false) {
    const key = queryOf();
    if (V.loading || (!force && V.key === key && V.data)) return;
    V.loading = true; V.error = ''; V.key = key;
    try { V.data = await api(`visitors?${key}`); }
    catch (error) { V.error = error.message; }
    finally { V.loading = false; if (V.key !== queryOf()) loadVisitors(); else redraw(); }
  }
  const setV = change => { Object.assign(V, change); loadVisitors(); redraw(); };
  function peopleCard(data) {
    loadVisitors();
    const page = V.data;
    const cols = [['address', 'Network address'], ['requests', 'Requests'], ['pages', 'Pages'], ['chapters', 'Chapters read'], ['votes', 'Votes (logged)'], ['all', 'Votes (all time)'],
      ['comments', 'Comments'], ['suggestions', 'Suggestions'], ['accounts', 'Accounts'], ['first', 'First seen'], ['last', 'Last seen']];
    const sortable = new Set(['requests', 'pages', 'chapters', 'votes', 'comments', 'suggestions', 'accounts', 'first', 'last']);
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Who to show' }, [['people', 'People'], ['accounts', 'Signed in'], ['bots', 'Bots and clouds'], ['desk', 'The desk'], ['all', 'Everyone']].map(([value, label]) =>
      h('button', { type: 'button', class: V.who === value ? 'on' : '', 'aria-pressed': String(V.who === value), onclick: () => setV({ who: value, page: 1 }) }, label)));
    const find = h('input', { type: 'search', id: 'stats-find', placeholder: 'Address or account name', value: V.find, 'aria-label': 'Find an address or an account',
      oninput: event => { V.find = event.target.value; V.page = 1; clearTimeout(V.timer); V.timer = setTimeout(() => loadVisitors(), 250); } });
    const size = h('select', { 'aria-label': 'Rows per page', class: 'size', onchange: event => setV({ size: Number(event.target.value), page: 1 }) }, [15, 50, 100].map(value => h('option', { value, selected: V.size === value }, `Top ${value}`)));
    // Page numbers like a book's: the first, the last, and two either side of this one.
    const pager = page && page.pages > 1 ? (() => {
      const near = [...new Set([1, page.pages, ...[-2, -1, 0, 1, 2].map(step => page.page + step)])].filter(value => value >= 1 && value <= page.pages).sort((a, b) => a - b);
      const items = [];
      near.forEach((value, index) => { if (index && value - near[index - 1] > 1) items.push(h('span', { class: 'gap', 'aria-hidden': 'true' }, '…')); items.push(value); });
      const go = (value, label, text, off) => h('button', { type: 'button', class: `pg${value === page.page && !text ? ' on' : ''}`, disabled: off, 'aria-label': label, 'aria-current': value === page.page && !text ? 'page' : null, onclick: () => setV({ page: value }) }, text || n(value));
      return h('nav', { class: 'leaf-pager', 'aria-label': 'Pages of addresses' },
        h('span', { class: 'span' }, `${n((page.page - 1) * page.size + 1)}–${n(Math.min(page.total, page.page * page.size))} of ${n(page.total)}`),
        h('div', { class: 'pages' },
          go(page.page - 1, 'Previous page', '‹', page.page <= 1),
          items.map(item => (typeof item === 'number' ? go(item, `Page ${item}`) : item)),
          go(page.page + 1, 'Next page', '›', page.page >= page.pages)));
    })() : null;
    const rows = page?.rows || [];
    return h('section', { class: 'card', id: 'stats-people' },
      h('div', { class: 'card-head' }, h('h2', {}, 'By network address'), seg),
      h('p', { class: 'muted' }, data.telemetry.since
        ? `Logged since ${when(data.telemetry.since)}. Click a column to rank by it. "Votes (all time)" also counts votes from before logging, found through the hash the vote limit kept for the same network. "Accounts" are the accounts signed in from that address. Bots (by browser name) and addresses of cloud and hosting providers are not counted as people.`
        : 'Nothing logged yet. Every page load, read, vote, comment and suggestion is logged with its network address from now on.'),
      h('div', { class: 'find-row' }, h('div', { class: 'find' }, find), size, page ? h('span', { class: 'muted' }, `${n(page.total)} address${page.total === 1 ? '' : 'es'}`) : null, V.loading ? h('span', { class: 'muted' }, 'Loading…') : null),
      V.error ? h('p', { class: 'alert' }, V.error) : null,
      !page ? h('p', { class: 'muted' }, 'Counting…') : !rows.length ? h('p', { class: 'muted' }, V.find ? 'No address or account matches.' : 'Nobody here yet.') :
        h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
          h('thead', {}, h('tr', {}, cols.map(([key, label]) => h('th', { 'aria-sort': page.sort === key ? 'descending' : null },
            sortable.has(key) ? h('button', { class: 'link', type: 'button', onclick: () => setV({ sort: key, page: 1 }) }, label, page.sort === key ? ' ↓' : '') : label)))),
          h('tbody', {}, rows.map((row, index) => h('tr', { title: row.agent || '' },
            h('td', {}, h('span', { class: 'rank' }, n((page.page - 1) * page.size + index + 1)), h('code', {}, row.address), row.bot ? h('span', { class: 'chip' }, 'bot') : null, row.cloud ? h('span', { class: 'chip warn', title: 'This address belongs to a cloud or hosting provider: a machine, not a reader' }, row.cloud) : null, row.staff ? h('span', { class: 'chip ok' }, 'desk') : null,
              row.accountList.length ? h('small', { class: 'acct' }, row.accountList.map(account => account.username ? `${account.name} (@${account.username})` : account.name).join(', '), row.accounts > row.accountList.length ? ` and ${row.accounts - row.accountList.length} more` : '') : null),
            [row.requests, row.pages, row.chaptersRead, row.votes, row.votesAllTime, row.comments, row.suggestions, row.accounts].map(value => h('td', { class: 'num' }, n(value))),
            h('td', { class: 'nowrap' }, when(row.firstSeen)), h('td', { class: 'nowrap' }, when(row.lastSeen))))))),
      pager);
  }

  function show() {
    load();
    const data = T.data;
    const range = h('div', { class: 'seg', role: 'group', 'aria-label': 'How many days' }, [14, 30, 90].map(value =>
      h('button', { type: 'button', class: T.days === value ? 'on' : '', 'aria-pressed': String(T.days === value), onclick: () => { T.days = value; load(true); redraw(); } }, `${value} days`)));
    const head = h('div', { class: 'card-head stats-head' }, h('h2', {}, 'How it is going'), h('div', { class: 'row-actions' }, range,
      h('button', { type: 'button', onclick: () => { load(true); loadVisitors(true); } }, T.loading ? 'Loading…' : 'Refresh')));
    if (!data) return [h('section', { class: 'card' }, head, T.error ? h('p', { class: 'alert' }, T.error) : h('p', { class: 'muted' }, 'Counting…'))];
    if (!T.story) T.story = data.stories.find(item => item.current)?.key || data.stories[0]?.key || '';
    const rows = data.days, from = data.telemetry.since ? data.telemetry.since.slice(0, 10) : null;
    const logged = from ? `logged since ${day(from)}` : 'logged from now on';
    return [
      h('section', { class: 'card' }, head,
        T.error ? h('p', { class: 'alert' }, T.error) : null,
        h('dl', { class: 'tiles' }, tile('Visitors this week', rows, 'visitors'), tile('Chapter reads this week', rows, 'reads'), tile('Votes this week', rows, 'votes'), tile('Comments this week', rows, 'comments')),
        h('div', { class: 'charts' },
          bars('Votes per day', rows, 'votes', { note: rows.some(row => row.extra) ? `plus ${n(rows.reduce((sum, row) => sum + row.extra, 0))} added votes` : '' }),
          bars('Chapter reads per day', rows, 'reads', { note: 'each reader once per chapter, on the day of their latest read' }),
          bars('Comments per day', rows, 'comments'),
          bars('Visitors per day', rows, 'visitors', { note: `different network addresses, ${logged}` })),
        h('details', { class: 'older' }, h('summary', {}, 'The same numbers as a table'),
          h('div', { class: 'people-wrap' }, h('table', { class: 'cost-table stat-table' },
            h('thead', {}, h('tr', {}, ['Day', 'Visitors', 'Page loads', 'Chapter reads', 'Votes', 'Added votes', 'Comments'].map(label => h('th', {}, label)))),
            h('tbody', {}, [...rows].reverse().map(row => h('tr', {}, h('td', {}, day(row.day)), [row.visitors, row.pages, row.reads, row.votes, row.extra, row.comments].map(value => h('td', { class: 'num' }, n(value)))))))))),
      storiesCard(data.stories),
      chaptersCard(data.stories),
      peopleCard(data),
    ];
  }
  // Opens the address table on one address (from the suggestion box).
  function focus(address) { Object.assign(V, { find: address || '', who: 'all', page: 1 }); load(); loadVisitors(); }
  return { show, focus };
}
