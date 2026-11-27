// Renders every test page with headless Chrome over the DevTools protocol:
// one page load gives both the screenshot and the ground-truth rectangles, at an exact viewport.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const E = path.dirname(new URL(import.meta.url).pathname);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const PAGES = {
  'settings-light': [1440, 900, 1], 'dashboard-dark': [1440, 900, 2], 'table-dense': [1600, 760, 1], 'checkout-vi': [1280, 800, 2],
  'mobile-login': [390, 844, 3], modal: [1440, 900, 1], 'editor-dark': [1440, 900, 2], 'landing-gradient': [1440, 900, 1],
  'settings-ja': [1280, 800, 2], 'toolbar-icons': [1280, 800, 1], chat: [1440, 900, 2],
};
const extra = process.argv.slice(2); // name=url=w=h=dpr for arbitrary pages
// A throwaway browser profile, kept out of the repository: it is Chrome's data, not ours.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shotmark-eval-chrome-'));
fs.mkdirSync(`${E}/shots`, { recursive: true });
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let port;
for (let i = 0; i < 100 && !port; i++) {
  await sleep(100);
  try { port = fs.readFileSync(`${profile}/DevToolsActivePort`, 'utf8').split('\n')[0]; } catch {}
}
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0;
const pending = new Map();
const events = [];
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } else events.push(msg);
});
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const n = ++id;
  pending.set(n, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
  ws.send(JSON.stringify({ id: n, method, params, sessionId }));
});
async function capture(name, url, w, h, dpr) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dpr, mobile: false }, sessionId);
  await send('Page.enable', {}, sessionId);
  await send('Page.navigate', { url }, sessionId);
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const { result } = await send('Runtime.evaluate', { expression: 'document.readyState' }, sessionId);
    if (result.value === 'complete') break;
  }
  await sleep(url.startsWith('file:') ? 300 : 2500);
  const { result } = await send('Runtime.evaluate', { expression: "document.getElementById('__rects')?.textContent ?? 'null'" }, sessionId);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(`${E}/shots/${name}.png`, Buffer.from(shot.data, 'base64'));
  const rects = JSON.parse(result.value);
  if (rects) fs.writeFileSync(`${E}/shots/${name}.rects.json`, JSON.stringify(rects));
  console.log(name, rects ? `viewport ${rects.vw}x${rects.vh} dpr ${rects.dpr}, ${Object.keys(rects.targets).length} targets, ${rects.texts.length} texts` : '(no ground truth)');
  await send('Target.closeTarget', { targetId });
}
try {
  if (extra.length) for (const spec of extra) { const [name, url, w, h, dpr] = spec.split('='); await capture(name, url, +w, +h, +dpr); }
  else for (const [name, [w, h, dpr]] of Object.entries(PAGES)) await capture(name, `file://${E}/pages/${name}.html`, w, h, dpr);
} finally {
  ws.close();
  chrome.kill();
}
