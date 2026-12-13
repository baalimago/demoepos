// Renders the app icons and the fallback link-preview picture from public/icon.svg.
// Dev-only (needs Playwright with Chromium): node tools/icons.mjs [path-to-Anton.woff2]
// The outputs are committed, so the server stays dependency-free.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const pub = join(import.meta.dirname, '..', 'public');
const icon = readFileSync(join(pub, 'icon.svg'), 'utf8');
const font = process.argv[2] ? `@font-face{font-family:Display;src:url(data:font/woff2;base64,${readFileSync(process.argv[2]).toString('base64')})}` : '';
const svgUrl = svg => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

const browser = await chromium.launch();
async function shot(html, w, h, file) {
  const page = await browser.newPage({ viewport: { width: w, height: h } });
  await page.setContent(`<html><body style="margin:0;background:transparent">${html}</body></html>`);
  await page.evaluate(() => document.fonts.ready);
  writeFileSync(join(pub, file), await page.screenshot({ omitBackground: true }));
  await page.close();
}
const img = (svg, size) => `<img src="${svgUrl(svg)}" width="${size}" height="${size}" style="display:block">`;
// iOS wants an opaque square (it rounds the corners itself): the icon on a night tile.
const tile = (svg, size, inset) => `<div style="width:${size}px;height:${size}px;background:#0b1622;display:flex;align-items:center;justify-content:center">${img(svg, Math.round(size * inset))}</div>`;
await shot(img(icon, 32), 32, 32, 'favicon-32.png');
await shot(tile(icon, 180, 0.78), 180, 180, 'apple-touch-icon.png');
await shot(img(icon, 192), 192, 192, 'icon-192.png');
await shot(img(icon, 512), 512, 512, 'icon-512.png');
await shot(`<style>${font}</style>
<div style="width:1200px;height:630px;display:flex;align-items:center;gap:64px;padding:0 90px;box-sizing:border-box;color:#f7f0df;
 background:radial-gradient(900px 500px at 85% -10%,#1d4257 0%,transparent 60%),radial-gradient(700px 420px at 0% 0%,#2a2140 0%,transparent 55%),#0b1622;font-family:system-ui,sans-serif">
 ${img(icon, 360)}
 <div>
  <div style="font-family:Display,Impact,sans-serif;font-size:150px;line-height:.9;text-transform:uppercase;letter-spacing:.01em;color:#ffc857;text-shadow:6px 6px 0 #ff5a36">Demoepos</div>
  <div style="margin-top:28px;font-size:30px;letter-spacing:.14em;text-transform:uppercase;color:#9fb3c8">A comic you steer</div>
  <div style="margin-top:22px;font-size:30px;line-height:1.35;max-width:560px">Readers vote on what the heroes do. The next chapter is written and painted from the result.</div>
 </div>
</div>`, 1200, 630, 'og-default.png');
await browser.close();
console.log('icons written to public/');
