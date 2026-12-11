/**
 * _dev/test-popup.mjs — 视频源列表渲染测试
 * 用最小 DOM 桩把 popup.js 真跑起来，验证：
 *   1. 同一视频的多档变体合并成一张卡片
 *   2. JSON 之类的非媒体直链不出现
 *   3. 时长不足一分钟不会显示成「0 分钟」
 *   4. 26 条原始条目收敛到少数几张卡片
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label + (extra ? '  ' + extra : ''));
  } else {
    fail++;
    console.log('  ✗ ' + label + (extra ? '  ' + extra : ''));
  }
}

/* ---------- 最小 DOM ---------- */
const SHELL = { '.topbar': 49, '.tabs': 53, '.foot': 37 };
const nodes = new Map();
const sent = [];
const dl = { opened: [], shown: [], folders: 0, failOpen: false };

function makeEl(tag) {
  const e = {
    tagName: tag,
    className: '',
    id: '',
    textContent: '',
    value: '',
    title: '',
    hidden: false,
    style: {},
    dataset: {},
    scrollHeight: 0,
    offsetHeight: 0,
    children: [],
    classList: {
      _s: new Set(),
      add(c) { this._s.add(c); },
      remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); },
      toggle(c, on) {
        if (on === undefined) { this._s.has(c) ? this._s.delete(c) : this._s.add(c); }
        else if (on) this._s.add(c);
        else this._s.delete(c);
      }
    },
    appendChild(c) { this.children.push(c); return c; },
    _ls: {},
    addEventListener(type, fn) {
      (this._ls[type] = this._ls[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const a = this._ls[type];
      if (a) this._ls[type] = a.filter((x) => x !== fn);
    },
    async dispatch(type, ev) {
      const a = this._ls[type] || [];
      for (const fn of a) await fn(ev || { type, target: this });
    },
    setAttribute() {},
    remove() {},
    querySelectorAll() { return []; }
  };
  let _text = '';
  Object.defineProperty(e, 'textContent', {
    get() { return _text; },
    set(v) {
      _text = String(v == null ? '' : v);
      if (_text === '') e.children.length = 0;
    }
  });
  return e;
}

function idEl(id) {
  if (!nodes.has(id)) {
    const e = makeEl('div');
    e.id = id;
    nodes.set(id, e);
  }
  return nodes.get(id);
}

function textOf(n) {
  if (!n) return '';
  let s = n.textContent || '';
  for (const c of n.children || []) s += ' ' + textOf(c);
  return s.trim();
}

const ctx = {
  console,
  setTimeout,
  clearTimeout,
  Date,
  Math,
  JSON,
  Map,
  Set,
  Promise,
  Object,
  String,
  Number,
  Array,
  RegExp,
  Error,
  URL,
  ArrayBuffer,
  Uint8Array,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  document: {
    getElementById: idEl,
    createElement: makeEl,
    querySelectorAll: () => [],
    querySelector(sel) {
      // fitView() 只需要两类选择器：当前可见的视图、以及顶栏/标签栏/页脚
      if (sel === 'main.view:not([hidden])') {
        for (const id of ['view-sources', 'view-tasks', 'view-diag']) {
          const n = nodes.get(id);
          if (n && !n.hidden) return n;
        }
        return null;
      }
      if (SHELL[sel] != null) return { offsetHeight: SHELL[sel] };
      return null;
    },
    body: makeEl('body')
  },
  navigator: { language: 'zh-CN', languages: ['zh-CN'], clipboard: { writeText() {} } },
  chrome: {
    tabs: {
      query: async () => [{ id: 42, url: 'https://x.com/axoo_o/status/2112363173596783023' }]
    },
    runtime: {
      sendMessage: async (m) => {
        sent.push(m);
        if (m.type === 'list') return { ok: true, items: [], tasks: [], diag: { hooked: true, hooks: [], net: {}, ignored: [] } };
        return { ok: true };
      },
      onMessage: { addListener() {} }
    },
    downloads: {
      showDefaultFolder() { dl.folders++; },
      show(id) { dl.shown.push(id); },
      // 真实接口走 callback + chrome.runtime.lastError，桩按同一套写法
      open(id, cb) {
        if (dl.failOpen) ctx.chrome.runtime.lastError = { message: 'File not found' };
        else dl.opened.push(id);
        try { if (cb) cb(); } finally { delete ctx.chrome.runtime.lastError; }
      }
    }
  }
};
ctx.innerHeight = 600;
ctx.window = ctx;
ctx.globalThis = ctx;
vm.createContext(ctx);

// 文案表：popup.js 里所有界面文字都走 VFI18N
vm.runInContext(readFileSync(new URL('../lib/i18n.js', import.meta.url), 'utf8'), ctx);
vm.runInContext(readFileSync(new URL('../popup/popup.js', import.meta.url), 'utf8'), ctx);

/* ---------- 构造 26 条真实形态的条目 ---------- */
const VID = '2112363173596783023';
const HLS = `https://video.twimg.com/amplify_video/${VID}/pl/aBcDeF.m3u8?tag=16`;
const mp4 = (res) => `https://video.twimg.com/amplify_video/${VID}/vid/avc1/${res}/aBcDeF.mp4?tag=16`;

const now = Date.now();
const items = [
  { id: '1', url: HLS, type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 2481, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now },
  { id: '2', url: mp4('1920x1080'), type: 'file', mime: 'video/mp4', size: 8200000, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 10 },
  { id: '3', url: mp4('1280x720'), type: 'file', mime: 'video/mp4', size: 4200000, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 20 },
  { id: '4', url: mp4('640x360'), type: 'file', mime: 'video/mp4', size: 1100000, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 30 },
  { id: '5', url: mp4('480x270'), type: 'file', mime: 'video/mp4', size: 620000, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 40 },
  { id: '6', url: mp4('320x180'), type: 'file', mime: 'video/mp4', size: 280000, title: 'axoo on X', pageUrl: '', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 50 },
  // 噪音：JSON 接口、图片、网页
  { id: '7', url: 'https://x.com/i/api/graphql/abc/TweetResultByRestId', type: 'file', mime: 'application/json', size: 180000, title: 'axoo on X', host: 'x.com', frameId: 0, from: 'page', ts: now - 5 },
  { id: '8', url: 'https://abs.twimg.com/responsive-web/client-web/main.js', type: 'file', mime: 'application/javascript', size: 900000, title: 'axoo on X', host: 'abs.twimg.com', frameId: 0, from: 'page', ts: now - 6 },
  { id: '9', url: 'https://pbs.twimg.com/media/abc.jpg', type: 'file', mime: 'image/jpeg', size: 120000, title: 'axoo on X', host: 'pbs.twimg.com', frameId: 0, from: 'network', ts: now - 7 },
  // 另一条推文的视频（时间线预加载）
  { id: '10', url: 'https://video.twimg.com/amplify_video/2112000000000000001/pl/zzz.m3u8?tag=16', type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 1900, title: 'axoo on X', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 600 },
  { id: '11', url: 'https://video.twimg.com/amplify_video/2112000000000000001/vid/avc1/1280x720/zzz.mp4?tag=16', type: 'file', mime: 'video/mp4', size: 3000000, title: 'axoo on X', host: 'video.twimg.com', frameId: 0, from: 'api', ts: now - 610 },
  // 录制流
  { id: '12', url: 'blob:https://x.com/8f3a-1111', type: 'blob', mime: 'video/mp4;codecs="avc1.64001f,mp4a.40.2"', recId: 'r1', title: 'axoo on X', host: 'x.com', frameId: 0, from: 'mse', ts: now - 2 }
];

vm.runInContext('items = ' + JSON.stringify(items), ctx);
vm.runInContext(`probeCache.set(${JSON.stringify(HLS)}, {
  ok: true, type: 'master', live: false,
  variants: [
    { index: 0, label: '1920x1080', bandwidth: 2176000, resolution: '1920x1080' },
    { index: 1, label: '1280x720', bandwidth: 832000, resolution: '1280x720' },
    { index: 2, label: '640x360', bandwidth: 288000, resolution: '640x360' }
  ]
})`, ctx);
vm.runInContext(`probeCache.set('https://video.twimg.com/amplify_video/2112000000000000001/pl/zzz.m3u8?tag=16', {
  ok: true, type: 'master', live: false,
  variants: [{ index: 0, label: '1280x720', bandwidth: 832000, resolution: '1280x720' }]
})`, ctx);

vm.runInContext('renderSources()', ctx);

const cards = nodes.get('src-list').children;
const allText = cards.map(textOf).join(' | ');

console.log('[1] 分组与去噪');
ok(cards.length === 3, '12 条输入收敛为 3 张卡片', '实际 ' + cards.length + ' 张');
ok(!/TweetResultByRestId/.test(allText), 'JSON 接口被过滤');
ok(!/main\.js/.test(allText), '脚本被过滤');
ok(!/abc\.jpg/.test(allText), '图片被过滤');

console.log('\n[2] 同一视频合并');
const first = cards[0];
const firstText = textOf(first);
ok(/video\.twimg\.com/.test(firstText), '首卡是当前推文的视频');
ok(/个清晰度/.test(firstText), '显示清晰度数量', (firstText.match(/\d+ 个清晰度/) || [''])[0]);
const ops = first.children[first.children.length - 1];
const selects = ops.children.filter((c) => c.tagName === 'select');
ok(selects.length === 1, '首卡只有一个清晰度下拉');
ok(selects[0] && selects[0].children.length === 8, '下拉含 3 档 HLS + 5 档直链', selects[0] && String(selects[0].children.length));
ok(selects[0] && /HLS/.test(selects[0].children[0].textContent), '默认选中最高清 HLS', selects[0] && selects[0].children[0].textContent);

console.log('\n[3] 录制流垫底');
ok(/BLOB/.test(textOf(cards[cards.length - 1])), '最后一张是 BLOB');

console.log('\n[4] 时长格式');
vm.runInContext(`probeCache.set('https://v.example.com/hls/9999999900001/index.m3u8', { ok: true, type: 'media', live: false, duration: 17, segments: 6 })`, ctx);
vm.runInContext(`items = [{ id: 'x', url: 'https://v.example.com/hls/9999999900001/index.m3u8', type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 500, title: '短片段', host: 'v.example.com', frameId: 0, from: 'network', ts: Date.now() }]`, ctx);
vm.runInContext('renderSources()', ctx);
const shortText = textOf(nodes.get('src-list').children[0]);
ok(/17 秒/.test(shortText), '短时长显示为秒', shortText);
ok(!/0 分钟/.test(shortText), '不再出现「0 分钟」');

/* ---------- 5. 清晰度选择必须与实际下载档位一致 ---------- */
console.log('\n[5] 下拉切换到实际下载档位');
{
  const M = 'https://missav.example/hls/siro-5711/master.m3u8';
  const V = [
    { h: 2160, uri: 'https://cdn.example/siro-5711/2160p/index.m3u8' },
    { h: 1080, uri: 'https://cdn.example/siro-5711/1080p/index.m3u8' },
    { h: 720, uri: 'https://cdn.example/siro-5711/720p/index.m3u8' },
    { h: 480, uri: 'https://cdn.example/siro-5711/480p/index.m3u8' }
  ];
  // 引擎真实返回形态：resolution 是对象
  const variants = V.map((v, i) => ({
    index: i,
    label: '1920x' + v.h + ' · 2000kbps',
    bandwidth: 2000000,
    resolution: { width: 1920, height: v.h },
    uri: v.uri
  }));

  vm.runInContext(`probeCache.set(${JSON.stringify(M)}, ${JSON.stringify({
    ok: true, type: 'master', live: false, variants
  })})`, ctx);
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'm1', url: M, type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 400, title: 'siro-5711', host: 'missav.example', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);

  const card = nodes.get('src-list').children[0];
  const opsBox = card.children[card.children.length - 1];
  const sel = opsBox.children.find((c) => c.tagName === 'select');
  const btn = opsBox.children.find((c) => c.tagName === 'button');
  ok(!!sel && !!btn, '拿到下拉与按钮');
  ok(sel.children.length === 4, '4 档清晰度', String(sel.children.length));
  ok(sel.children[0].textContent.indexOf('2160') >= 0, '首项是最高档', sel.children[0].textContent);

  function lastStart() {
    const a = sent.filter((m) => m.type === 'start');
    return a[a.length - 1];
  }

  // 场景 A：改选 720p 后直接点下载（不触发重渲染）
  sel.value = '1';           // 选项 1 = 1080p
  await sel.dispatch('change');
  sel.value = '2';           // 选项 2 = 720p
  await sel.dispatch('change');
  await btn.dispatch('click');
  const a = lastStart();
  ok(a && a.variant === 2, '选 720p 时 variant=2', a ? String(a.variant) : 'null');
  ok(a && a.variantUri === V[2].uri, '同时带上 720p 的 URI', a && a.variantUri);

  // 场景 B：再改回 1080p 后点下载（模拟用户来回切换）
  sel.value = '1';
  await sel.dispatch('change');
  await btn.dispatch('click');
  const b = lastStart();
  ok(b && b.variant === 1, '改回 1080p 时 variant=1', b ? String(b.variant) : 'null');
  ok(b && b.variantUri === V[1].uri, '同时带上 1080p 的 URI', b && b.variantUri);

  // 场景 C：重渲染后仍保持用户选择
  // reload() 在测试里拿到空列表会把 items 清掉，这里补回条目再渲染
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'm1', url: M, type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 400, title: 'siro-5711', host: 'missav.example', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const card2 = nodes.get('src-list').children[0];
  const ops2 = card2.children[card2.children.length - 1];
  const sel2 = ops2.children.find((c) => c.tagName === 'select');
  const btn2 = ops2.children.find((c) => c.tagName === 'button');
  ok(sel2 && String(sel2.value) === '1', '重渲染后仍停在 1080p', sel2 && String(sel2.value));
  await btn2.dispatch('click');
  const c2 = lastStart();
  ok(c2 && c2.variant === 1, '重渲染后点击仍是 1080p', c2 ? String(c2.variant) : 'null');
}

/* ---------- 6. 同一分辨率多套编码只留一项（Reddit：720p 同时给 avc/vp9）---------- */
console.log('\n[6] 重复分辨率去重');
{
  const M = 'https://v.redd.it/d36t7r0slpwh1/HLSPlaylist.m3u8';
  const AVC = 'https://v.redd.it/d36t7r0slpwh1/CMAF_720.m3u8';
  const VP9 = 'https://v.redd.it/d36t7r0slpwh1/CMAF_VP9_720.m3u8';
  const LOW = 'https://v.redd.it/d36t7r0slpwh1/CMAF_220.m3u8';
  const variants = [
    { index: 0, label: '720x720 · 2606kbps', bandwidth: 2606147, codecs: 'avc1.4d401f,mp4a.40.2', resolution: { width: 720, height: 720 }, uri: AVC },
    { index: 1, label: '720x720 · 1613kbps', bandwidth: 1612888, codecs: 'vp09.00.30.08.01.01.01.01.00,mp4a.40.2', resolution: { width: 720, height: 720 }, uri: VP9 },
    { index: 2, label: '220x220 · 318kbps', bandwidth: 317670, codecs: 'avc1.4d401e,mp4a.40.2', resolution: { width: 220, height: 220 }, uri: LOW }
  ];
  vm.runInContext(`probeCache.set(${JSON.stringify(M)}, ${JSON.stringify({ ok: true, type: 'master', live: false, variants })})`, ctx);
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'r1', url: M, type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 900, title: 'reddit clip', host: 'v.redd.it', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);

  const card = nodes.get('src-list').children[0];
  const opsBox = card.children[card.children.length - 1];
  const sel = opsBox.children.find((c) => c.tagName === 'select');
  const btn = opsBox.children.find((c) => c.tagName === 'button');
  ok(sel && sel.children.length === 2, '3 个变体收敛为 2 档', sel && String(sel.children.length));

  sel.value = '0';
  await sel.dispatch('change');
  await btn.dispatch('click');
  const a = sent.filter((m) => m.type === 'start').pop();
  ok(a && a.variantUri === AVC, '720p 选中 H.264 那一路', a && a.variantUri);
  ok(a && a.variant === 0, '索引跟着对上', a ? String(a.variant) : 'null');
}

/* ---------- 7. 纯音频源（Reddit 的 CMAF_AUDIO_*.mp4/m3u8）单独收起 ---------- */
console.log('\n[7] 纯音频源不进视频列表');
{
  const VID = 'https://v.redd.it/d36t7r0slpwh1';
  const M = VID + '/HLSPlaylist.m3u8';
  vm.runInContext(`probeCache.set(${JSON.stringify(M)}, ${JSON.stringify({
    ok: true, type: 'master', live: false,
    variants: [
      { index: 0, label: '720x720 · 2606kbps', bandwidth: 2606147, codecs: 'avc1.4d401f,mp4a.40.2', resolution: { width: 720, height: 720 }, uri: VID + '/CMAF_720.m3u8' },
      { index: 1, label: '220x220 · 318kbps', bandwidth: 317670, codecs: 'avc1.4d401e,mp4a.40.2', resolution: { width: 220, height: 220 }, uri: VID + '/CMAF_220.m3u8' }
    ]
  })})`, ctx);

  const mk = (id, url, type, mime) => ({
    id, url, type, mime, size: 1000, title: 'reddit clip', host: 'v.redd.it', frameId: 0, from: 'network', ts: Date.now()
  });
  vm.runInContext(`items = ${JSON.stringify([
    mk('v1', M, 'hls', 'application/x-mpegurl'),
    mk('a1', VID + '/CMAF_AUDIO_64.mp4', 'file', 'video/mp4'),
    mk('a2', VID + '/CMAF_AUDIO_128.mp4', 'file', 'video/mp4'),
    mk('a3', VID + '/CMAF_AUDIO_128.m3u8', 'hls', 'application/x-mpegurl'),
    mk('a4', VID + '/CMAF_VIDEO_ONLY_AUDIO_TRACK.mp4', 'file', 'video/mp4')
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);

  const list = nodes.get('src-list');
  ok(list.children.length === 3, '2 张视频卡 + 折叠区', String(list.children.length));
  ok(/HLS/.test(textOf(list.children[0])), '首块是视频源');

  const more = list.children[2];
  const btn = more.children.find((c) => c.tagName === 'button');
  const box = more.children.find((c) => c.className === 'audio-list');
  ok(/另有 3 个纯音频源/.test(textOf(btn)), '折叠区提示 3 个纯音频源', textOf(btn));
  ok(box && box.hidden === true, '默认收起');
  ok(!/CMAF_AUDIO/.test(textOf(list.children[0])), '视频卡里不出现音轨地址');

  await btn.dispatch('click');
  ok(box.hidden === false, '点击后展开');
  ok(/下载音频/.test(textOf(box)), '展开后按钮为「下载音频」');
  ok((box.children || []).length === 3, '3 张音频卡片', String(box.children.length));
  ok(/仅声音/.test(textOf(box)), '标出「仅声音 · 无画面」');

  // 名字里同时有 audio 与 video 的仍按视频处理
  ok(/CMAF_VIDEO_ONLY_AUDIO_TRACK|HLS/.test(textOf(list.children[0])), '含 video 字样的不误判为音轨');
}

/* ---------- 7b. 清单以 audio/x-mpegurl 返回：视频不能被塞进音轨区 ---------- */
console.log('\n[7b] audio/x-mpegurl 的清单不能被当成纯音轨');
{
  const HOST = 'https://c.surrit.com/9c01dab6-d720-491f-ad7a-ed7d909db8d5';
  const M = HOST + '/playlist.m3u8';
  vm.runInContext(`probeCache.set(${JSON.stringify(M)}, ${JSON.stringify({
    ok: true, type: 'master', live: false, duration: 5400,
    variants: [
      { index: 0, label: '1920x1080 · 7666kbps', bandwidth: 7666472, codecs: 'avc1.640028,mp4a.40.2', resolution: { width: 1920, height: 1080 }, uri: HOST + '/1080p/video.m3u8', duration: 5400 },
      { index: 1, label: '1280x720 · 4181kbps', bandwidth: 4181438, codecs: 'avc1.64001f,mp4a.40.2', resolution: { width: 1280, height: 720 }, uri: HOST + '/720p/video.m3u8', duration: 5400 }
    ]
  })})`, ctx);

  const mk = (id, url, type, mime) => ({
    id, url, type, mime, size: 0, title: 'jqj-007', host: new URL(url).hostname,
    frameId: 0, from: 'page', ts: Date.now()
  });
  vm.runInContext(`items = ${JSON.stringify([
    mk('s1', M, 'hls', 'audio/x-mpegurl'),
    mk('s2', HOST + '/720p/video.m3u8', 'hls', 'audio/x-mpegurl'),
    mk('s3', 'https://cdn.example.com/clips/song.m4a', 'file', 'audio/mp4')
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);

  const list = nodes.get('src-list');
  const first = list.children[0];
  ok(/HLS/.test(textOf(first)), '首块按视频展示', textOf(first).slice(0, 40));
  ok(!/下载音频/.test(textOf(first)), '不给「下载音频」按钮', textOf(first).slice(0, 60));
  ok(!/仅声音/.test(textOf(first)), '不标「仅声音 · 无画面」');
  ok(/1920x1080|1280x720|2 档/.test(textOf(first)), '档位仍可切换', textOf(first).slice(0, 60));
  ok(nodes.get('badge-src').textContent === '1', '视频计数为 1', nodes.get('badge-src').textContent);

  // 同页里的真音轨仍要单独收起
  const more = list.children[list.children.length - 1];
  const btn = more && more.children && more.children.find((c) => c.tagName === 'button');
  ok(btn && /另有 1 个纯音频源/.test(textOf(btn)), '真音轨仍归到折叠区', btn ? textOf(btn) : '(无)');
}

/* ---------- 8. 任务卡的暂停 / 继续 / 保存 ---------- */
console.log('\n[8] 任务卡：暂停 / 继续 / 保存');
{
  const mkTask = (patch) => ({
    id: 'tk', title: '测试视频', status: 'running', progress: 40, received: 4 * 1024 * 1024,
    total: 10 * 1024 * 1024, speed: 1024 * 1024, segmentsDone: 2, segmentsTotal: 5,
    variantLabel: '720p', createdAt: Date.now(), ...patch
  });

  const render = (t) => {
    vm.runInContext('tasks = ' + JSON.stringify([t]), ctx);
    vm.runInContext('renderTasks()', ctx);
    return nodes.get('task-list').children[0];
  };
  const buttons = (card) => {
    const acts = (card.children || []).find((c) => c.className === 'acts');
    return acts ? acts.children.filter((c) => c.tagName === 'button') : [];
  };
  const labels = (card) => buttons(card).map((b) => b.textContent).join('/');
  const findByLabel = (card, s) => buttons(card).find((b) => b.textContent.indexOf(s) >= 0);

  const running = render(mkTask());
  ok(/暂停\/保存\/取消/.test(labels(running)), '运行中：暂停 · 保存 · 取消', labels(running));

  sent.length = 0;
  await findByLabel(running, '暂停').dispatch('click');
  ok(sent.some((m) => m.type === 'pause' && m.taskId === 'tk'), '点暂停发出 pause');

  sent.length = 0;
  await findByLabel(running, '保存').dispatch('click');
  ok(sent.some((m) => m.type === 'save' && m.taskId === 'tk'), '点保存发出 save');

  const paused = render(mkTask({ status: 'paused', progress: 40, speed: 0 }));
  ok(/继续\/保存\/取消/.test(labels(paused)), '暂停中：继续 · 保存 · 取消', labels(paused));
  ok(/已暂停/.test(textOf(paused)), '副标题标出「已暂停」');
  ok(/40%/.test(textOf(paused)), '保留真实进度 40%');

  sent.length = 0;
  await findByLabel(paused, '继续').dispatch('click');
  ok(sent.some((m) => m.type === 'resume' && m.taskId === 'tk'), '点继续发出 resume');

  const saving = render(mkTask({ status: 'saving', speed: 0 }));
  ok(findByLabel(saving, '暂停').disabled && findByLabel(saving, '保存中').disabled,
    '保存中：暂停与保存置灰，避免重复点', labels(saving));
  ok(!findByLabel(saving, '取消').disabled, '保存中仍可取消');
  ok(/正在保存/.test(textOf(saving)), '提示正在保存当前进度');

  const pausing = render(mkTask({ status: 'pausing', speed: 0 }));
  ok(/暂停中…\/保存\/取消/.test(labels(pausing)), '暂停中：按钮显示「暂停中…」', labels(pausing));
  ok(findByLabel(pausing, '暂停中').disabled, '停下来期间暂停按钮不可再点');
  ok(/正在停下来/.test(textOf(pausing)), '副标题说明正在停下来');
  ok(/暂停/.test(textOf(pausing)), '百分比区显示「暂停」而不是进度数字');

  const snapped = render(mkTask({ status: 'paused', progress: 40, speed: 0, snapAt: Date.now(), snapSize: 3387935, snapDownloadId: 7, snapName: 'VideoFetch/测试视频（截至40%）.mp4' }));
  ok(/继续\/保存\/打开快照\/取消/.test(labels(snapped)), '存过快照：多一个「打开快照」', labels(snapped));
  ok(/快照 3.2/.test(textOf(snapped)), '副标题显示快照体积', textOf(snapped));

  dl.opened.length = 0;
  await findByLabel(snapped, '打开快照').dispatch('click');
  ok(dl.opened.indexOf(7) >= 0, '「打开快照」用系统默认程序打开', JSON.stringify(dl.opened));

  const live = render(mkTask({ status: 'running', live: true, progress: -1 }));
  ok(/暂停/.test(labels(live)) && !/保存/.test(labels(live).replace('停止并保存', '')),
    '直播：只给暂停与「停止并保存」', labels(live));

  const blob = render(mkTask({ status: 'running', kind: 'blob', progress: -1 }));
  ok(!/暂停/.test(labels(blob)), '录制任务不提供暂停', labels(blob));
  ok(/停止并保存/.test(labels(blob)), '录制任务只有停止并保存');

  const partial = render({
    id: 'tk', title: '中途保存', status: 'done', progress: 40, fileSize: 4.8 * 1024 * 1024,
    hasAudio: true, partial: true, outputExt: 'mp4'
  });
  ok(/截至 40%/.test(textOf(partial)), '完成后标出「截至 40%」', textOf(partial));
  ok(/已保存/.test(textOf(partial)), '右侧写已保存');
  ok(/含音轨/.test(textOf(partial)), '读到音轨时标一句「含音轨」', textOf(partial));

  // 读不到音轨 ≠ 没有声音：卡片上不能出现任何否定判断
  const noFlag = render({
    id: 'tk', title: '读不到音轨', status: 'done', progress: 100, fileSize: 4.8 * 1024 * 1024, outputExt: 'mp4'
  });
  ok(!/无音轨/.test(textOf(noFlag)), '读不到音轨时不写「无音轨」', textOf(noFlag));
  ok(!/含音轨/.test(textOf(noFlag)), '读不到音轨时也不写「含音轨」', textOf(noFlag));

  /* ---- 失败卡上的「重试」 ---- */
  const failed = render(mkTask({ status: 'error', progress: 12, speed: 0, error: '该 m3u8 没有可用清晰度' }));
  ok(/重试/.test(labels(failed)), '失败卡带「重试」按钮', labels(failed));
  ok(!/打开文件|打开所在文件夹/.test(labels(failed)), '失败卡不给「打开」类按钮', labels(failed));
  ok(/没有可用清晰度/.test(textOf(failed)), '失败原因照原样显示');

  sent.length = 0;
  await findByLabel(failed, '重试').dispatch('click');
  ok(sent.some((m) => m.type === 'retry' && m.taskId === 'tk'), '点重试发出 retry，沿用原任务 id');

  const inter = render(mkTask({ status: 'interrupted', speed: 0, error: '后台已重启，断点丢失' }));
  ok(/重试/.test(labels(inter)), '中断（后台重启）的任务同样能重试', labels(inter));

  // 断点还在：副标题要说明「已存多少」，让用户知道重试不是从头再来
  const kept = render(
    mkTask({ status: 'error', progress: 47, received: 5.9 * 1048576, error: '网络中断', keepBytes: 5.9 * 1048576 })
  );
  ok(/已存/.test(textOf(kept)), '断点还在时标出已存多少', textOf(kept));
  ok(/5\.9 MB/.test(textOf(kept)), '标的是真实体积', textOf(kept));
  ok(/断点/.test(findByLabel(kept, '重试').title || ''), '断点还在时按钮提示「接着下」', findByLabel(kept, '重试').title);
  const noKeep = render(mkTask({ status: 'error', error: '网络中断' }));
  ok(!/已存/.test(textOf(noKeep)), '没有断点时不写这句', textOf(noKeep));

  // 重试被拒（任务其实还在跑）要有提示，不能点了没反应
  const origSend3 = ctx.chrome.runtime.sendMessage;
  ctx.chrome.runtime.sendMessage = async (m) => {
    sent.push(m);
    if (m.type === 'retry') return { ok: false, error: '任务尚未结束' };
    if (m.type === 'list') return { ok: true, items: [], tasks: [], diag: { hooked: true, hooks: [], net: {}, ignored: [] } };
    return { ok: true };
  };
  const rejected = render(mkTask({ status: 'error', error: '网络中断' }));
  await findByLabel(rejected, '重试').dispatch('click');
  ok(/任务尚未结束/.test(nodes.get('toast').textContent), '重试被拒时说明原因', nodes.get('toast').textContent);
  ctx.chrome.runtime.sendMessage = origSend3;
}

/* ---------- 8b. 页脚总速度 ---------- */
console.log('\n[8b] 页脚总速度：所有正在下载的任务之和');
{
  const foot = () => nodes.get('foot-info').textContent;
  const mkT = (id, status, speed) => ({
    id, title: id, status, speed, progress: 10, received: 1024, total: 10 * 1048576, createdAt: Date.now()
  });
  const renderAll = (arr) => {
    vm.runInContext('tasks = ' + JSON.stringify(arr), ctx);
    vm.runInContext('renderTasks()', ctx);
    return foot();
  };

  const two = renderAll([mkT('a', 'running', 1048576), mkT('b', 'running', 2 * 1048576)]);
  ok(/3\.0 MB\/s/.test(two), '两条在下载的速率相加', two);

  const withPaused = renderAll([mkT('a', 'running', 1048576), mkT('b', 'paused', 5 * 1048576)]);
  ok(/1\.0 MB\/s/.test(withPaused) && !/6\.0 MB/.test(withPaused), '暂停的任务不计入', withPaused);

  const three = renderAll([
    mkT('a', 'running', 1048576), mkT('b', 'running', 1048576), mkT('c', 'running', 1048576)
  ]);
  ok(/3\.0 MB\/s/.test(three), '三条累加，不只看第一条', three);

  const idle = renderAll([mkT('a', 'running', 0), mkT('b', 'running', 0)]);
  ok(!/\/s/.test(idle), '都没有速率时不说总速度', idle);

  const queued = renderAll([mkT('a', 'queued', 3 * 1048576), mkT('b', 'running', 1048576)]);
  ok(/1\.0 MB\/s/.test(queued) && !/4\.0 MB/.test(queued), '排队中的残留速率不计入', queued);
}

/* ---------- 9. 存进自定义文件夹的任务卡 ---------- */
console.log('\n[9] 自定义文件夹：不给「打开文件夹」（浏览器打不开那个目录）');
{
  const mkTask = (patch) => ({
    id: 'tk', title: 'clip', status: 'done', progress: 100, fileSize: 5 * 1024 * 1024,
    hasAudio: true, outputExt: 'mp4', ...patch
  });
  const render = (t) => {
    vm.runInContext('tasks = ' + JSON.stringify([t]), ctx);
    vm.runInContext('renderTasks()', ctx);
    return nodes.get('task-list').children[0];
  };
  const buttons = (card) => {
    const acts = (card.children || []).find((c) => c.className === 'acts') || { children: [] };
    return acts.children.filter((c) => c.tagName === 'button');
  };

  const dirTask = render(mkTask({ savedTo: 'dir', dirName: 'Videos' }));
  ok(buttons(dirTask).length === 0, '自定义目录：不给打开按钮', String(buttons(dirTask).length));
  ok(/Videos/.test(textOf(dirTask)), '卡片上标出目录名', textOf(dirTask));

  const dlTask = render(mkTask({ savedTo: 'downloads', downloadId: 9 }));
  ok(buttons(dlTask).length === 2, '下载目录：打开文件 + 打开所在文件夹', String(buttons(dlTask).length));
  ok(/打开文件/.test(textOf(dlTask)), '按钮文案正确', textOf(dlTask));

  const btnOf = (card, label) => buttons(card).find((b) => b.textContent === label);
  dl.opened.length = 0;
  dl.shown.length = 0;
  await btnOf(dlTask, '打开文件').dispatch('click');
  ok(dl.opened.indexOf(9) >= 0, '点「打开文件」交给系统默认程序', JSON.stringify(dl.opened));
  await btnOf(dlTask, '打开所在文件夹').dispatch('click');
  ok(dl.shown.indexOf(9) >= 0, '点「打开所在文件夹」仍在文件夹中定位', JSON.stringify(dl.shown));

  // 文件被移走或删掉时 downloads.open 会报错，此时退回定位并说明
  dl.opened.length = 0;
  dl.shown.length = 0;
  dl.failOpen = true;
  await btnOf(dlTask, '打开文件').dispatch('click');
  // 桩里的 getElementById 永远返回元素，toast 走 nodes 取
  const toastEl = nodes.get('toast');
  ok(dl.shown.indexOf(9) >= 0, '打不开时退回「在文件夹中显示」', JSON.stringify(dl.shown));
  ok(toastEl && /下载列表/.test(toastEl.textContent), '并提示文件已不在原位置', toastEl ? toastEl.textContent : '无提示');
  dl.failOpen = false;

  const noId = render(mkTask({ savedTo: 'downloads' }));
  ok(buttons(noId).length === 1 && /打开所在文件夹/.test(textOf(noId)),
    '没有 downloadId 时只给「打开所在文件夹」', String(buttons(noId).length));

  // 回退时（自定义目录不可用）要说明存到哪儿了
  const fellBack = render(mkTask({ savedTo: 'downloads', downloadId: 9, saveWarn: 'no-perm' }));
  ok(/已改存到浏览器下载文件夹/.test(textOf(fellBack)), '回退到下载目录时说明原因', textOf(fellBack));

  const snapDir = render(mkTask({
    status: 'paused', progress: 40, snapAt: Date.now(), snapSize: 2 * 1024 * 1024,
    snapSavedTo: 'dir', snapDirName: 'Videos'
  }));
  ok(!/打开快照/.test(textOf(snapDir)), '自定义目录的快照也没有「打开快照」');
}

/* ---------- 10. 英文界面 ---------- */
console.log('\n[10] 切到英文：同一份数据渲染出英文');
{
  vm.runInContext("VFI18N.setLang('en')", ctx);
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'e1', url: 'https://v.example.com/hls/9999999900002/index.m3u8', type: 'hls', mime: 'application/x-mpegurl', size: 500, title: 'clip', host: 'v.example.com', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext(`probeCache.set('https://v.example.com/hls/9999999900002/index.m3u8', { ok: true, type: 'master', live: false, duration: 17, segments: 6, variants: [
    { index: 0, label: '1920x1080', resolution: '1920x1080' },
    { index: 1, label: '1280x720', resolution: '1280x720' }
  ]})`, ctx);
  vm.runInContext('renderSources()', ctx);
  const srcText = textOf(nodes.get('src-list').children[0]);
  ok(/2 qualities/.test(srcText), '清晰度数量用英文', srcText);
  ok(/17 sec/.test(srcText), '时长用英文单位', srcText);
  ok(!/个清晰度|秒/.test(srcText), '不再出现中文文案', srcText);

  vm.runInContext("tasks = [{ id: 'en1', title: 'clip', status: 'paused', progress: 40, speed: 0, snapAt: Date.now(), snapSize: 1048576 }]", ctx);
  vm.runInContext('renderTasks()', ctx);
  const taskText = textOf(nodes.get('task-list').children[0]);
  ok(/Paused/.test(taskText), '任务卡状态用英文', taskText);
  ok(/Resume/.test(taskText) && /Save/.test(taskText), '按钮用英文');

  // 引擎抛出来的中文错误也要翻成英文
  vm.runInContext("tasks = [{ id: 'en2', title: 'clip', status: 'error', error: '该 m3u8 没有可用清晰度' }]", ctx);
  vm.runInContext('renderTasks()', ctx);
  ok(/no usable quality level/.test(textOf(nodes.get('task-list').children[0])), '引擎错误文案翻译');

  vm.runInContext("VFI18N.setLang('zh')", ctx);
  vm.runInContext('renderTasks()', ctx);
  ok(/没有可用清晰度/.test(textOf(nodes.get('task-list').children[0])), '切回中文仍原样保留');
}

/* ---------- 11. 重复源的区分参数 ---------- */
console.log('\n[11] 重复源的区分参数');
{
  // 同名同主机的两路直链，大小不同：应显示各自体积与路径尾段
  const A = 'https://cdn.example/video/8800012345/full.mp4';
  const B = 'https://cdn.example/video/8800098765/trailer.mp4';
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'a', url: A, type: 'file', mime: 'video/mp4', size: 52428800, title: '同名的视频', host: 'cdn.example', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'b', url: B, type: 'file', mime: 'video/mp4', size: 1048576, title: '同名的视频', host: 'cdn.example', frameId: 0, from: 'network', ts: Date.now() - 100 }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const dup = nodes.get('src-list').children;
  ok(dup.length === 2, '两条同源直链各自成卡', String(dup.length));
  ok(/50\.0 MB/.test(textOf(dup[0])) && /1\.0 MB/.test(textOf(dup[1])), '直链卡片显示各自大小');
  ok(/full\.mp4/.test(textOf(dup[0])) && /trailer\.mp4/.test(textOf(dup[1])), '同名卡片补路径尾段');

  // 唯一标题的卡片不显示路径尾段
  vm.runInContext(`items = ${JSON.stringify([
    { id: 's', url: 'https://cdn.example/only/unique-name.mp4', type: 'file', mime: 'video/mp4', size: 2048, title: '独一无二的标题', host: 'cdn.example', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);
  ok(!/unique-name\.mp4/.test(textOf(nodes.get('src-list').children[0])), '不重名时不加尾段');

  // HLS master：下拉带编码器与估算体积，卡片 meta 带 ≈ 体积
  const M2 = 'https://cdn.example/hls/8800099999/master.m3u8';
  vm.runInContext(`probeCache.set(${JSON.stringify(M2)}, {
    ok: true, type: 'master', live: false, duration: 600,
    variants: [
      { index: 0, label: '1920x1080', bandwidth: 2176000, resolution: '1920x1080', codecs: 'avc1.640028,mp4a.40.2', uri: 'https://cdn.example/hls/8800099999/1080.m3u8' },
      { index: 1, label: '1280x720', bandwidth: 832000, resolution: '1280x720', codecs: 'hvc1.1.6.L93.B0', uri: 'https://cdn.example/hls/8800099999/720.m3u8' }
    ]
  })`, ctx);
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'c', url: M2, type: 'hls', mime: 'application/vnd.apple.mpegurl', size: 500, title: '码率测试', host: 'cdn.example', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const hlsCard = nodes.get('src-list').children[0];
  const hlsOps = hlsCard.children[hlsCard.children.length - 1];
  const hlsSel = hlsOps.children.find((c) => c.tagName === 'select');
  const o0 = hlsSel.children[0].textContent;
  const o1 = hlsSel.children[1].textContent;
  ok(/H\.264/.test(o0), '下拉档位带编码器名', o0);
  ok(/HEVC/.test(o1), 'HEVC 档位同样标注', o1);
  ok(/≈155\.6 MB/.test(o0), '档位带按时长×码率的估算体积', o0);
  ok(/≈155\.6 MB/.test(textOf(hlsCard)), '卡片 meta 显示 ≈ 体积', textOf(hlsCard));
  ok(!/≈/.test(textOf(nodes.get('src-list').children[0]).split('≈155.6 MB')[0].split('已录')), '前缀 ≈ 只用于估算值');

  // 换档位后 meta 的估算体积跟着变：720p → 600×832000/8 = 62400000 B = 59.5 MB
  hlsSel.value = '1';
  await hlsSel.dispatch('change');
  ok(/≈59\.5 MB/.test(textOf(hlsCard)), '切换档位后估算体积随码率更新', textOf(hlsCard));
}

/* ---------- 12. 无大小的直链自动探测补齐 ---------- */
console.log('\n[12] 无大小的直链自动探测补齐');
{
  const origSend = ctx.chrome.runtime.sendMessage;
  ctx.chrome.runtime.sendMessage = async (m) => {
    sent.push(m);
    if (m && m.type === 'probe-size') return { ok: true, size: 6200000 };
    return origSend(m);
  };
  // 微博形态：同一视频两档码率，标题相同，content-length 都没给
  const NB = 'https://f.video.weibocdn.com/002AAA/N601041200pwTf0E010.mp4?label=mp4_ld&ssig=AAA';
  const WB = 'https://f.video.weibocdn.com/002AAA/g001041200GAvd0E010.mp4?label=mp4_hd&ssig=BBB';
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'n1', url: NB, type: 'file', mime: 'video/mp4', size: 0, title: '同名视频', host: 'f.video.weibocdn.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'n2', url: WB, type: 'file', mime: 'video/mp4', size: 0, title: '同名视频', host: 'f.video.weibocdn.com', frameId: 0, from: 'network', ts: Date.now() - 100 }
  ])}`, ctx);
  vm.runInContext('renderSources(); queueSizeProbes()', ctx);
  await new Promise((r) => setTimeout(r, 40));
  const cs = nodes.get('src-list').children;
  ok(cs.length === 2, '两条路径不同的直链各自成卡', String(cs.length));
  const ps = sent.filter((m) => m.type === 'probe-size');
  ok(ps.length === 2, '两条都发起了大小探测', String(ps.length));
  ok(ps.every((m) => m.tabId === 42), '探测带上了标签页 id');
  const t0 = textOf(cs[0]);
  const t1 = textOf(cs[1]);
  ok(/5\.9 MB/.test(t0) && /5\.9 MB/.test(t1), '探测结果补成卡片大小（两卡同探同值）');
  ok(/pwTf0E010\.mp4/.test(t0) && /GAvd0E010\.mp4/.test(t1), '同名卡片仍以路径尾段区分');
  // 已有可信大小（≥24KB）的条目不再探测
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'k1', url: 'https://cdn.example/has/size.mp4', type: 'file', mime: 'video/mp4', size: 1048576, title: '有大小', host: 'cdn.example', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  const before = sent.filter((m) => m.type === 'probe-size').length;
  vm.runInContext('renderSources(); queueSizeProbes()', ctx);
  await new Promise((r) => setTimeout(r, 20));
  ok(sent.filter((m) => m.type === 'probe-size').length === before, '已有大小的条目不重复探测');

  // 上次探测被错误体骗进来的可疑小值（552 B）视为无值，重探并用新值顶掉
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'k2', url: 'https://f.video.weibocdn.com/002AAA/N601041200pwTf0E010.mp4?ssig=AAA', type: 'file', mime: 'video/mp4', size: 552, title: '可疑小值', host: 'f.video.weibocdn.com', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  const before2 = sent.filter((m) => m.type === 'probe-size').length;
  vm.runInContext('renderSources(); queueSizeProbes()', ctx);
  await new Promise((r) => setTimeout(r, 30));
  ok(sent.filter((m) => m.type === 'probe-size').length === before2 + 1, '可疑小值触发重新探测');
  ok(!/552 B/.test(textOf(nodes.get('src-list').children[0])), '卡片不再显示 552 B', textOf(nodes.get('src-list').children[0]));
  ctx.chrome.runtime.sendMessage = origSend;
}

/* ---------- 13. 列表高度：三个视图共用一个上限，切标签不跳 ---------- */
console.log('\n[13] 列表高度：三个视图共用一个上限');
{
  const chrome = SHELL['.topbar'] + SHELL['.tabs'] + SHELL['.foot']; // 139
  const cap = 600 - chrome; // 461

  // 纯计算：内容多高就多高，封顶 600 - 外壳
  const calc = (c, need) => vm.runInContext(`listMaxHeight(${c}, ${need})`, ctx);
  ok(cap === 461, '弹窗上限 600 减外壳 139，列表可用 461');
  ok(calc(cap, 900) === 461, '长列表封顶 461', String(calc(cap, 900)));
  ok(calc(cap, 200) === 200, '内容更矮时按内容收，不留空白', String(calc(cap, 200)));
  ok(calc(cap, 0) === 0, '空列表收到 0', String(calc(cap, 0)));
  ok(calc(10, 900) === 120, '可用空间异常小时保底 120，不会算出 0', String(calc(10, 900)));
  // 任务卡高约 114（标题 + 进度条 + 明细 + 按钮），间距 8，列表内边距 20
  ok(cap >= 3 * 114 + 2 * 8 + 20, '461 放得下 3 条任务卡（约 378）', String(cap));

  const box = idEl('view-tasks');
  const src = idEl('view-sources');
  const diag = idEl('view-diag');
  const reset = () => vm.runInContext('wantH = 0; appliedH = -1; winCap = Infinity; lastVh = 0', ctx);
  reset();

  // 视频源 6 条（高 900 → 封顶）、下载任务 3 条（400）、诊断页空
  box.hidden = false;
  src.hidden = true;
  box.scrollHeight = 400;
  src.scrollHeight = 900;
  diag.scrollHeight = 20;

  // 首屏：弹窗还没长开，innerHeight 只是「一条任务」的高度，不能拿它反推上限
  ctx.innerHeight = 240;
  vm.runInContext('fitView()', ctx);
  ok(box.style.maxHeight === '461px', '首屏视口只有 240 也按内容给 461（旧版缩成 120，只看得见一条）', box.style.maxHeight);
  ok(src.style.maxHeight === '461px' && diag.style.maxHeight === '461px', '三个视图一次写齐，切换时没有错高的一帧',
    [box.style.maxHeight, src.style.maxHeight, diag.style.maxHeight].join(' / '));

  // 切到下载任务（内容只有 400）：高度不动，否则窗口当场缩 61px，来回点就是「整页在抖」
  src.hidden = false;
  box.hidden = true;
  vm.runInContext('fitView()', ctx);
  ok(box.style.maxHeight === '461px' && src.style.maxHeight === '461px', '切标签不改变高度：三个视图仍是 461',
    [src.style.maxHeight, box.style.maxHeight].join(' / '));

  // 两条都短（源 300、任务 400）：按高的那个来，仍是同一个值
  src.scrollHeight = 300;
  vm.runInContext('fitView()', ctx);
  ok(src.style.maxHeight === '400px' && box.style.maxHeight === '400px', '都短时取最高的那个，两页仍是同一个值',
    [src.style.maxHeight, box.style.maxHeight].join(' / '));

  // 全部为空（只剩提示语）：收起来
  src.scrollHeight = 100;
  box.scrollHeight = 100;
  diag.scrollHeight = 20;
  vm.runInContext('fitView()', ctx);
  ok(src.style.maxHeight === '100px', '三个视图都空时按提示语的高度收起', src.style.maxHeight);

  // 窗口只有 440：弹窗长不上去，长定之后才收
  src.scrollHeight = 900;
  box.scrollHeight = 900;
  reset();
  ctx.innerHeight = 440;
  vm.runInContext('fitView(); settleFit()', ctx);
  ok(src.style.maxHeight === '301px' && box.style.maxHeight === '301px', '窗口只有 440 时收到 301，文档不溢出',
    [src.style.maxHeight, box.style.maxHeight].join(' / '));
  ok(301 + chrome === 440, '外壳 + 列表刚好等于视口');

  // 收矮之后弹窗自己会发一次 resize：不能借机顶回去，否则界面一直跳
  vm.runInContext('fitView(); onWinResize()', ctx);
  ok(src.style.maxHeight === '301px', '收矮后的 resize 不会把高度顶回去', src.style.maxHeight);

  // 窗口真的变大了要能重新给满
  ctx.innerHeight = 600;
  vm.runInContext('onWinResize()', ctx);
  ok(src.style.maxHeight === '461px', '窗口变大后重新按内容给高', src.style.maxHeight);

  // 两页同一条规则：把两边内容设成一样，落到的上限也一样
  src.scrollHeight = 900;
  box.scrollHeight = 900;
  vm.runInContext('fitView()', ctx);
  ok(src.style.maxHeight === box.style.maxHeight && src.style.maxHeight === '461px', '视频源与下载任务算出同一个上限',
    src.style.maxHeight + ' / ' + box.style.maxHeight);

  // 归位，后面的用例继续按任务页跑
  box.hidden = false;
  src.hidden = true;
  box.scrollHeight = 0;
  src.scrollHeight = 0;
  diag.scrollHeight = 0;
  reset();
}

console.log('\n[14] DASH 分轨：同一 UUID 聚成一张卡，音轨单独标出');
{
  // CNN 的视频页：播放器走 DASH，同一个视频的视频轨与音轨拆在 /v/ 与 /a/ 两个
  // 目录下，各给 6 档 + 1 条；路径里唯一共有的是那串 UUID。不按 UUID 聚类，
  // 一页能摊出七八张一模一样的卡。
  const U = 'https://cf.apac-free.prd.media.cnn.com/global/4c2c76c3-3406-58b6-a802-e80db3f85d34/';
  const mk = (path, size, n) => ({
    id: 'd' + n,
    url: U + path + '?CMCD=bl%3D' + n * 1000 + '%2Cbr%3D459',
    type: 'file',
    mime: 'video/mp4',
    size,
    title: '古代手印的秘密',
    host: 'cf.apac-free.prd.media.cnn.com',
    frameId: 0,
    from: 'network',
    ts: Date.now() - n * 10
  });
  const rows = [
    mk('v/3_385bd6/v1.mp4', 7698439, 1),
    mk('v/3_385bd6/v2.mp4', 6100000, 2),
    mk('v/3_385bd6/v3.mp4', 5200000, 3),
    mk('v/3_385bd6/v4.mp4', 4600000, 4),
    mk('v/3_385bd6/v5.mp4', 4100000, 5),
    mk('v/3_385bd6/v6.mp4', 3754691, 6),
    mk('a/3_6c0cff/a1.mp4', 894620, 7),
    // ld+json 里的完整源（含 AAC），路径里没有 UUID 段，自成一卡
    {
      id: 'full',
      url: 'https://clips-mp4-aka.warnermediacdn.com/cnn/clips/2026-11/2437244-a1892cfe5b4e4c8bb1e0196e4eb665c0/mp4/x-1920x1080_8000k.mp4',
      type: 'file',
      mime: 'video/mp4',
      size: 114193716,
      title: '古代手印的秘密',
      host: 'clips-mp4-aka.warnermediacdn.com',
      frameId: 0,
      from: 'ldjson',
      ts: Date.now()
    }
  ];
  vm.runInContext(`items = ${JSON.stringify(rows)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const cards = nodes.get('src-list').children;
  ok(cards.length === 2, '七条分轨收敛成一张，完整源另成一张', String(cards.length));

  const dashCard = cards.find((c) => textOf(c).indexOf('cf.apac-free') >= 0);
  const fullCard = cards.find((c) => c !== dashCard);
  ok(!!dashCard && !!fullCard, '两张卡分别是 DASH 分轨与完整源');
  ok(/108\.9 MB/.test(textOf(fullCard)), '完整源卡片显示整片体积', textOf(fullCard));

  const ops = dashCard.children[dashCard.children.length - 1];
  const sel = ops.children.find((c) => c.tagName === 'select');
  ok(!!sel && sel.children.length === 7, '分轨卡片的下拉有 7 个选项（6 视频 + 1 音频）',
    sel ? String(sel.children.length) : 'no select');

  const labels = sel ? sel.children.map((o) => o.textContent) : [];
  if (!labels.length) labels.push('');
  ok(labels[0].indexOf('音频') < 0, '第一条是视频轨', labels[0]);
  ok(/音频/.test(labels[labels.length - 1]), '音频轨垫底并标出', labels[labels.length - 1]);
  ok(/873\.7 KB/.test(labels[labels.length - 1]), '音频轨带自己的体积', labels[labels.length - 1]);

  // 换到音频轨：卡片标签跟着变成「音频」，避免用户以为下到的是视频
  if (sel) {
    sel.value = String(sel.children.length - 1);
    await sel.dispatch('change');
  }
  ok(/音频/.test(textOf(dashCard)), '选中音频轨后卡片标签同步', textOf(dashCard));

  // 另一页的两个视频各有自己的 UUID：不能被并成一张
  const V2 = [
    {
      id: 'p1', url: U.replace('4c2c76c3-3406-58b6-a802-e80db3f85d34', '11111111-2222-3333-4444-555555555555') + 'v/1_aaa/v1.mp4',
      type: 'file', mime: 'video/mp4', size: 3000000, title: '视频甲', host: 'cf.apac-free.prd.media.cnn.com', frameId: 0, from: 'network', ts: Date.now()
    },
    {
      id: 'p2', url: U.replace('4c2c76c3-3406-58b6-a802-e80db3f85d34', '99999999-8888-7777-6666-555555555555') + 'v/1_bbb/v1.mp4',
      type: 'file', mime: 'video/mp4', size: 4000000, title: '视频乙', host: 'cf.apac-free.prd.media.cnn.com', frameId: 0, from: 'network', ts: Date.now()
    }
  ];
  vm.runInContext(`items = ${JSON.stringify(V2)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  ok(nodes.get('src-list').children.length === 2, '不同 UUID 的视频各自成卡',
    String(nodes.get('src-list').children.length));

  // ---- 音轨判据不能看目录名 ----
  // 同组里既有 /v/ 又有 /a/ 目录、但文件名都是普通名字：`/a/` 在不少站点只是
  // assets 的缩写，照目录判会把一个正常视频标成音轨。
  const UB = 'https://cdn.assets-example.com/11111111-2222-3333-4444-555555555555/';
  const assets = [
    { id: 'x1', url: UB + 'v/hd/clip.mp4', type: 'file', mime: 'video/mp4', size: 800000, title: '普通视频', host: 'cdn.assets-example.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'x2', url: UB + 'a/hd/clip.mp4', type: 'file', mime: 'video/mp4', size: 900000, title: '普通视频', host: 'cdn.assets-example.com', frameId: 0, from: 'network', ts: Date.now() - 10 }
  ];
  vm.runInContext(`items = ${JSON.stringify(assets)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const assetsCard = nodes.get('src-list').children[0];
  ok(nodes.get('src-list').children.length === 1, '/v/ 与 /a/ 目录下的文件同组', String(nodes.get('src-list').children.length));
  ok(!/音频/.test(textOf(assetsCard)), '文件名不说明是音轨时，/a/ 目录不算数', textOf(assetsCard));

  // 另一种常见命名：video1.mp4 与 audio1.mp4 放在一起
  const U3 = 'https://cdn.split-example.com/store/22222222-3333-4444-5555-666666666666/';
  const named = [
    { id: 'y1', url: U3 + 'video1.mp4', type: 'file', mime: 'video/mp4', size: 5000000, title: '命名分轨', host: 'cdn.split-example.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'y2', url: U3 + 'audio1.mp4', type: 'file', mime: 'video/mp4', size: 300000, title: '命名分轨', host: 'cdn.split-example.com', frameId: 0, from: 'network', ts: Date.now() - 10 }
  ];
  vm.runInContext(`items = ${JSON.stringify(named)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  ok(/音频/.test(textOf(nodes.get('src-list').children[0])), 'video/audio 命名同样认得出音轨',
    textOf(nodes.get('src-list').children[0]));

  // 单独一条 a1.mp4、没有视频轨兄弟时，不当音轨（可能只是它自己那一路）
  vm.runInContext(`items = ${JSON.stringify([
    { id: 'z1', url: 'https://cdn.lonely.com/media/33333333-4444-5555-6666-777777777777/a1.mp4', type: 'file', mime: 'video/mp4', size: 700000, title: '孤零零一条', host: 'cdn.lonely.com', frameId: 0, from: 'network', ts: Date.now() }
  ])}`, ctx);
  vm.runInContext('renderSources()', ctx);
  ok(!/音频/.test(textOf(nodes.get('src-list').children[0])), '没有视频轨兄弟时不标音轨',
    textOf(nodes.get('src-list').children[0]));
}

console.log('\n[15] 分轨直链：选视频轨时把配对音轨一起带上');
{
  const U = 'https://gcp.apac-free.prd.media.max.com/global/4c2c76c3-3406-58b6-a802-e80db3f85d34/';
  const AUD = U + 'a/3_6c0cff/a1.mp4';
  const rows = [
    { id: 'q1', url: U + 'v/3_385bd6/v6.mp4', type: 'file', mime: 'video/mp4', size: 50264832, title: '洞穴壁画', host: 'gcp.apac-free.prd.media.max.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'q2', url: U + 'v/3_385bd6/v0.mp4', type: 'file', mime: 'video/mp4', size: 17825792, title: '洞穴壁画', host: 'gcp.apac-free.prd.media.max.com', frameId: 0, from: 'network', ts: Date.now() - 10 },
    { id: 'q3', url: AUD, type: 'file', mime: 'video/mp4', size: 1748992, title: '洞穴壁画', host: 'gcp.apac-free.prd.media.max.com', frameId: 0, from: 'network', ts: Date.now() - 20 }
  ];
  vm.runInContext(`items = ${JSON.stringify(rows)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const card = nodes.get('src-list').children[0];
  const ops = card.children[card.children.length - 1];
  const sel = ops.children.find((c) => c.tagName === 'select');
  const btn = ops.children.find((c) => c.tagName === 'button');
  const labels = sel ? sel.children.map((o) => o.textContent) : [''];

  ok(/自动合并音轨/.test(textOf(card)), '卡片说明会合并音轨，而不是「视频无声音」', textOf(card));
  ok(/含音轨/.test(labels[0]), '视频轨选项标注含音轨', labels[0]);
  ok(!/含音轨/.test(labels[labels.length - 1]), '音频轨自己不标注', labels[labels.length - 1]);

  sent.length = 0;
  await btn.dispatch('click');
  const a = sent.filter((m) => m.type === 'start').pop();
  ok(a && a.audioUrl === AUD, '下载视频轨时带上配对音轨地址', a ? String(a.audioUrl).slice(-12) : 'null');
  ok(a && a.url.indexOf('/v/3_385bd6/v6.mp4') > 0, '视频地址仍是选中的那条', a && a.url.slice(-16));

  // 用户明确选音轨本身时不该再带一条「配对音轨」
  sel.value = String(sel.children.length - 1);
  await sel.dispatch('change');
  sent.length = 0;
  await btn.dispatch('click');
  const b = sent.filter((m) => m.type === 'start').pop();
  ok(b && b.audioUrl === '', '选音频轨时不带配对地址', b ? JSON.stringify(b.audioUrl) : 'null');
}

console.log('\n[16] 分轨命名不止 vN/aN：带分隔符与码率后缀也认得出');
{
  // 不同站点的分轨文件命名并不统一：video_1080.mp4 / audio-128.mp4 也很常见
  const U = 'https://cdn.example-feed.com/media/98765432/';
  const AUD = U + 'audio-128.mp4';
  const rows = [
    { id: 'n1', url: U + 'video_1080.mp4', type: 'file', mime: 'video/mp4', size: 12582912, title: '访谈', host: 'cdn.example-feed.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'n2', url: AUD, type: 'file', mime: 'video/mp4', size: 1048576, title: '访谈', host: 'cdn.example-feed.com', frameId: 0, from: 'network', ts: Date.now() - 10 }
  ];
  vm.runInContext(`items = ${JSON.stringify(rows)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  const card = nodes.get('src-list').children[0];
  const ops = card.children[card.children.length - 1];
  const sel = ops.children.find((c) => c.tagName === 'select');
  const btn = ops.children.find((c) => c.tagName === 'button');
  const labels = sel ? sel.children.map((o) => o.textContent) : [''];

  ok(nodes.get('src-list').children.length === 1, '两个文件聚成一张卡', String(nodes.get('src-list').children.length));
  ok(/含音轨/.test(labels[0]), 'video_1080.mp4 被认成视频轨并带上合并提示', labels[0]);
  ok(/音频/.test(labels[labels.length - 1]), 'audio-128.mp4 被认成音轨', labels[labels.length - 1]);

  sent.length = 0;
  await btn.dispatch('click');
  const m = sent.filter((x) => x.type === 'start').pop();
  ok(m && m.audioUrl === AUD, '下载时带上这条音轨', m ? String(m.audioUrl) : 'null');
}

console.log('\n[17] 分轨命名：分辨率写法能认，普通文件名不会被误当音轨');
{
  const U = 'https://demo.example-stream.com/asset/55555555/';
  const rows = [
    { id: 's1', url: U + 'video_1280x720.mp4', type: 'file', mime: 'video/mp4', size: 20971520, title: '发布会', host: 'demo.example-stream.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 's2', url: U + 'audio_128k.mp4', type: 'file', mime: 'video/mp4', size: 2097152, title: '发布会', host: 'demo.example-stream.com', frameId: 0, from: 'network', ts: Date.now() - 10 }
  ];
  vm.runInContext(`items = ${JSON.stringify(rows)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  let card = nodes.get('src-list').children[0];
  let ops = card.children[card.children.length - 1];
  let sel = ops.children.find((c) => c.tagName === 'select');
  let btn = ops.children.find((c) => c.tagName === 'button');
  let labels = sel ? sel.children.map((o) => o.textContent) : [''];
  ok(/音频/.test(labels[labels.length - 1]), 'audio_128k.mp4 认成音轨', labels[labels.length - 1]);
  sent.length = 0;
  await btn.dispatch('click');
  let m = sent.filter((x) => x.type === 'start').pop();
  ok(m && /audio_128k\.mp4$/.test(m.audioUrl), '带上这条音轨', m ? String(m.audioUrl) : 'null');

  // 反例：variety.mp4 / ad-1.mp4 都以 v、a 开头，但它们只是普通文件名
  const V = 'https://cdn.plain-files.com/clip/66666666/';
  const plain = [
    { id: 'p1', url: V + 'variety.mp4', type: 'file', mime: 'video/mp4', size: 3145728, title: '花絮', host: 'cdn.plain-files.com', frameId: 0, from: 'network', ts: Date.now() },
    { id: 'p2', url: V + 'ad-1.mp4', type: 'file', mime: 'video/mp4', size: 2097152, title: '花絮', host: 'cdn.plain-files.com', frameId: 0, from: 'network', ts: Date.now() - 10 }
  ];
  vm.runInContext(`items = ${JSON.stringify(plain)}`, ctx);
  vm.runInContext('renderSources()', ctx);
  card = nodes.get('src-list').children[0];
  ops = card.children[card.children.length - 1];
  btn = ops.children.find((c) => c.tagName === 'button');
  ok(!/音频/.test(textOf(card)), '普通文件不被标成音轨', textOf(card));
  sent.length = 0;
  await btn.dispatch('click');
  m = sent.filter((x) => x.type === 'start').pop();
  ok(m && !m.audioUrl, '也不硬塞一条配对音轨', m ? JSON.stringify(m.audioUrl) : 'null');
}

console.log('\n========== ' + (fail ? 'FAILED' : 'PASSED') + ' ' + pass + '/' + (pass + fail) + ' ==========');
process.exit(fail ? 1 : 0);
