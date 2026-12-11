/**
 * _dev/test-inject.mjs — 页面内 hook 行为测试
 * 在 vm 沙箱里跑 content/inject.js，验证：
 *   1. fetch 拉 m3u8 能被捕获并标为 hls
 *   2. 接口 JSON 响应体里的视频变体地址能被提取（X 这类站点的关键路径）
 *   3. Resource Timing 通道能兜住不走 fetch 的播放列表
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

const events = [];
// 页面侧 MutationObserver 的回调收集器（沙箱里新建的观察器把回调 push 进来）
const moHooks = [];
const perfEntries = [];
const msgListeners = [];   // window 'message' 监听器：测试用它向 hook 下发命令
const winListeners = new Map(); // 其他 window 事件（pagehide 一类）

function makeCtx(fetchImpl, storageMock) {
  const nav = { userAgent: 'node-test' };
  if (storageMock) nav.storage = storageMock;
  const ctx = {
    console,
    setTimeout: (fn) => setTimeout(fn, 5),
    setInterval: () => 0,
    clearTimeout,
    clearInterval: () => {},
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    performance: { getEntriesByType: () => perfEntries },
    history: {
      pushState: () => {},
      replaceState: () => {}
    },
    navigator: nav,
    location: { href: 'https://x.com/axoo_o/status/2112363173596783023' },
    document: {
      baseURI: 'https://x.com/axoo_o/status/2112363173596783023',
      querySelectorAll: () => []
    },
    postMessage: (m) => events.push(m),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
      if (type === 'message') msgListeners.push(fn);
    },
    fetch: fetchImpl,
    URL: class extends URL {
      static createObjectURL = () => 'blob:https://x.com/1';
    },
    // 结构化数据晚插入时靠它补扫；测试里手动触发一次，等价于页面插入了 ld+json 节点
    MutationObserver: function MutationObserver(cb) {
      this.observe = () => {
        moHooks.push(cb);
      };
      // 沙箱里的 setTimeout 不保留延时，20000ms 的「到期拆监听」会立刻执行，
      // 所以这里断开不能清掉收集器，否则用例拿不到回调
      this.disconnect = () => {};
    },
    MediaSource: function MediaSource() {},
    HTMLMediaElement: { prototype: {} },
    ArrayBuffer,
    Uint8Array,
    Map,
    Set,
    Promise,
    Object,
    String,
    JSON,
    Date,
    Math,
    RegExp,
    Error
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  return vm.createContext(ctx);
}

/** 内存版 OPFS：getFileHandle/createWritable/getFile/removeEntry 全套，files 可检查 */
function makeOpfs() {
  const files = new Map(); // name -> Uint8Array
  const dir = {
    getFileHandle: async (name, opts) => ({
      name,
      createWritable: async () => {
        let buf = files.has(name) ? files.get(name) : new Uint8Array(0);
        return {
          write: async (data) => {
            const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
            const merged = new Uint8Array(buf.length + u8.length);
            merged.set(buf);
            merged.set(u8, buf.length);
            buf = merged;
          },
          close: async () => { files.set(name, buf); }
        };
      },
      getFile: async () => {
        const b = files.get(name);
        if (!b) throw new Error('NotFoundError');
        return {
          name,
          size: b.length,
          lastModified: Date.now(),
          arrayBuffer: async () => b.slice().buffer
        };
      }
    }),
    removeEntry: async (name) => { files.delete(name); },
    values: async function* () {
      for (const [n, b] of files) {
        yield { getFile: async () => ({ name: n, size: b.length, lastModified: Date.now() }) };
      }
    }
  };
  return { files, storage: { getDirectory: async () => dir } };
}

/** 向 hook 下发一条命令并取回回复 */
async function sendCmd(ctx, cmd, extra = {}) {
  const id = cmdEvents();
  const ev = { data: Object.assign({ __vf: 'cmd', cmd, id }, extra) };
  for (const fn of msgListeners) fn(ev);
  await sleep(30);
  return events.filter((e) => e.__vf === 'reply' && e.id === id).pop();
}
let cmdSeq = 0;
function cmdEvents() { return 'cmd' + ++cmdSeq; }

function jsonResponse(obj) {
  return {
    ok: true,
    headers: {
      get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : k.toLowerCase() === 'content-length' ? '800' : '')
    },
    clone() {
      return { text: async () => JSON.stringify(obj) };
    }
  };
}

function playResponse(ct) {
  return {
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ct : '') },
    clone() {
      return { text: async () => '' };
    }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- [1] fetch 拉播放列表 ---------- */
console.log('[1] fetch 拉 m3u8');
{
  const ctx = makeCtx(async (u) => {
    if (String(u).includes('.m3u8')) return playResponse('application/vnd.apple.mpegurl');
    return playResponse('application/octet-stream');
  });
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://video.twimg.com/amplify_video/1/pl/abc.m3u8?tag=16');
  await sleep(20);
  const hit = events.find((e) => e.kind === 'media' && /abc\.m3u8/.test(e.data.url));
  ok(!!hit, '捕获到播放列表地址');
  ok(hit && hit.data.type === 'hls', '类型标为 hls', hit && hit.data.type);
  ok(!!events.find((e) => e.kind === 'ready'), '发出注入通报 ready');
}

/* ---------- [2] 接口 JSON 里的视频变体 ---------- */
console.log('\n[2] 接口 JSON 响应体');
{
  events.length = 0;
  const ctx = makeCtx(async () => jsonResponse({
    data: {
      tweet: {
        video_info: {
          variants: [
            { bitrate: 832000, content_type: 'video/mp4', url: 'https://video.twimg.com/amplify_video/2112363173596783023/vid/avc1/640x360/aBc.mp4?tag=16' },
            { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/amplify_video/2112363173596783023/pl/aBcDeF.m3u8?tag=16' }
          ]
        }
      }
    }
  }));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://x.com/i/api/graphql/abc/TweetResultByRestId?variables=%7B%7D');
  await sleep(30);
  const urls = events.filter((e) => e.kind === 'media').map((e) => e.data.url);
  ok(urls.some((u) => u.includes('/pl/aBcDeF.m3u8')), '提取到 m3u8 变体');
  ok(urls.some((u) => /vid\/avc1\/640x360\/aBc\.mp4/.test(u)), '提取到 mp4 变体');
  const hls = events.find((e) => e.kind === 'media' && /aBcDeF\.m3u8/.test(e.data.url));
  ok(hls && hls.data.type === 'hls', 'm3u8 变体标为 hls');
}

/* ---------- [3] 无扩展名的播放列表 URL ---------- */
console.log('\n[3] 无扩展名但含 m3u8 特征');
{
  events.length = 0;
  const ctx = makeCtx(async () => playResponse('application/vnd.apple.mpegurl'));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://cdn.example.com/playlist/master?m3u8=1&sig=abc');
  await sleep(20);
  ok(events.some((e) => e.kind === 'media' && e.data.url.includes('master')), '按特征词放宽后能捕获');
}

/* ---------- [4] Resource Timing 兜底 ---------- */
console.log('\n[4] Resource Timing 通道');
{
  events.length = 0;
  perfEntries.length = 0;
  perfEntries.push({ name: 'https://video.twimg.com/amplify_video/9/pl/perfOnly.m3u8?tag=16' });
  const ctx = makeCtx(async () => playResponse('text/html'));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await sleep(40);
  ok(events.some((e) => e.kind === 'media' && /perfOnly\.m3u8/.test(e.data.url)), '从资源计时里捞到播放列表');
}

console.log('\n[5] 图片与文档地址不捕获');
{
  const ctx = makeCtx(async () => playResponse('image/jpeg'));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://cdn.example.com/photo/big.JPEG?w=800');
  await ctx.fetch('https://cdn.example.com/doc/report.pdf');
  await sleep(20);
  ok(!events.some((e) => e.kind === 'media' && /\.jpe?g|\.pdf/i.test(e.data.url || '')), '图片与文档地址未上报');
}

/* ---------- [6] MSE 录制：磁盘溢写 ---------- */
console.log('\n[6] MSE 录制写入 OPFS，内存不留存');
{
  events.length = 0;
  msgListeners.length = 0;
  const opfs = makeOpfs();
  const ctx = makeCtx(async () => playResponse('text/html'), opfs.storage);
  // 必须在注入前就挂上原型方法，hook 才有得包
  ctx.MediaSource.prototype.addSourceBuffer = function (mime) {
    return { appendBuffer(d) {}, MIME: mime };
  };
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await sleep(20); // 等 getDirectory 完成

  // 页面按 MSE 播放：new MediaSource → addSourceBuffer → 逐片 appendBuffer
  vm.runInContext(`
    var ms = new MediaSource();
    var sb = ms.addSourceBuffer('video/mp4;codecs="avc1"');
  `, ctx);
  const MB = 1024 * 1024;
  const chunk = (mb) => new Uint8Array(mb * MB).fill(7);
  const run = (code) => vm.runInContext(code, ctx);
  run('sb.appendBuffer(new Uint8Array(4 * 1024 * 1024).fill(7))');
  run('sb.appendBuffer(new Uint8Array(4 * 1024 * 1024).fill(7))'); // 攒满 8MB → 写盘
  run('sb.appendBuffer(new Uint8Array(1 * 1024 * 1024).fill(7))'); // 尾巴 1MB 留内存
  await sleep(50); // 等写盘链完成

  ok(events.some((e) => e.kind === 'mse-open'), '发出 mse-open');
  const prog = events.filter((e) => e.kind === 'mse-progress');
  ok(prog.length === 3 && prog[2].data.total === 9 * MB, 'mse-progress 累计到 9MB', prog.length && String(prog[2].data.total));
  ok(opfs.files.size === 1, '攒满 8MB 才写盘，产生 1 个分片文件', [...opfs.files.keys()].join(','));

  const info = await sendCmd(ctx, 'info', { recId: 'r1' });
  ok(info && info.ok, 'info 正常返回');
  ok(info && info.info && info.info.parts === 2, '分段数 = 1 个盘上分片 + 1 个内存尾巴', info && info.info && String(info.info.parts));
  ok(info && info.info && info.info.bytes === 9 * MB, '体积 9MB', info && info.info && String(info.info.bytes));
  ok(info && info.info && info.info.buckets[0].spill === true, '标记为溢写模式');

  const c0 = await sendCmd(ctx, 'chunk', { recId: 'r1', index: 0 });
  ok(c0 && c0.ok && c0.data && c0.data.byteLength === 8 * MB, '第 0 段从盘上读回 8MB', c0 && c0.data && String(c0.data.byteLength));
  ok(c0 && !c0.last, '第 0 段不是最后一段');
  const c1 = await sendCmd(ctx, 'chunk', { recId: 'r1', index: 1 });
  ok(c1 && c1.ok && c1.data && c1.data.byteLength === 1 * MB && c1.last, '第 1 段是内存尾巴且标 last', c1 && c1.data && String(c1.data.byteLength));
  const c2 = await sendCmd(ctx, 'chunk', { recId: 'r1', index: 2 });
  ok(c2 && c2.ok && c2.done, '读完即 done');

  await sendCmd(ctx, 'drop', { recId: 'r1' });
  await sleep(30);
  ok(opfs.files.size === 0, 'drop 连盘上分片一起删', String(opfs.files.size));
}

/* ---------- [7] 不支持 OPFS 时退回内存模式 ---------- */
console.log('\n[7] 无 OPFS：退回内存模式，行为与旧版一致');
{
  events.length = 0;
  msgListeners.length = 0;
  const ctx = makeCtx(async () => playResponse('text/html'));
  ctx.MediaSource.prototype.addSourceBuffer = function (mime) {
    return { appendBuffer(d) {}, MIME: mime };
  };
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await sleep(20);
  vm.runInContext(`
    var ms2 = new MediaSource();
    var sb2 = ms2.addSourceBuffer('video/mp4');
    sb2.appendBuffer(new Uint8Array(3 * 1024 * 1024).fill(1));
  `, ctx);
  await sleep(20);
  const info = await sendCmd(ctx, 'info', { recId: 'r1' });
  ok(info && info.info && info.info.bytes === 3 * 1024 * 1024, '内存模式照常累计', info && info.info && String(info.info.bytes));
  ok(info && info.info && info.info.buckets[0].spill === false, '标记为内存模式');
  const c0 = await sendCmd(ctx, 'chunk', { recId: 'r1', index: 0 });
  ok(c0 && c0.ok && c0.data && c0.data.byteLength === 3 * 1024 * 1024 && c0.last, '单段内存直接可导出');
}

/* ---------- [8] 录制结束后的清理 ---------- */
console.log('\n[8] 录制结束：分片删掉，后续不再堆回来');
{
  events.length = 0;
  msgListeners.length = 0;
  winListeners.clear();
  const opfs = makeOpfs();
  const ctx = makeCtx(async () => playResponse('text/html'), opfs.storage);
  ctx.MediaSource.prototype.addSourceBuffer = function (mime) {
    return { appendBuffer(d) {}, MIME: mime };
  };
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await sleep(20);

  const run = (code) => vm.runInContext(code, ctx);
  run(`
    var ms = new MediaSource();
    var sb = ms.addSourceBuffer('video/mp4;codecs="avc1"');
    sb.appendBuffer(new Uint8Array(8 * 1024 * 1024).fill(7));
  `);
  await sleep(50);
  ok(opfs.files.size === 1, '先写下一个分片', String(opfs.files.size));

  // 页面卸载：分片应当清掉，内存里的录制也一起丢
  for (const fn of winListeners.get('pagehide') || []) fn({ persisted: false });
  await sleep(50);
  ok(opfs.files.size === 0, 'pagehide 清掉盘上分片', String(opfs.files.size));
  const gone = await sendCmd(ctx, 'info', { recId: 'r1' });
  ok(gone && gone.ok === false, '录制已从内存移除', gone && gone.error);

  // 丢弃之后再来的数据不许再落盘（页面还在播的情况）
  run('sb.appendBuffer(new Uint8Array(9 * 1024 * 1024).fill(7))');
  await sleep(50);
  ok(opfs.files.size === 0, '丢弃后的追加不再产生文件', String(opfs.files.size));

  // 新的 SourceBuffer 也不会重新挂上
  const before = events.filter((e) => e.kind === 'mse-open').length;
  run(`var sb2 = ms.addSourceBuffer('audio/mp4'); sb2.appendBuffer(new Uint8Array(9 * 1024 * 1024).fill(3));`);
  await sleep(50);
  ok(opfs.files.size === 0, '同一 MediaSource 上新增缓冲也不落盘', String(opfs.files.size));
  ok(events.filter((e) => e.kind === 'mse-open').length === before, '没有为死掉的录制新建记录');
}

/* ---------- [9] 进往返缓存的页面不清理 ---------- */
console.log('\n[9] BFCache（persisted）不误删');
{
  events.length = 0;
  msgListeners.length = 0;
  winListeners.clear();
  const opfs = makeOpfs();
  const ctx = makeCtx(async () => playResponse('text/html'), opfs.storage);
  ctx.MediaSource.prototype.addSourceBuffer = function (mime) {
    return { appendBuffer(d) {}, MIME: mime };
  };
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await sleep(20);
  vm.runInContext(`
    var ms = new MediaSource();
    var sb = ms.addSourceBuffer('video/mp4');
    sb.appendBuffer(new Uint8Array(8 * 1024 * 1024).fill(5));
  `, ctx);
  await sleep(50);
  for (const fn of winListeners.get('pagehide') || []) fn({ persisted: true });
  await sleep(30);
  ok(opfs.files.size === 1, '进缓存的分片保留', String(opfs.files.size));
  const still = await sendCmd(ctx, 'info', { recId: 'r1' });
  ok(still && still.ok && still.info.bytes === 8 * 1024 * 1024, '录制仍然可用', still && still.info && String(still.info.bytes));
}

/* ---------- [10] 单页应用换路由 ---------- */
console.log('\n[10] 换路由通报与去重集合重置');
{
  events.length = 0;
  perfEntries.length = 0; // 上一个用例塞进去的资源计时段不能串到这里
  const ctx = makeCtx(async () => playResponse('application/vnd.apple.mpegurl'));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://cdn.example.com/v/1/pl.m3u8');
  await sleep(20);
  ok(events.filter((e) => e.kind === 'media').length === 1, '首屏捕获一条');
  await ctx.fetch('https://cdn.example.com/v/1/pl.m3u8');
  await sleep(20);
  ok(events.filter((e) => e.kind === 'media').length === 1, '同一地址不重复上报');

  ctx.location.href = 'https://example.com/play/2';
  ctx.history.pushState({}, '', '/play/2');
  await sleep(20);
  const nav = events.find((e) => e.kind === 'nav');
  ok(!!nav && /play\/2/.test(nav.data.url), '换路由发出 nav', nav && nav.data.url);

  await ctx.fetch('https://cdn.example.com/v/1/pl.m3u8');
  await sleep(20);
  ok(events.filter((e) => e.kind === 'media').length === 2, '换路由后去重集合重置，能再报一次');
}

/* ---------- [11] mediaselector 一类接口：清单藏在 JSON 里 ---------- */
console.log('\n[11] mediaselector 接口里的 m3u8');
{
  events.length = 0;
  perfEntries.length = 0; // 别让上个用例的资源计时段串过来
  const ctx = makeCtx(async () =>
    jsonResponse({
      media: [
        {
          kind: 'video',
          type: 'video/mp4',
          encoding: 'h264',
          connection: [
            { transferFormat: 'hls', protocol: 'https', href: 'https://vod-hls.example.net/usp/auth/vod/abc/vf_p0.ism/pc_hd_hls_master.m3u8?__gda__=1796743811_aaa' },
            { transferFormat: 'dash', protocol: 'https', href: 'https://vod-dash.example.net/usp/auth/vod/abc/vf_p0.ism/pc_hd_dash_master.mpd?__gda__=1796743811_bbb' }
          ]
        }
      ]
    })
  );
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  // 判据是 content-type，不看地址；这条只验证这个真实响应能被读到
  await ctx.fetch(
    'https://open.live.bbc.co.uk/mediaselector/6/select/version/3.0/mediaset/pc/cvid/urn:bbc:pips:pid:p0ps1svz/format/json/cors/1?sid=X'
  );
  await sleep(30);

  const urls = events.filter((e) => e.kind === 'media').map((e) => e.data.url);
  ok(urls.some((u) => /pc_hd_hls_master\.m3u8/.test(u)), '从 mediaselector 响应里提取到 HLS 主清单');
  const hls = events.find((e) => e.kind === 'media' && /m3u8/.test(e.data.url));
  ok(hls && hls.data.type === 'hls', '标为 hls', hls && hls.data.type);
  ok(!urls.some((u) => /\.mpd/.test(u)), 'DASH 清单不在页面侧上报');
}

/* ---------- [12] 判据是响应内容，不是接口地址 ---------- */
console.log('\n[12] 换个站点、换个接口名，照样找得到清单');
{
  events.length = 0;
  perfEntries.length = 0;
  // 地址里没有任何特征词：没有 api、没有 .json、没有 playlist / manifest
  const ctx = makeCtx(async () =>
    jsonResponse({
      result: {
        sources: [
          { src: '//cdn.example.net/videos/5f3c9a1b/master.m3u8?token=abc' },
          { src: 'https://cdn.example.net/videos/5f3c9a1b/1080.mp4' }
        ]
      }
    })
  );
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);
  await ctx.fetch('https://play.example.com/v1/playback/config?vid=abc');
  await sleep(30);

  const urls = events.filter((e) => e.kind === 'media').map((e) => e.data.url);
  ok(
    urls.some((u) => u === 'https://cdn.example.net/videos/5f3c9a1b/master.m3u8?token=abc'),
    '地址不含特征词也能提取（协议相对地址按页面补成 https）',
    urls.join(' ')
  );
  ok(urls.some((u) => /1080\.mp4$/.test(u)), '正文里的直链同样提取');

  // 非 JSON 的正文不扫：HTML 里出现的样例地址不该被当成媒体
  events.length = 0;
  const ctx2 = makeCtx(async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '') },
    clone() {
      return { text: async () => '<video src="https://x.test/leak.m3u8"></video>' };
    }
  }));
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx2);
  await ctx2.fetch('https://play.example.com/page');
  await sleep(30);
  ok(!events.some((e) => e.data && /leak\.m3u8/.test(e.data.url)), 'HTML 正文不参与清单扫描');
}

/* ---------- [13] DASH 初始化段（.dash，mime 却是 video/mp4）不上报 ---------- */
console.log('\n[13] DASH 初始化段不上报');
{
  events.length = 0;
  perfEntries.length = 0;
  // BBC 的 DASH 初始化段：地址是 .dash，CDN 给的 content-type 是 video/mp4。
  // 光看 mime 会当成可下的直链，列表里就是「DASH · 687 B」那种条目。
  const ctx = makeCtx(async (url) =>
    String(url).includes('.dash')
      ? playResponse('video/mp4')
      : playResponse('video/mp4')
  );
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);

  await ctx.fetch('https://vod-dash-ww-live.akamaized.net/usp/auth/vod/abc/vf_p0.ism/pc_hd_abr_v2-a736af67-754e-44e5-89ab-50cfeb7da391-video=827000.dash?sid=1');
  await sleep(30);
  ok(!events.some((e) => e.kind === 'media' && /\.dash/.test(e.data.url)), 'DASH 初始化段不进页面上报');

  // 同一次会话里真正能下的直链仍要照常上报，别把整条通道关掉
  await ctx.fetch('https://cdn.example.net/videos/5f3c9a1b/720.mp4');
  await sleep(30);
  ok(events.some((e) => e.kind === 'media' && /720\.mp4$/.test(e.data.url)), '同一页面的完整 mp4 直链照常上报');

  // 分片后缀（.m4s/.ts/.ism）同样拦掉，且不因 mime 是 video/* 而放行
  for (const u of [
    'https://cdn.example.net/v/1/seg-9.m4s',
    'https://cdn.example.net/v/1/seg-9.ts',
    'https://cdn.example.net/v/1/manifest.ism'
  ]) {
    await ctx.fetch(u);
  }
  await sleep(30);
  ok(
    !events.some((e) => e.kind === 'media' && /(?:seg-9|manifest)\b/.test(e.data.url)),
    '分片与清单后缀一律不上报（即便 mime 看起来像视频）'
  );
}

console.log('\n[14] 结构化数据里的完整源');
{
  events.length = 0;
  perfEntries.length = 0;
  // CNN：播放器走 DASH，音频与视频是两条流；真正完整带声音的那份只写在
  // schema.org 的 VideoObject.contentUrl 里。不捡它，用户就只能拿到无声分轨。
  const ld = [
    {
      '@context': 'https://schema.org',
      '@type': 'VideoObject',
      name: 'Ancient secrets',
      contentUrl:
        'https://clips-media-aka.warnermediacdn.com/cnn/clips/2026-11/2437244-abc/mp4/ancient-secrets-2437244-1920x1080_8000k.mp4',
      thumbnailUrl: ['https://media.cnn.com/api/v1/images/stellar/thumb.jpg'],
      duration: 'PT00H01M51S'
    }
  ];
  const ctx = makeCtx(async () => playResponse('video/mp4'));
  ctx.document.querySelectorAll = (sel) =>
    /ld\+json/.test(sel) ? [{ textContent: JSON.stringify(ld) }] : [];
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);

  await sleep(80);
  const hit = events.filter((e) => e.kind === 'media' && /8000k\.mp4$/.test(e.data.url));
  ok(hit.length === 1, 'ld+json 的 contentUrl 被上报', String(hit.length));
  ok(hit.length === 1 && hit[0].data.from === 'ldjson', '来源标为 ldjson');
  ok(!events.some((e) => e.kind === 'media' && /thumb\.jpg/.test(e.data.url)), '缩略图不会被当成媒体');

  // 只有图片/页面的 ld+json 不该报出任何东西
  events.length = 0;
  const ctx2 = makeCtx(async () => playResponse('video/mp4'));
  ctx2.document.querySelectorAll = (sel) =>
    /ld\+json/.test(sel)
      ? [{ textContent: JSON.stringify({ '@type': 'NewsArticle', image: 'https://cdn.example.com/a.jpg' }) }]
      : [];
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx2);
  await sleep(80);
  ok(!events.some((e) => e.kind === 'media'), '与媒体无关的 ld+json 不产出条目');
}

console.log('\n[15] 结构化数据晚于固定时刻插入：靠 DOM 变更补扫');
{
  // 有的页面首屏没有 ld+json，播放器挂载之后才把它插进来（CNN 约 1.4s）。
  // 只在固定时刻扫两次会漏，所以要盯着 DOM 变更补扫一次。
  events.length = 0;
  perfEntries.length = 0;
  const ld = [
    {
      '@type': 'VideoObject',
      contentUrl: 'https://cdn.example.com/clips/late-1234-1920x1080_8000k.mp4'
    }
  ];
  let visible = null;
  const ctx = makeCtx(async () => playResponse('video/mp4'));
  ctx.document.querySelectorAll = (sel) => (/ld\+json/.test(sel) ? (visible ? [{ textContent: JSON.stringify(ld) }] : []) : []);
  moHooks.length = 0;
  vm.runInContext(readFileSync(new URL('../content/inject.js', import.meta.url), 'utf8'), ctx);

  await sleep(70);
  ok(!events.some((e) => e.kind === 'media' && /late-1234/.test(e.data.url)), '插入之前扫不到是正常的');
  ok(moHooks.length > 0, '装上了 DOM 变更监听', String(moHooks.length));

  // 页面此刻才把结构化数据插进去
  visible = true;
  if (moHooks.length) moHooks[moHooks.length - 1]();
  await sleep(120);
  const hit = events.filter((e) => e.kind === 'media' && /late-1234/.test(e.data.url));
  ok(hit.length === 1, '晚插入的 contentUrl 被补扫到', String(hit.length));

  // 再触发几次不该重复上报（去重靠地址集合）
  if (moHooks.length) {
    moHooks[moHooks.length - 1]();
    moHooks[moHooks.length - 1]();
  }
  await sleep(120);
  ok(events.filter((e) => e.kind === 'media' && /late-1234/.test(e.data.url)).length === 1, '重复变更不产生重复条目');
}

console.log('\n========== ' + (fail ? 'FAILED' : 'PASSED') + ' ' + pass + '/' + (pass + fail) + ' ==========');
process.exit(fail ? 1 : 0);
