// 用 Playwright 自带 Chromium（开源版仍支持 --load-extension）在真实浏览器里跑扩展
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CHROME = process.env.LOCALAPPDATA + '\\ms-playwright\\chromium-1234\\chrome-win64\\chrome.exe';
const url = process.argv[2] || 'https://edition.cnn.com/2026/11/26/science/video/ancient-secrets-sulawesi-hand-stencil-spc-digvid';
const EXT = resolve('dist');
const port = 9342;
const profile = mkdtempSync(join(tmpdir(), 'vf-ext-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
  '--disable-features=DisableLoadExtensionCommandLineSwitch',
  `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
  '--window-size=1280,900', 'about:blank'
], { stdio: 'ignore' });

async function list() {
  for (let i = 0; i < 80; i++) {
    try { return await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}

let targets = await list();
let extTargets = [];
for (let i = 0; i < 40; i++) {
  extTargets = targets.filter((t) => /background\/service-worker\.js$/.test(t.url));
  if (extTargets.length) break;
  await sleep(500);
  targets = await list();
}
console.log('扩展相关 target:', extTargets.map((t) => t.type + ' ' + t.url).join(' | ') || '（无）');
const extId = (extTargets.map((t) => (t.url.match(/chrome-extension:\/\/([a-p]+)/) || [])[1]).find(Boolean)) || '';
console.log('extId:', extId);
if (!extId) { child.kill(); process.exit(1); }

const page = targets.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const pend = new Map();
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
const send = (method, params = {}) => {
  const mid = ++id;
  return new Promise((res, rej) => {
    pend.set(mid, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
};

await send('Page.enable');
await send('Page.navigate', { url });
await sleep(12000);
const playRes = await send('Runtime.evaluate', {
  expression: `(async () => { const out=[]; for (const v of document.querySelectorAll('video')) { v.muted=true; try { await v.play(); out.push('play ok ' + (v.currentTime||0).toFixed(1) + ' dur ' + (v.duration||0).toFixed(0)); } catch(e) { out.push('play fail: ' + e.message); } } if (!out.length) out.push('no <video>'); return out.join(' | '); })()`,
  awaitPromise: true
});
console.log('播放:', playRes.result && playRes.result.value);
await sleep(15000);

const p2 = await (await fetch(`http://127.0.0.1:${port}/json/new?chrome-extension://${extId}/popup/popup.html`, { method: 'PUT' })).json();
const ws2 = new WebSocket(p2.webSocketDebuggerUrl);
await new Promise((r) => ws2.addEventListener('open', r, { once: true }));
let id2 = 0;
const pend2 = new Map();
ws2.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pend2.has(m.id)) { pend2.get(m.id)(m); pend2.delete(m.id); } });
const send2 = (method, params = {}) => {
  const mid = ++id2;
  return new Promise((res, rej) => {
    pend2.set(mid, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    ws2.send(JSON.stringify({ id: mid, method, params }));
  });
};

await send2('Runtime.enable');
await sleep(3000);
const out = await send2('Runtime.evaluate', {
  expression: `(async () => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find(x => /cnn\\.com/.test(x.url || '')) || tabs[0];
    const r = await chrome.runtime.sendMessage({ target: 'sw', type: 'list', tabId: t.id, pageUrl: t.url });
    const raw = (await chrome.storage.session.get('vf:tab:' + t.id))['vf:tab:' + t.id] || [];
    return JSON.stringify({
      tab: [t.id, t.url],
      list: (r.items||[]).map(i => ({ type: i.type, from: i.from, url: i.url.split('?')[0].slice(-60) })),
      raw: raw.map(i => ({ from: i.from, stale: !!i.stale, pageUrl: (i.pageUrl||'').split('?')[0].slice(0, 80), url: i.url.split('?')[0].slice(-52) })),
      diag: r.diag
    });
  })()`,
  awaitPromise: true,
  returnByValue: true
});
console.log(JSON.stringify(out.result, null, 1).slice(0, 5000));
ws2.close();
ws.close();
child.kill();
await sleep(200);
try { rmSync(profile, { recursive: true, force: true }); } catch {}
