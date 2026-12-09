const field = key => document.querySelector(`[data-k="${key}"]`);
const set = (key, text, cls) => { const el = field(key); el.textContent = text; el.className = cls || ''; };
const ago = iso => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};

async function refresh() {
  try {
    const response = await fetch('/api/status', { cache: 'no-store' });
    const status = await response.json();
    set('server', `up, v${status.version}`, 'ok');
    const tick = status.lastTick;
    set('tick', tick ? `${ago(tick.at)} (#${tick.count})` : 'none yet', tick ? 'ok' : 'warn');
    set('key', status.openrouter.keyConfigured ? 'configured' : 'not set', status.openrouter.keyConfigured ? 'ok' : 'warn');
  } catch {
    set('server', 'unreachable', 'bad');
  }
}

refresh();
setInterval(refresh, 30_000);
