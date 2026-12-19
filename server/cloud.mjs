// Which cloud or hosting provider an address belongs to, if any: a visit from a data centre is a
// machine (a scanner, a crawler, a script), not a reader, whatever its user agent says. The
// ranges are in vendor/cloud-ranges.json (see its "source"); a lookup is a binary search.
import { readFileSync } from 'node:fs';

const { providers } = JSON.parse(readFileSync(new URL('./vendor/cloud-ranges.json', import.meta.url), 'utf8'));

function parse(address) {
  const text = String(address || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    const parts = text.split('.').map(Number);
    return parts.some(part => part > 255) ? null : { v: 4, n: BigInt(((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) };
  }
  if (!/^[0-9a-f:]+$/.test(text) || !text.includes(':')) return null;
  const [head, tail = ''] = text.split('::');
  const left = head ? head.split(':') : [], right = tail ? tail.split(':') : [];
  const groups = text.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return { v: 6, n: groups.reduce((sum, group) => (sum << 16n) + BigInt(parseInt(group, 16)), 0n) };
}

const tables = { 4: [], 6: [] };
for (const [name, list] of Object.entries(providers)) {
  for (const cidr of list) {
    const [base, bits] = cidr.split('/');
    const ip = parse(base);
    if (!ip) continue;
    const size = (ip.v === 4 ? 32n : 128n) - BigInt(bits);
    const start = (ip.n >> size) << size;
    tables[ip.v].push([start, start + (1n << size) - 1n, name]);
  }
}
for (const table of Object.values(tables)) table.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

// -> the provider's name, or null.
export function cloudOf(address) {
  const ip = parse(address);
  if (!ip) return null;
  const table = tables[ip.v];
  let low = 0, high = table.length - 1, found = -1;
  while (low <= high) { const mid = (low + high) >> 1; if (table[mid][0] <= ip.n) { found = mid; low = mid + 1; } else high = mid - 1; }
  // Ranges can nest (one provider's block inside another list's); look back a few for a cover.
  for (let i = found; i >= 0 && i > found - 8; i -= 1) if (table[i][1] >= ip.n) return table[i][2];
  return null;
}
