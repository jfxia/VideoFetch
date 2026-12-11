/**
 * content/inject.js — 注入到页面主世界（MAIN world）
 *
 * 目的：
 *  1. 记录页面用 fetch/XHR 拉取的媒体地址（blob 播放器底层往往是 m3u8）
 *  2. 记录 URL.createObjectURL 产生的 blob 地址与其真实载体
 *  3. 挂接 MediaSource / SourceBuffer，把真正塞进解码器的媒体数据录下来
 *     —— 这是对 blob: 播放源（含直播）唯一可靠的兜底手段
 *  4. 对外提供录制数据导出接口（postMessage 协议）
 */
(function () {
  'use strict';
  if (window.__VF_INSTALLED__) return;
  window.__VF_INSTALLED__ = true;

  var MAX_REC_BYTES = 400 * 1024 * 1024;
  // 磁盘溢写：录制数据进 OPFS（站点同源的私有磁盘区）后内存只过手，
  // 上限从内存变成磁盘；写不进去的旧环境退回内存模式，沿用上面的保护值
  var OPFS_PREFIX = 'vf-rec-';
  var SEG_BYTES = 8 * 1024 * 1024;
  var MEDIA_RE = /\.(m3u8|m3u|mpd|mp4|m4v|webm|mkv|mov|flv|f4v|mp3|m4a|aac|ogg|oga|opus|wav|flac)(?:[?#]|$)/i;
  // 分片与初始化段：单个文件不是能独立播放的媒体，报上去只会得到几百字节的碎片。
  // .dash 是 DASH 的初始化段（BBC 每个码率一份，mime 却是 video/mp4），漏掉它就会
  // 因为「content-type 像视频」而被当成直链，列表里堆出一排 DASH。
  var SEG_RE = /\.(ts|m4s|m4f|cmfv|cmfa|cmft|cmf[at]|ism|ismv|isma|dash)(?:[?#]|$)/i;
  // 图片、文档这类非媒体内容，第一道就拦掉，省得进消息管道
  var NON_MEDIA_RE = /\.(?:jpe?g|png|gif|webp|avif|bmp|svg|ico|tiff?|heic|pdf|zip|rar|7z|gz|docx?|xlsx?|pptx?|txt|xml|html?|css|js|mjs|json|woff2?|ttf|eot)(?:[?#]|$)/i;

  var reported = new Set();
  var RECS = new Map();       // recId -> record
  var STATIC_BLOBS = new Map(); // recId -> Blob
  var MS_REC = new WeakMap(); // MediaSource -> record
  var recSeq = 0;

  /* ---------------- OPFS 磁盘溢写 ---------------- */
  var opfsRoot = null;
  var OPFS_OK = false;
  try {
    if (navigator.storage && navigator.storage.getDirectory) {
      navigator.storage.getDirectory().then(function (dir) {
        opfsRoot = dir;
        OPFS_OK = true;
        cleanupOpfs();
      }, function () {});
    }
  } catch (e) {}

  /** 上次会话没来得及删的录制分片（页面被直接关掉），超过一天清掉 */
  function cleanupOpfs() {
    try {
      if (!opfsRoot || typeof opfsRoot.values !== 'function') return;
      opfsRoot.values().then(function (it) {
        var step = function () {
          it.next().then(function (r) {
            if (r.done) return;
            var fh = r.value;
            fh.getFile().then(function (f) {
              if (f.name.indexOf(OPFS_PREFIX) === 0 && Date.now() - f.lastModified > 86400000) {
                opfsRoot.removeEntry(f.name).catch(function () {});
              }
            }).catch(function () {});
            step();
          }, function () {});
        };
        step();
      }).catch(function () {});
    } catch (e) {}
  }

  function concatSeg(seg) {
    var n = 0;
    for (var i = 0; i < seg.length; i++) n += seg[i].byteLength;
    var out = new Uint8Array(n);
    var off = 0;
    for (var j = 0; j < seg.length; j++) {
      out.set(seg[j], off);
      off += seg[j].byteLength;
    }
    return out.buffer;
  }

  /** 把攒够 8MB 的内存段写成 OPFS 分片文件；失败就地截断，退不回内存（前段已在盘上） */
  function flushBucket(b) {
    if (!b.segBytes || b.failed) return;
    var seg = b.seg;
    var no = b.segNo++;
    b.seg = [];
    b.segBytes = 0;
    b.wq = b.wq.then(function () {
      return b.dir.getFileHandle(b.name + no + '.bin', { create: true })
        .then(function (h) { return h.createWritable(); })
        .then(function (w) {
          var p = Promise.resolve();
          for (var i = 0; i < seg.length; i++) {
            (function (u8) {
              p = p.then(function () { return w.write(u8); });
            })(seg[i]);
          }
          return p.then(function () { return w.close(); });
        });
    }).catch(function (e) {
      b.failed = true;
      if (b.rec) b.rec.truncated = true;
    });
  }

  /**
   * 丢掉一条录制：内存里的段、已写盘的分片、以及后续还会往里塞的数据。
   * 录制结束（导出完成、用户放弃、页面卸载）后就该走这里，别让几 GB 的分片留在站点磁盘区。
   */
  function dropRec(rec) {
    if (!rec) return;
    rec.dead = true;
    rec.buffers.forEach(function (b) {
      b.dead = true;
      b.seg = [];
      b.segBytes = 0;
      if (!b.spill || !b.dir) return;
      // 等在途的写盘排完再删，否则删完又被写回来
      b.wq.then(function () {
        for (var j = 0; j < b.segNo; j++) {
          (function (nm) {
            b.dir.removeEntry(nm).catch(function () {});
          })(b.name + j + '.bin');
        }
      }).catch(function () {});
    });
    rec.buffers.clear();
    rec.total = 0;
    RECS.delete(rec.id);
  }

  /** 页面要走了：所有录制都不可能再导出，一起清掉 */
  function dropAllRecs() {
    var list = [];
    RECS.forEach(function (r) { list.push(r); });
    for (var i = 0; i < list.length; i++) dropRec(list[i]);
    STATIC_BLOBS.clear();
  }

  // 页面卸载时把分片删掉；进往返缓存（BFCache）的还会回来，内存里的录制也还在，先别动
  try {
    window.addEventListener('pagehide', function (e) {
      if (e && e.persisted) return;
      try {
        dropAllRecs();
      } catch (err) {}
    });
  } catch (e) {}

  function emit(kind, data) {
    try {
      window.postMessage({ __vf: 'event', kind: kind, data: data }, '*');
    } catch (e) {}
  }

  /* ---------------- 单页应用的路由变化 ----------------
   * 文档没有重载，但地址变了（换了一集、一个视频），上一页的嗅探结果该退场。
   * 这里只负责通报，判定与清理都放在后台，页面侧不持有列表状态。
   */
  var routeWatched = false;
  function watchRoute() {
    if (routeWatched) return;
    routeWatched = true;
    var lastHref = location.href;
    function announce() {
      var now = location.href;
      if (now === lastHref) return;
      lastHref = now;
      // 换了路由就是新页面：去重集合清空，新页面的媒体才有机会再报一次
      reported.clear();
      emit('nav', { url: now });
      // 单页应用换集之后才插入的结构化数据，等 DOM 落定再读一遍
      setTimeout(function () {
        try {
          scanLdJson();
        } catch (e) {}
      }, 900);
    }
    try {
      ['pushState', 'replaceState'].forEach(function (name) {
        var orig = history[name];
        if (typeof orig !== 'function') return;
        history[name] = function () {
          var ret = orig.apply(this, arguments);
          try {
            announce();
          } catch (e) {}
          return ret;
        };
      });
      window.addEventListener('popstate', announce);
      window.addEventListener('hashchange', announce);
    } catch (e) {}
  }

  function absUrl(u) {
    try {
      return new URL(u, document.baseURI).href;
    } catch (e) {
      return String(u);
    }
  }

  function report(url, extra) {
    try {
      if (!url) return;
      var s = String(url);
      if (s.indexOf('data:') === 0 || s.indexOf('blob:') === 0) return;
      var u = absUrl(s);
      if (!/^https?:/i.test(u)) return;
      if (NON_MEDIA_RE.test(u)) return;
      if (reported.has(u)) return;
      if (SEG_RE.test(u) && !/m3u8/i.test(u)) return;
      // 扩展名缺失时的启发式：路径/查询里带 HLS 特征词（部分 CDN 用无扩展名 URL）
      var loose = /(?:^|[/?&=._-])(?:m3u8|m3u|mpegurl)(?:[/?&=._-]|$)/i.test(u);
      // 只有真正的媒体 content-type 才算数，否则每个 JSON/HTML 响应都会混进列表
      var mime = String((extra && extra.mime) || '').toLowerCase();
      var mediaMime = /^(video|audio)\//.test(mime) || /mpegurl|dash\+xml|mp2t|iso\.segment/.test(mime);
      if (!MEDIA_RE.test(u) && !loose && !mediaMime) return;
      if (reported.size > 400) return;
      reported.add(u);
      var payload = { url: u, type: guessType(u, (extra && extra.mime) || ''), from: 'page' };
      if (extra) for (var k in extra) payload[k] = extra[k];
      emit('media', payload);
    } catch (e) {}
  }

  /* ---------------- 接口响应体嗅探 ---------------- */
  // 站点通常在播放前先用 API 拿到视频清单（X 的 video_info.variants 就是），
  // 从 JSON 里直接提取地址比等播放器请求更可靠。
  //
  // 判据只看响应本身：content-type 是 JSON（或有站点用 text/plain 包 JSON）。
  // 不按接口地址猜——地址形态没有边界，X 是 /i/api/graphql，BBC 是
  // /mediaselector/6/select/.../format/json/，还有站叫 /playback、/player/config、
  // /watch/av123。任何一份地址白名单都迟早漏掉下一次遇到的站点，而漏掉的那一站
  // 就只剩下载不出东西的清单。正文扫描的开销可以忽略：sniffJson 开头先做子串早退，
  // 不含 m3u8/mp4 的正文扫一遍就走完。
  function isJsonBody(ct) {
    var m = String(ct || '').toLowerCase();
    if (!m) return false;
    return m.indexOf('json') >= 0 || /^text\/plain/.test(m);
  }

  function sniffJson(text) {
    try {
      if (!text || text.length > 4 * 1024 * 1024) return;
      if (text.indexOf('m3u8') < 0 && text.indexOf('.mp4') < 0) return;
      // JSON 里斜杠常被转义成 \/
      var s = text.replace(/\\\//g, '/');
      // 协议相对的地址（"//cdn.example.com/a.m3u8"）同样常见，交给 absUrl 补协议
      var re = /(?:https?:)?\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi;
      var m;
      var n = 0;
      while ((m = re.exec(s)) && n < 40) {
        n++;
        report(m[0], { from: 'api' });
      }
    } catch (e) {}
  }

  function guessType(url, mime) {
    var m = (mime || '').toLowerCase();
    if (/mpegurl|m3u/.test(m)) return 'hls';
    if (/\.m3u8?(?:[?#]|$)/i.test(url)) return 'hls';
    if (/dash\+xml/.test(m)) return 'dash';
    // 资源计时通道拿不到 content-type，只能按地址认：.mpd 一律是清单，后台会拦掉，
    // 归成 file 的话它会以「直链」的身份混进列表（下载只得到一份 XML）
    if (/\.mpd(?:[?#]|$)/i.test(url)) return 'dash';
    return 'file';
  }

  /* ---------------- fetch ---------------- */
  try {
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input, init) {
        var url = null;
        try {
          url = typeof input === 'string' ? input : (input && input.url) || '';
        } catch (e) {}
        try {
          if (url) report(url, { via: 'fetch' });
        } catch (e) {}
        var p = origFetch.apply(this, arguments);
        try {
          return p.then(function (res) {
            try {
              var ct = res.headers.get('content-type') || '';
              if (ct && url) report(url, { mime: ct.split(';')[0], type: guessType(url, ct), via: 'fetch' });
              // 接口 JSON 里常带视频清单，顺带扒一遍
              if (res.ok && isJsonBody(ct)) {
                var cl = parseInt(res.headers.get('content-length') || '0', 10);
                if (!cl || cl < 4 * 1024 * 1024) res.clone().text().then(sniffJson, function () {});
              }
            } catch (e) {}
            return res;
          });
        } catch (e) {
          return p;
        }
      };
    }
  } catch (e) {}

  /* ---------------- XHR ---------------- */
  try {
    var XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (XHR && XHR.open) {
      var origOpen = XHR.open;
      var origSend = XHR.send;
      XHR.open = function (method, url) {
        try {
          this.__vfUrl = url;
        } catch (e) {}
        return origOpen.apply(this, arguments);
      };
      XHR.send = function () {
        var self = this;
        try {
          report(self.__vfUrl, { via: 'xhr' });
          self.addEventListener('load', function () {
            try {
              var ct = self.getResponseHeader('content-type') || '';
              if (ct) report(self.__vfUrl, { mime: ct.split(';')[0], type: guessType(self.__vfUrl, ct), via: 'xhr' });
              if (isJsonBody(ct)) {
                try {
                  if (self.responseType === '' || self.responseType === 'text') {
                    if (typeof self.responseText === 'string') sniffJson(self.responseText);
                  } else if (self.responseType === 'json' && self.response) {
                    sniffJson(JSON.stringify(self.response));
                  }
                } catch (e) {}
              }
            } catch (e) {}
          });
        } catch (e) {}
        return origSend.apply(this, arguments);
      };
    }
  } catch (e) {}

  /* ---------------- createObjectURL ---------------- */
  try {
    var origCreate = URL.createObjectURL;
    if (origCreate) {
      URL.createObjectURL = function (obj) {
        var url = origCreate.apply(this, arguments);
        try {
          if (typeof MediaSource !== 'undefined' && obj instanceof MediaSource) {
            var rec = recFor(obj);
            emit('blob', { url: url, recId: rec.id, kind: 'mediasource', mime: rec.mime || '' });
          } else if (obj instanceof Blob && /^(video|audio)\//i.test(obj.type || '')) {
            var id = 's' + ++recSeq;
            STATIC_BLOBS.set(id, obj);
            emit('blob', { url: url, recId: id, kind: 'blob', mime: obj.type, size: obj.size });
          }
        } catch (e) {}
        return url;
      };
    }
  } catch (e) {}

  /* ---------------- MediaSource 录制 ---------------- */
  function recFor(ms) {
    var r = MS_REC.get(ms);
    if (!r) {
      r = {
        id: 'r' + ++recSeq,
        mime: '',
        buffers: new Map(),
        bufSeq: 0,
        total: 0,
        truncated: false,
        createdAt: Date.now()
      };
      MS_REC.set(ms, r);
      RECS.set(r.id, r);
      emit('mse-open', { recId: r.id });
    }
    return r;
  }

  try {
    var MSProto = window.MediaSource && window.MediaSource.prototype;
    if (MSProto && MSProto.addSourceBuffer) {
      var origAddSB = MSProto.addSourceBuffer;
      MSProto.addSourceBuffer = function (mime) {
        var sb = origAddSB.call(this, mime);
        try {
          var rec = recFor(this);
          // 这条录制已经导出并丢弃，别再挂新的缓冲，否则分片又会悄悄堆回磁盘
          if (rec.dead) return sb;
          if (!rec.mime) rec.mime = mime;
          var bucket = {
            mime: mime, parts: [], size: 0,
            // 磁盘溢写可用就落盘，内存里只留未满 8MB 的当前段
            spill: OPFS_OK && !!opfsRoot,
            dir: opfsRoot,
            name: OPFS_PREFIX + rec.id + '-' + rec.bufSeq + '-',
            seg: [], segBytes: 0, segNo: 0,
            wq: Promise.resolve(), failed: false,
            rec: rec
          };
          rec.buffers.set(++rec.bufSeq, bucket);
          rec.os = rec.os || [];
          rec.os.push({ t: Date.now(), k: rec.bufSeq, n: 0 });

          var origAppend = sb.appendBuffer;
          sb.appendBuffer = function (data) {
            try {
              if (data && !bucket.dead && !rec.dead) {
                var u8 = null;
                if (data instanceof ArrayBuffer) {
                  u8 = new Uint8Array(data.slice(0));
                } else if (ArrayBuffer.isView(data)) {
                  u8 = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
                }
                if (u8 && u8.byteLength) {
                  if (bucket.spill && !bucket.failed) {
                    // 落盘模式：内存只攒一个 8MB 段，攒满写盘释放
                    bucket.seg.push(u8);
                    bucket.segBytes += u8.byteLength;
                    bucket.size += u8.byteLength;
                    rec.total += u8.byteLength;
                    if (bucket.segBytes >= SEG_BYTES) flushBucket(bucket);
                  } else if (!bucket.spill) {
                    // 内存模式：老环境的兜底，保留 400MB 保护
                    if (rec.total < MAX_REC_BYTES) {
                      bucket.parts.push(u8);
                      bucket.size += u8.byteLength;
                      rec.total += u8.byteLength;
                      if (rec.total >= MAX_REC_BYTES) rec.truncated = true;
                    }
                  }
                  // 溢写中途失败（磁盘配额）的桶不再收数据，truncated 已标记
                  emit('mse-progress', { recId: rec.id, total: rec.total, mime: rec.mime, truncated: rec.truncated });
                }
              }
            } catch (e) {}
            return origAppend.apply(this, arguments);
          };
        } catch (e) {}
        return sb;
      };
    }
  } catch (e) {}

  /* ---------------- 媒体元素 src 关联 ---------------- */
  try {
    var desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
    if (desc && desc.set) {
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function (v) {
          try {
            if (typeof v === 'string' && /^(https?:)?\/\//i.test(v)) {
              report(v, { from: 'player-src' });
            }
          } catch (e) {}
          return desc.set.call(this, v);
        }
      });
    }
  } catch (e) {}

  /* ---------------- 资源计时兜底 ---------------- */
  // 有些播放器的播放列表请求不走 window.fetch / XHR（在 worker 里、或早于本脚本执行），
  // 但一定会出现在 Resource Timing 里，这里定期扫一遍作为第三条通道。
  try {
    var perfSeen = new Set();
    var lastScan = 0;
    var scanPerf = function (force) {
      var now = Date.now();
      if (!force && now - lastScan < 800) return;
      lastScan = now;
      try {
        var es = performance.getEntriesByType('resource');
        var n = Math.min(es.length, 4000);
        for (var i = 0; i < n; i++) {
          var name = es[i].name;
          if (!name || perfSeen.has(name)) continue;
          perfSeen.add(name);
          if (name.indexOf('http') !== 0) continue;
          if (MEDIA_RE.test(name) || /(?:^|[/?&=._-])(?:m3u8|m3u)(?:[/?&=._-]|$)/i.test(name)) {
            report(name, { from: 'perf' });
          }
        }
      } catch (e) {}
    };
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        new PerformanceObserver(function () { scanPerf(false); }).observe({ entryTypes: ['resource'] });
      } catch (e) {}
    }
    setTimeout(function () { scanPerf(true); }, 1200);
    setInterval(function () { scanPerf(false); }, 2500);
  } catch (e) {}

  /* ---------------- 上线通报 ---------------- */
  // 让扩展侧知道 MAIN world 的 hook 确实装上了（诊断用）
  try {
    emit('ready', { url: location.href, href: document.baseURI });
    watchRoute();
  } catch (e) {}

  /* ---------------- 导出协议 ---------------- */
  function pickBucket(rec) {
    var best = null;
    var bestKey = 0;
    rec.buffers.forEach(function (b, k) {
      if (!best || b.size > best.size) {
        best = b;
        bestKey = k;
      }
    });
    return { bucket: best, key: bestKey };
  }

  function summarize(rec) {
    var pick = pickBucket(rec);
    var list = [];
    rec.buffers.forEach(function (b, k) {
      list.push({
        key: k, mime: b.mime || '', bytes: b.size,
        parts: b.spill ? b.segNo + (b.segBytes ? 1 : 0) : b.parts.length,
        spill: b.spill && !b.failed
      });
    });
    var pk = pick.bucket;
    return {
      recId: rec.id,
      mime: rec.mime,
      total: rec.total,
      truncated: rec.truncated,
      createdAt: rec.createdAt,
      buffers: rec.buffers.size,
      parts: pk ? (pk.spill ? pk.segNo + (pk.segBytes ? 1 : 0) : pk.parts.length) : 0,
      bytes: pk ? pk.size : 0,
      bucketMime: pk ? pk.mime : '',
      buckets: list
    };
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || d.__vf !== 'cmd') return;
    var id = d.id;
    var reply = function (payload) {
      try {
        payload.__vf = 'reply';
        payload.id = id;
        window.postMessage(payload, '*');
      } catch (e) {}
    };

    try {
      if (d.cmd === 'list') {
        reply({ ok: true, recs: Array.from(RECS.values()).map(summarize) });
        return;
      }
      if (d.cmd === 'info') {
        var rec = RECS.get(d.recId);
        if (rec) return reply({ ok: true, info: summarize(rec) });
        var blob = STATIC_BLOBS.get(d.recId);
        if (blob) return reply({ ok: true, info: { recId: d.recId, mime: blob.type, total: blob.size, bytes: blob.size, parts: 1, buffers: 1, static: true } });
        return reply({ ok: false, error: '记录不存在' });
      }
      if (d.cmd === 'chunk') {
        var st = STATIC_BLOBS.get(d.recId);
        if (st) {
          if (d.index > 0) return reply({ ok: true, done: true });
          st.arrayBuffer().then(function (ab) {
            reply({ ok: true, data: ab, mime: st.type, last: true });
          }, function (e) {
            reply({ ok: false, error: String(e) });
          });
          return;
        }
        var r2 = RECS.get(d.recId);
        if (!r2) return reply({ ok: false, error: '录制丢失（页面可能已刷新）' });
        var pick = d.bucket != null && r2.buffers.has(d.bucket)
          ? { bucket: r2.buffers.get(d.bucket), key: d.bucket }
          : pickBucket(r2);
        if (!pick.bucket) return reply({ ok: false, error: '暂无录制数据' });
        var b = pick.bucket;
        var i = d.index | 0;
        if (b.spill) {
          // 磁盘模式：index 指向已写盘的分段，最后一段是还在内存里的尾巴
          if (i < b.segNo) {
            b.wq.then(function () {
              return b.dir.getFileHandle(b.name + i + '.bin', { create: false })
                .then(function (h) { return h.getFile(); })
                .then(function (f) { return f.arrayBuffer(); })
                .then(function (ab) {
                  reply({ ok: true, data: ab, mime: b.mime, last: !!(i === b.segNo - 1 && !b.segBytes), index: i });
                });
            }).catch(function (e) {
              reply({ ok: false, error: String(e && e.message || e) });
            });
            return;
          }
          if (i === b.segNo && b.segBytes) {
            reply({ ok: true, data: concatSeg(b.seg), mime: b.mime, last: true, index: i });
            return;
          }
          return reply({ ok: true, done: true });
        }
        if (i >= b.parts.length) return reply({ ok: true, done: true });
        reply({
          ok: true,
          data: b.parts[i].slice().buffer,
          mime: b.mime,
          last: i === b.parts.length - 1,
          index: i
        });
        return;
      }
      if (d.cmd === 'drop') {
        var rd = RECS.get(d.recId);
        if (rd) dropRec(rd);
        STATIC_BLOBS.delete(d.recId);
        return reply({ ok: true });
      }
      reply({ ok: false, error: 'unknown cmd' });
    } catch (e) {
      reply({ ok: false, error: String(e && e.message || e) });
    }
  });

  /* ---------------- 结构化数据里的完整源 ---------------- */
  // 分轨播放器（DASH）交给播放器的是一堆纯视频、纯音频文件，同一部片子会被拆成
  // 七八条几百 KB 的碎片地址；页面上真正完整带声音的那一份，常常只写在 schema.org
  // 的 VideoObject.contentUrl 里（CNN 的 1080p 完整 mp4 含 AAC，就只在这里出现）。
  // 名单不长，扫一遍不费什么成本；地址交后台与其他源一起归并。
  var scanLdJson = function () {
    try {
      var els = document.querySelectorAll('script[type="application/ld+json"]');
      for (var i = 0; i < els.length; i++) {
        var txt = els[i].textContent || '';
        if (txt.indexOf('.mp4') < 0) continue;
        var data;
        try {
          data = JSON.parse(txt);
        } catch (e) {
          continue;
        }
        var stack = [data];
        var n = 0;
        while (stack.length && n < 400) {
          n++;
          var o = stack.pop();
          if (!o || typeof o !== 'object') continue;
          if (Array.isArray(o)) {
            for (var j = 0; j < o.length; j++) stack.push(o[j]);
            continue;
          }
          var cu = o.contentUrl;
          if (typeof cu === 'string' && /\.mp4(?:[?#]|$)/i.test(cu)) {
            report(cu, { from: 'ldjson', mime: 'video/mp4' });
          }
          for (var k in o) {
            var v = o[k];
            if (v && typeof v === 'object') stack.push(v);
          }
        }
      }
    } catch (e) {}
  };

  // 启动时把已有媒体元素里的 Blob（页面静态 blob）报一遍
  setTimeout(function () {
    try {
      var els = document.querySelectorAll('video, audio');
      for (var i = 0; i < els.length; i++) {
        var src = els[i].currentSrc || els[i].src || '';
        if (/^(https?:)?\/\//i.test(src)) report(src, { from: 'dom' });
      }
    } catch (e) {}
    scanLdJson();
  }, 1200);

  // 播放器常常在首屏之后才把自己那段结构化数据插进来（CNN 的视频组件约 1.4s 才挂上），
  // 只按固定时刻扫两次会漏掉更晚插入的页面。改成盯着 DOM 里新出现的节点，
  // 同时保留几个常见时刻兜底；扫描本身很轻（一个 querySelectorAll + 关键字判断）。
  (function watchStructured() {
    var pending = false;
    function kick() {
      if (pending) return;
      pending = true;
      setTimeout(function () {
        pending = false;
        try {
          scanLdJson();
        } catch (e) {}
      }, 400);
    }
    try {
      var mo = new MutationObserver(kick);
      // document_start 时 documentElement 可能还没建好，挂在 document 上一样能收子树变更
      mo.observe(document.documentElement || document, { childList: true, subtree: true });
      // 页面稳定之后再拆掉：路由变化有自己的通知，晚于这个时刻才插入的视频不常见
      setTimeout(function () {
        try {
          mo.disconnect();
        } catch (e) {}
      }, 20000);
    } catch (e) {}
    [1200, 3000, 6000].forEach(function (ms) {
      setTimeout(kick, ms);
    });
  })();
})();
