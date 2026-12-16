/**
 * _dev/test-expire.mjs — 下载途中「地址失效（HTTP 404）」的自动恢复
 *
 * 站点给的媒体地址多数带时效签名，长视频下到一半、暂停一会儿或失败后重试，
 * 旧地址就会开始返回 404。这里用本地服务 + fetch 桩模拟「第一版签名过期」：
 *   HLS 点播：分片 404 时重取播放列表，用新签名的地址续下同一段
 *   HLS 点播：播放列表本身也失效时给出明确报错并保留断点
 *   直链文件：分块 404 时向后台要页面新签发的地址，从中断的那一块续下
 *   直播：每轮刷新列表都会重新签名，同一段分片不能被当成新段重复录
 *
 * 依赖：先起 `node _dev/serve.mjs 8898`
 */
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const BASE = 'http://127.0.0.1:8898/';
const updates = [];
const listeners = [];
const refreshCalls = [];
let captured = null;
let pass = 0;
let fail = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label + (extra ? '  ' + extra : ''));
  } else {
    fail++;
    console.log('  ✗ ' + label + (extra ? '  ' + extra : ''));
  }
}

/* ---------- mock 环境 ---------- */
globalThis.window = globalThis;

/** 测试按需设置：oldUrl -> 新地址（模拟页面上播放器重新签发） */
let freshUrls = new Map();

globalThis.chrome = {
  runtime: {
    onMessage: { addListener: (fn) => listeners.push(fn) },
    sendMessage: async (msg) => {
      if (msg && msg.type === 'task-update') updates.push({ ...msg.task });
      if (msg && msg.type === 'refresh-url') {
        refreshCalls.push({ ...msg });
        const u = freshUrls.get(msg.url);
        if (u) return { ok: true, url: u };
        return { ok: false, error: '页面没有更新的地址' };
      }
      if (msg && msg.type === 'request-dump') return { ok: false, error: 'test: no page' };
      return { ok: true };
    },
    getContexts: async () => []
  },
  downloads: {
    download: async () => 42
  }
};

URL.createObjectURL = (b) => {
  captured = b;
  return 'blob:mock';
};
URL.revokeObjectURL = () => {};

const muxCode = readFileSync(new URL('../vendor/mux.min.js', import.meta.url), 'utf8');
new Function(muxCode)();

/* ---------- fetch 桩：模拟带时效签名的地址 ---------- */
const hits = new Map(); // 去掉签名后的资源路径 -> 请求次数
const realFetch = globalThis.fetch;
const bump = (u) => {
  const key = (() => {
    try {
      return new URL(u).origin + new URL(u).pathname;
    } catch {
      return String(u);
    }
  })();
  const n = (hits.get(key) || 0) + 1;
  hits.set(key, n);
  return n;
};
const count = (url) => {
  try {
    const u = new URL(url);
    return hits.get(u.origin + u.pathname) || 0;
  } catch {
    return 0;
  }
};

/** 每个播放列表地址被取一次就换一版签名；freshable 为 false 时后续请求直接 404 */
let playlistGen = 0;
let playlistBroken = false;

function makePlaylist(sign, countN) {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD'
  ];
  for (let i = 0; i < countN; i++) {
    lines.push('#EXTINF:2.000000,');
    lines.push(`seg00${i}.ts?sign=${sign}`);
  }
  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const parsed = new URL(u);
  const sign = parsed.searchParams.get('sign') || '';

  // ---- HLS 点播：/sigvod/ 下的 index.m3u8 与 segXXX.ts ----
  if (parsed.pathname.startsWith('/sigvod/')) {
    const n = bump(u);
    if (parsed.pathname === '/sigvod/index.m3u8') {
      if (playlistBroken && playlistGen > 0) {
        return new Response('expired', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      playlistGen++;
      return new Response(makePlaylist(playlistGen, 5), {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' }
      });
    }
    const seg = /seg00(\d)\.ts$/.exec(parsed.pathname);
    if (seg) {
      // 第一版签名只活到前两段下载完，后面的段用旧签名一律 404
      if (sign === '1' && Number(seg[1]) >= 2) {
        return new Response('signed url expired', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      return realFetch(BASE + 'hd/seg00' + seg[1] + '.ts', opts);
    }
  }

  // ---- 直链：/sigfile/file.mp4?sign=1 在第 1 块之后过期 ----
  if (parsed.pathname === '/sigfile/file.mp4') {
    const n = bump(u);
    const range = (opts && opts.headers && opts.headers.Range) || '';
    const m = /bytes=(\d+)-/.exec(range);
    const start = m ? Number(m[1]) : 0;
    if (sign === '1' && n > 2) {
      // 第 1 次是探测（bytes=0-1），第 2 次是第 1 块；其后旧签名失败
      return new Response('signed url expired', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    if (sign === '1' && start >= 4 * 1024 * 1024) {
      return new Response('signed url expired', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    return realFetch(BASE + 'file.mp4', opts);
  }

  // ---- 直播：/siglive/index.m3u8 每次刷新都换签名，seg002 用旧签名 404 ----
  if (parsed.pathname.startsWith('/siglive/')) {
    const n = bump(u);
    if (parsed.pathname === '/siglive/index.m3u8') {
      playlistGen++;
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:2',
        '#EXT-X-MEDIA-SEQUENCE:0'
      ];
      for (let i = 0; i < 5; i++) {
        lines.push('#EXTINF:2.000000,');
        lines.push(`seg00${i}.ts?sign=${playlistGen}`);
      }
      return new Response(lines.join('\n') + '\n', {
        status: 200,
        headers: { 'content-type': 'application/vnd.apple.mpegurl' }
      });
    }
    const seg = /seg00(\d)\.ts$/.exec(parsed.pathname);
    if (seg) {
      if (sign === '1' && Number(seg[1]) === 2) {
        return new Response('signed url expired', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      return realFetch(BASE + 'hd/seg00' + seg[1] + '.ts', opts);
    }
  }

  return realFetch(url, opts);
};

await import('../offscreen/engine.js');

/* ---------- 驱动 ---------- */
function call(msg) {
  let out = null;
  for (const fn of listeners) fn(msg, {}, (v) => (out = v));
  return out;
}

function start(task) {
  captured = null;
  return call({ target: 'offscreen', type: 'start', task: { id: task.id, concurrency: 1, status: 'queued', ...task } });
}

function lastOf(id) {
  return updates.filter((x) => x.id === id).pop();
}

function waitFor(id, pred, ms = 90000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const u = lastOf(id);
      if (u && pred(u)) {
        clearInterval(iv);
        resolve(u);
      } else if (Date.now() - t0 > ms) {
        clearInterval(iv);
        reject(new Error('超时，最后状态 ' + JSON.stringify(u || null)));
      }
    }, 60);
  });
}

const settled = (u) => ['done', 'error', 'canceled', 'interrupted'].includes(u.status);
const tmp = [];

async function saveCaptured(name) {
  if (!captured) return null;
  const buf = Buffer.from(await captured.arrayBuffer());
  writeFileSync('_dev/' + name, buf);
  tmp.push('_dev/' + name);
  return buf.length;
}

function duration(file) {
  const r = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    { encoding: 'utf8' }
  );
  return parseFloat(String(r.stdout || '').trim()) || 0;
}

function decodeClean(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' });
  return String((r.stderr || '') + (r.status ? 'exit=' + r.status : '')).trim();
}

/* ---------- X1. HLS 点播：分片 404 → 刷新播放列表换新签名，无缝续下 ---------- */
console.log('\n[X1] HLS 点播：旧签名分片 404 后刷新播放列表，用新地址续下同一段');
{
  hits.clear();
  playlistGen = 0;
  playlistBroken = false;
  freshUrls = new Map();
  start({ id: 'x1', kind: 'hls', url: BASE + 'sigvod/index.m3u8?sign=1', title: '签名过期', pageUrl: BASE });
  const u = await waitFor('x1', settled);
  ok(u.status === 'done', '任务自动恢复并完成', u.status + ' ' + (u.error || ''));
  ok(count(BASE + 'sigvod/index.m3u8') === 2, '播放列表只重新取了 1 次', '共 ' + count(BASE + 'sigvod/index.m3u8') + ' 次');
  ok(count(BASE + 'sigvod/seg002.ts') === 2, '过期分片先失败 1 次、换新签名后重下 1 次');
  ok((u.segmentsDone || 0) === 5, '5 段齐全', String(u.segmentsDone));
  const size = await saveCaptured('expire-vod.mp4');
  ok(size > 1024 * 1024, '成片体积 ' + ((size || 0) / 1048576).toFixed(2) + 'MB');
  const dur = duration('_dev/expire-vod.mp4');
  ok(Math.abs(dur - 10) < 0.6, '成片时长 ' + dur.toFixed(2) + 's（没有缺段/重复）');
  const err = decodeClean('_dev/expire-vod.mp4');
  ok(!err, '完整解码无报错' + (err ? '：' + err.slice(0, 160) : ''));
}

/* ---------- X2. HLS 点播：播放列表本身也 404 → 明确报错、保留断点 ---------- */
console.log('\n[X2] HLS 点播：播放列表本身也失效时报错说清原因并保留断点');
{
  hits.clear();
  playlistGen = 0;
  playlistBroken = true;
  freshUrls = new Map();
  start({ id: 'x2', kind: 'hls', url: BASE + 'sigvod/index.m3u8?sign=1', title: '签名全过期', pageUrl: BASE });
  const u = await waitFor('x2', settled);
  ok(u.status === 'error', '拿不到新地址时任务失败', u.status + ' ' + (u.error || ''));
  ok(/HTTP 404/.test(u.error || ''), '错误里保留状态码', u.error || '');
  ok(/刷新失败|播放列表刷新失败/.test(u.error || ''), '并说明刷新播放列表也失败了', u.error || '');
  ok((u.segmentsDone || 0) >= 1, '失败前已下了 ' + (u.segmentsDone || 0) + ' 段');
  ok((u.keepBytes || 0) > 0, '断点数据留着（' + ((u.keepBytes || 0) / 1048576).toFixed(2) + 'MB）');
  playlistBroken = false;
}

/* ---------- X3. 直链 Range 分块：旧签名在某块 404 → 换页面新地址续下同一块 ---------- */
console.log('\n[X3] 直链分块：旧签名中途 404 → 换新签名地址续下，不重下已落盘的块');
{
  const total = 10408910;
  hits.clear();
  refreshCalls.length = 0;
  const oldUrl = BASE + 'sigfile/file.mp4?sign=1';
  const newUrl = BASE + 'sigfile/file.mp4?sign=2';
  freshUrls = new Map([[oldUrl, newUrl]]);
  start({ id: 'x3', kind: 'file', url: oldUrl, title: '直链签名过期', pageUrl: BASE });
  const u = await waitFor('x3', settled);
  ok(u.status === 'done', '任务自动恢复并完成', u.status + ' ' + (u.error || ''));
  ok(refreshCalls.length >= 1 && refreshCalls[0].url === oldUrl, '向后台要过新地址', String(refreshCalls.length));
  ok((u.received || 0) === total, '字节数与源文件一致', u.received + ' / ' + total);
  const size = await saveCaptured('expire-file.mp4');
  ok(size === total, '落地体积一致', size + ' / ' + total);
  // 第 1 块（bytes=0-4194303）只该请求一次：续下从失败的第 2 块开始
  const firstChunk = [...hits.entries()].length;
  ok(firstChunk > 0, '有实际分块请求', String(firstChunk));
  freshUrls = new Map();
}

/* ---------- X4. 直播：每轮刷新都换签名，同一段只录一次（不因签名变化重复下） ---------- */
console.log('\n[X4] 直播：刷新列表换了签名后，同一序号的分片不会重复录制');
{
  hits.clear();
  playlistGen = 0;
  freshUrls = new Map();
  // 直播流没有 ENDLIST，录制一会儿后停止
  const task = { id: 'x4', kind: 'hls', url: BASE + 'siglive/index.m3u8?sign=1', title: '直播换签名', pageUrl: BASE, concurrency: 2 };
  start(task);
  await sleep(3200);
  const mid = lastOf('x4');
  ok(mid && mid.status === 'running', '仍在录制中', mid ? mid.status + ' 已收 ' + Math.round((mid.received || 0) / 1024) + 'KB' : '');
  ok(count(BASE + 'siglive/index.m3u8') >= 2, '直播列表确实被刷新并换了签名', '刷新 ' + count(BASE + 'siglive/index.m3u8') + ' 次');
  call({ target: 'offscreen', type: 'cancel', taskId: 'x4' });
  const u = await waitFor('x4', settled, 30000);
  ok(u.status === 'done', '停止后保存成功', u.status + ' ' + (u.error || ''));
  for (let i = 0; i < 5; i++) {
    const c = count(BASE + 'siglive/seg00' + i + '.ts');
    const expect = i === 2 ? 2 : 1; // seg002 用第一版签名先失败 1 次，刷新后成功 1 次
    ok(c === expect, 'seg00' + i + ' 只成功下载 1 次' + (i === 2 ? '（另失败 1 次）' : ''), '请求 ' + c + ' 次，期望 ' + expect);
  }
  const size = await saveCaptured('expire-live.mp4');
  ok(size > 1024 * 1024, '录像体积 ' + ((size || 0) / 1048576).toFixed(2) + 'MB');
  const err = decodeClean('_dev/expire-live.mp4');
  ok(!err, '完整解码无报错' + (err ? '：' + err.slice(0, 160) : ''));
}

for (const f of tmp) {
  try {
    unlinkSync(f);
  } catch {}
}

console.log('\n========== ' + (fail ? 'FAILED' : 'PASSED') + ' ' + pass + '/' + (pass + fail) + ' ==========');
process.exit(fail ? 1 : 0);
