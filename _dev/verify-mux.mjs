/**
 * _dev/verify-mux.mjs — 真实分轨文件合并回归：
 * 直接抓 CNN 的 v6.mp4（纯视频）与 a1.mp4（纯音频），走引擎同一条装配路线合成，
 * 再用 ffprobe 校验轨道与时长。
 * 用法: node _dev/verify-mux.mjs [videoUrl] [audioUrl]
 */
import { writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { splitFmp4, listTracks } from '../lib/mp4merge.js';
import { Assembler } from '../lib/remux.js';

const BASE = 'https://gcp.apac-free.prd.media.max.com/global/4c2c76c3-3406-58b6-a802-e80db3f85d34/';
const vUrl = process.argv[2] || BASE + 'v/3_385bd6/v6.mp4';
const aUrl = process.argv[3] || BASE + 'a/3_6c0cff/a1.mp4';
const HDRS = { Referer: 'https://edition.cnn.com/', 'User-Agent': 'Mozilla/5.0 Chrome/131' };

const grab = async (u) => {
  const r = await fetch(u, { headers: HDRS });
  if (!r.ok) throw new Error(u + ' → HTTP ' + r.status);
  const b = new Uint8Array(await r.arrayBuffer());
  console.log('下载', (b.length / 1048576).toFixed(2) + 'MB', u.split('/').slice(-2).join('/'));
  return b;
};

const vBytes = await grab(vUrl);
const aBytes = await grab(aUrl);

const v = splitFmp4(vBytes);
const a = splitFmp4(aBytes);
console.log('视频轨：init', v.init ? v.init.length + 'B' : '无', ' 分片', v.fragments.length);
console.log('音频轨：init', a.init ? a.init.length + 'B' : '无', ' 分片', a.fragments.length);
const vTracks = listTracks(v.init).map((t) => t.handler);
console.log('视频 init 里的轨道:', vTracks.join('|') || '(空)');

const asm = new Assembler((m, lv) => console.log('[asm' + (lv ? '/' + lv : '') + ']', m), null, 0);
await asm.push(v.init, { isInit: true });
for (const f of v.fragments) await asm.push(f);
console.log('接入音轨:', asm.setAudioTrack({ init: a.init, fragments: a.fragments }));
const parts = asm.drain(true);
let n = 0;
for (const p of parts) n += p.byteLength;
const out = new Uint8Array(n);
let o = 0;
for (const p of parts) {
  out.set(p, o);
  o += p.byteLength;
}
writeFileSync('_dev/cnn-merged.mp4', out);
console.log('输出', (n / 1048576).toFixed(2) + 'MB', ' audioMerged=' + asm.stats.audioMerged);

const probe = (args) =>
  execFileSync('ffprobe', ['-v', 'error', ...args, '_dev/cnn-merged.mp4'], { encoding: 'utf8' }).trim();
console.log('轨道:', probe(['-show_entries', 'stream=codec_type,codec_name', '-of', 'csv=p=0']).replace(/\r?\n/g, ' | '));
console.log('视频时长:', probe(['-select_streams', 'v:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0']));
console.log('音频时长:', probe(['-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0']));
const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', '_dev/cnn-merged.mp4', '-f', 'null', '-'], { encoding: 'utf8' });
console.log('全量解码:', String(dec.stderr || '').trim() || '无报错');
