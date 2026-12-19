// One look for the whole app (0.88.0): every page loads public/theme.css first, and only theme.css
// defines the colour tokens and the type, so a change there reaches the reader, welcome, support,
// drafts and the desk alike.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = file => readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
for (const page of ['index.html', 'welcome.html', 'support.html', 'drafts.html', 'admin.html']) {
  const html = read(page);
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(match => match[1]);
  assert.equal(sheets[0], '/theme.css', `${page} must load /theme.css before any other stylesheet`);
  assert.ok(html.indexOf('/theme.css') < (html.indexOf('<style') + 1 || Infinity), `${page}: theme.css before inline styles`);
  assert.doesNotMatch(html, /@font-face/, `${page} must take its fonts from theme.css`);
}
const tokens = ['--ink', '--paper', '--gold', '--lamp', '--wax', '--serif', '--display', '--deep', '--muted'];
for (const sheet of ['style.css', 'book.css', 'admin.css', 'welcome.html', 'drafts.html']) {
  const text = read(sheet);
  for (const token of tokens) assert.doesNotMatch(text, new RegExp(`${token}\\s*:`), `${sheet} redefines ${token}; change it in theme.css`);
  assert.doesNotMatch(text, /@font-face/, `${sheet} declares a font; fonts live in theme.css`);
}
// The desk takes every colour from the theme (the floor-plan legend mirrors the plan's own drawing colours).
const desk = read('admin.css').replace(/\/\*[\s\S]*?\*\//g, '');
const stray = [...new Set(desk.match(/#[0-9a-f]{3,8}\b/gi) || [])].filter(colour => !['#000', '#fff', '#5cc3f5'].includes(colour.toLowerCase()));
assert.deepEqual(stray, [], `admin.css uses colours that are not theme tokens: ${stray.join(', ')}`);
console.log('theme ok');
