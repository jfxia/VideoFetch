/**
 * _dev/verify-cnn.mjs — 真实页面回归：抓 CNN 播放时的响应，喂给后台嗅探逻辑，
 * 看列表最终收成几条、体积是否取到整片大小。
 *
 * Chrome 137 起无法用 --load-extension 加载扩展，只能抓网络层再喂进去。
 * 用法: node _dev/verify-cnn.mjs [url]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const url = process.argv[2] ||
  'https://edition.cnn.com/2026/11/26/science/video/ancient-secrets-sulawesi-hand-stencil-spc-digvid';
const port = 9334;
const profile = mkdtempSync(join(tmpdir(), 'vf-verify-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- 1. 抓包 ---------- */
const child = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--mute-audio',
  '--autoplay-policy=no-user-gesture-required', '--window-size=1280,900', 'about:blank'
], { stdio: 'ignore' });

async function target() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const p = (await r.json()).find((t) => t.type === 'page');
      if (p) return p;
    } catch {}
    await sleep(250);
  }
  throw new Error('CDP 未就绪');
}
const page = await target();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

let id = 0;
const pending = new Map();
const resp = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
    return;
  }
  if (m.method === 'Network.responseReceived') {
    const { response, type, requestId } = m.params;
    if (/^https?:/.test(response.url)) {
      resp.set(requestId, {
        url: response.url,
        status: response.status,
        type,
        headers: response.headers || {}
      });
    }
  }
});
const send = (method, params = {}) => {
  const mid = ++id;
  return new Promise((res, rej) => {
    pending.set(mid, (m) => (m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)));
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
};

await send('Network.enable');
await send('Page.enable');
await send('Page.navigate', { url });
await sleep(8000);

const { frameTree } = await send('Page.getFrameTree');
const frames = [];
(function walk(n) { frames.push(n.frame); (n.childFrames || []).forEach(walk); })(frameTree);
for (const f of frames) {
  try {
    const ctx = await send('Page.createIsolatedWorld', { frameId: f.id, worldName: 'vfplay' });
    await send('Runtime.evaluate', {
      contextId: ctx.executionContextId,
      expression: `(() => { for (const v of document.querySelectorAll('video')) { v.muted = true; const p = v.play(); if (p && p.catch) p.catch(()=>{}); } document.querySelectorAll('[class*=play],[aria-label*=lay],[data-testid*=play]').forEach(e => { try { e.click(); } catch {} }); })()`
    });
  } catch {}
}
await sleep(22000);

const seen = [...resp.values()];
const media = seen.filter((r) => /^(video|audio)\//i.test(r.headers['content-type'] || r.headers['Content-Type'] || ''));
console.log('抓到的媒体响应:', media.length);
ws.close();
child.kill();
await sleep(300);
try { rmSync(profile, { recursive: true, force: true }); } catch {}

/* ---------- 2. 喂给后台逻辑 ---------- */
const listeners = [];
const store = new Map();
const tabs = [{ id: 7, url, title: 'CNN 视频页' }];
globalThis.chrome = {
  runtime: {
    onMessage: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
    sendMessage: async () => ({ ok: true }),
    getContexts: async () => [],
    getURL: (p) => 'chrome-extension://test/' + p
  },
  storage: {
    session: {
      get: async (k) => (store.has(k) ? { [k]: store.get(k) } : {}),
      set: async (o) => { for (const [k, v] of Object.entries(o)) store.set(k, v); },
      remove: async (k) => store.delete(k),
      setAccessLevel: async () => {}
    },
    local: { get: async () => ({}), set: async () => {} }
  },
  tabs: {
    query: async () => tabs,
    get: async (i) => tabs.find((t) => t.id === i) || { id: i, title: '' },
    onRemoved: { addListener: () => {} },
    onUpdated: { addListener: () => {} },
    sendMessage: async () => ({ ok: true })
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setBadgeTextColor: async () => {}
  },
  webRequest: { onHeadersReceived: { addListener: (fn) => listeners.push(fn) } },
  declarativeNetRequest: { updateSessionRules: async () => {}, updateDynamicRules: async () => {} },
  downloads: { download: async () => 1 },
  offscreen: { createDocument: async () => {}, hasDocument: async () => true }
};

await import('../background/service-worker.js');
const fire = listeners[0];
for (const r of media) {
  const responseHeaders = Object.entries(r.headers).map(([name, value]) => ({ name, value: String(value) }));
  fire({
    url: r.url,
    tabId: 7,
    type: 'xmlhttprequest',
    frameId: 0,
    statusCode: r.status,
    initiator: 'https://edition.cnn.com',
    documentUrl: url,
    responseHeaders
  });
}
await sleep(600);

const got = [];
for (const [k, it] of store.get('vf:tab:7') ? [['vf:tab:7', store.get('vf:tab:7')]] : []) void k;
const arr = store.get('vf:tab:7') || [];
const list = Array.isArray(arr) ? arr.filter((i) => !i.stale) : [...(arr.values ? arr.values() : [])];
console.log('\n=== 后台列表最终条目 ===');
for (const it of list) {
  console.log((it.type + '     ').slice(0, 6), String(it.size).padStart(9), (it.url.split('?')[0]).slice(-70));
}
console.log('条数:', list.length);

const paths = new Set(list.map((i) => new URL(i.url).pathname));
console.log('去重后的路径数:', paths.size);
