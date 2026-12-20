'use strict';
/* 个人工作台「复盘」模块 — 由认知复盘库（cognition-review-site）搬入。
   数据形状：{ updatedAt: 毫秒, partitions: [...], entries: [...] }
   partitions/entries 内部字段沿用旧应用（id/name/createdAt/updatedAt/deleted 墓碑；
   条目 title/date/partitionId/judgment/basis/result/lesson/images/suggestedPartition/source），
   旧 Gist 单文件、切块拼回、旧 JSON 导出均可原样导入。
   持久化/同步由工作台外壳负责，本模块所有变更走 ctx.setData。 */
(function () {
  var INBOX_ID = 'inbox';
  var MAX_IMAGES = 3;        /* 每条最多 3 张图片 */
  var IMG_MAX_EDGE = 1280;   /* 压缩后最长边 px */
  var IMG_JPEG_QUALITY = 0.7;
  var IMG_MAX_BYTES = 300 * 1024; /* 新图压缩上限 300KB；已有图片不动 */
  var GIST_FILE = 'cognition-review-data.json';
  var GIST_CHUNK_RE = /^cognition-review-data-(\d+)\.json$/;
  var GIST_MANIFEST_FORMAT = 'cognition-review-chunked-v1';

  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
  function nowISO() { return new Date().toISOString(); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

  /* ---------- 纯逻辑 ---------- */

  function emptyData() {
    var t = nowISO();
    return { updatedAt: 0, partitions: [{ id: INBOX_ID, name: '收件箱', createdAt: t, updatedAt: t }], entries: [] };
  }

  function isValidShape(s) {
    return isObj(s) && Array.isArray(s.partitions) && Array.isArray(s.entries);
  }

  /* 条目图片：旧数据没有 images 字段时按空数组；只保留 data URL，最多 3 张（显示/编辑用，导入不裁剪）。 */
  function entryImages(e) {
    if (!e || !Array.isArray(e.images)) return [];
    return e.images.filter(function (x) { return typeof x === 'string' && x.indexOf('data:image/') === 0; }).slice(0, MAX_IMAGES);
  }
  function addImages(existing, incoming) {
    var cur = entryImages({ images: existing });
    var room = Math.max(0, MAX_IMAGES - cur.length);
    return cur.concat(entryImages({ images: incoming }).slice(0, room));
  }
  function removeImageAt(images, i) {
    var cur = entryImages({ images: images });
    if (i >= 0 && i < cur.length) cur.splice(i, 1);
    return cur;
  }
  /* data URL 实际字节数（base64 还原后）。 */
  function dataUrlBytes(url) {
    var i = String(url || '').indexOf(',');
    var b64 = i >= 0 ? String(url).slice(i + 1) : String(url || '');
    var pad = b64.slice(-2) === '==' ? 2 : (b64.slice(-1) === '=' ? 1 : 0);
    return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
  }
  /* 画布重编码压到 maxBytes 内：先逐档降 JPEG 质量，还超就等比缩尺寸再试，
     直到达标（极小尺寸必然达标）。只用于新添加的图片。 */
  function encodeCanvasUnderLimit(canvas, maxBytes, createCanvas, startQuality) {
    var make = createCanvas || function () { return document.createElement('canvas'); };
    var qualities = [startQuality || IMG_JPEG_QUALITY, 0.6, 0.5, 0.42, 0.35, 0.3]
      .filter(function (q, i, arr) { return q <= (startQuality || IMG_JPEG_QUALITY) && arr.indexOf(q) === i; });
    var cur = canvas, best = null;
    for (;;) {
      for (var i = 0; i < qualities.length; i++) {
        var url = cur.toDataURL('image/jpeg', qualities[i]);
        if (!best || dataUrlBytes(url) < dataUrlBytes(best)) best = url;
        if (dataUrlBytes(url) <= maxBytes) return url;
      }
      if (Math.max(cur.width, cur.height) <= 96) return best;
      var next = make();
      next.width = Math.max(1, Math.round(cur.width * 0.8));
      next.height = Math.max(1, Math.round(cur.height * 0.8));
      var c2d = next.getContext('2d');
      c2d.fillStyle = '#fff';
      c2d.fillRect(0, 0, next.width, next.height);
      c2d.drawImage(cur, 0, 0, next.width, next.height);
      cur = next;
      qualities = [0.6, 0.5, 0.42, 0.35, 0.3];
    }
  }
  /* 压缩目标尺寸：最长边压到 maxEdge，等比缩放，不放大。 */
  function fitDimensions(w, h, maxEdge) {
    var scale = Math.min(1, maxEdge / Math.max(w, h));
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  }

  function livePartitions(data) {
    return ((data && data.partitions) || []).filter(function (p) { return p && !p.deleted; });
  }
  function liveEntries(data) {
    var ok = {};
    livePartitions(data).forEach(function (p) { ok[p.id] = true; });
    return ((data && data.entries) || [])
      .filter(function (e) { return e && !e.deleted; })
      .map(function (e) { return ok[e.partitionId] ? e : Object.assign({}, e, { partitionId: INBOX_ID }); });
  }
  function searchEntries(entries, kw) {
    kw = (kw || '').trim().toLowerCase();
    if (!kw) return entries;
    return entries.filter(function (e) {
      return [e.title, e.judgment, e.basis, e.result, e.lesson, e.suggestedPartition]
        .some(function (v) { return (v || '').toLowerCase().indexOf(kw) !== -1; });
    });
  }

  function summary(data) {
    if (!data || !Array.isArray(data.entries)) return { count: 0 };
    return { count: data.entries.filter(function (e) { return e && !e.deleted; }).length };
  }

  /* 合并：按 id 对齐，updatedAt 新的胜出；deleted:true 为墓碑，防同步复活（沿用旧应用）。 */
  function mergeList(a, b) {
    var map = new Map();
    (a || []).concat(b || []).forEach(function (item) {
      if (!item || !item.id) return;
      var old = map.get(item.id);
      if (!old || String(item.updatedAt || '') >= String(old.updatedAt || '')) map.set(item.id, item);
    });
    return Array.from(map.values());
  }
  function ensureInbox(partitions) {
    var inbox = null;
    partitions.forEach(function (p) { if (p && p.id === INBOX_ID) inbox = p; });
    if (!inbox) {
      var t = nowISO();
      partitions.push({ id: INBOX_ID, name: '收件箱', createdAt: t, updatedAt: t });
    } else if (inbox.deleted) {
      inbox.deleted = false; /* 收件箱被墓碑时复活，否则条目无处落 */
    }
    return partitions;
  }
  function mergeData(a, b) {
    var partitions = ensureInbox(mergeList(a && a.partitions, b && b.partitions).map(clone));
    var entries = mergeList(a && a.entries, b && b.entries).map(function (e) {
      var c = clone(e);
      c.images = entryImages(c);
      return c;
    });
    return { updatedAt: Math.max((a && a.updatedAt) || 0, (b && b.updatedAt) || 0), partitions: partitions, entries: entries };
  }

  function fnv1a(text) {
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  function chunkFileName(i) { return 'cognition-review-data-' + String(i).padStart(3, '0') + '.json'; }

  /* 从候选对象里取出旧状态 {partitions, entries}，取不到返回 null。
     兼容：状态对象本身 / 只有 entries 的导出或种子 / {modules:{review}} / {review} 包装 /
     Gist API 返回的 {files:{...}}（旧单文件或切块 manifest+块）/ manifest 带块文本数组。 */
  function extractLegacyState(obj, depth) {
    if (!obj || depth > 4) return null;
    if (typeof obj === 'string') {
      try { return extractLegacyState(JSON.parse(obj), depth + 1); } catch (e) { return null; }
    }
    if (Array.isArray(obj)) {
      /* 纯条目数组 */
      if (obj.length && obj.every(function (e) { return isObj(e) && ('title' in e || 'judgment' in e); })) {
        return { partitions: [], entries: obj };
      }
      return obj.length === 0 ? null : null;
    }
    if (!isObj(obj)) return null;
    if (isValidShape(obj)) return obj;
    if (Array.isArray(obj.entries)) return { partitions: Array.isArray(obj.partitions) ? obj.partitions : [], entries: obj.entries, updatedAt: obj.updatedAt };
    if (isObj(obj.modules) && obj.modules.review) return extractLegacyState(obj.modules.review, depth + 1);
    if (obj.review) return extractLegacyState(obj.review, depth + 1);
    if (obj.data) return extractLegacyState(obj.data, depth + 1);
    /* 切块 manifest + 块文本（chunks 为数组时） */
    if (obj.format === GIST_MANIFEST_FORMAT && Array.isArray(obj.chunks)) {
      return parseChunked(obj, obj.chunks);
    }
    /* Gist API 对象：files 里有主文件（旧单文件状态或 manifest）+ 切块文件 */
    if (isObj(obj.files) && (obj.files[GIST_FILE] || Object.keys(obj.files).some(function (n) { return GIST_CHUNK_RE.test(n); }))) {
      var main = obj.files[GIST_FILE];
      var mainText = main && typeof main.content === 'string' ? main.content : null;
      if (mainText == null) return null; /* 内容被截断且无原文，无法识别 */
      var parsed;
      try { parsed = JSON.parse(mainText); } catch (e) { return null; }
      if (isValidShape(parsed)) return parsed;
      if (parsed && parsed.format === GIST_MANIFEST_FORMAT && Number.isInteger(parsed.chunks) && parsed.chunks >= 1) {
        var parts = [];
        for (var i = 0; i < parsed.chunks; i++) {
          var f = obj.files[chunkFileName(i)];
          if (!f || typeof f.content !== 'string') return null;
          parts.push(f.content);
        }
        return parseChunked(parsed, parts);
      }
      return null;
    }
    return null;
  }
  function parseChunked(manifest, parts) {
    if (!parts.every(function (p) { return typeof p === 'string'; })) return null;
    var text = parts.join('');
    if (typeof manifest.length === 'number' && text.length !== manifest.length) return null;
    if (manifest.hash && fnv1a(text) !== manifest.hash) return null;
    var state;
    try { state = JSON.parse(text); } catch (e) { return null; }
    return isValidShape(state) ? state : null;
  }

  /* 旧格式 → 本模块数据。分区/条目/图片原样保留（含未知字段与墓碑），不丢字段；
     仅补齐缺失的 id 与收件箱。无法识别返回 null。 */
  function importLegacy(obj) {
    var state = extractLegacyState(obj, 0);
    if (!state) return null;
    var partitions = (state.partitions || []).filter(isObj).map(function (p) {
      var c = clone(p);
      if (!c.id) c.id = uid();
      if (typeof c.name !== 'string' || !c.name) c.name = c.id === INBOX_ID ? '收件箱' : '未命名分区';
      return c;
    });
    var seen = {};
    partitions = partitions.filter(function (p) { if (seen[p.id]) return false; seen[p.id] = true; return true; });
    ensureInbox(partitions);
    var entries = (state.entries || []).filter(isObj).map(function (e) {
      var c = clone(e);
      if (!c.id) c.id = uid();
      return c;
    });
    var updatedAt = 0;
    if (typeof state.updatedAt === 'number' && state.updatedAt > 0) updatedAt = state.updatedAt;
    partitions.concat(entries).forEach(function (item) {
      var t = Date.parse(item.updatedAt || '');
      if (!isNaN(t) && t > updatedAt) updatedAt = t;
    });
    return { updatedAt: updatedAt, partitions: partitions, entries: entries };
  }

  /* 规范化外壳给的数据：null/不合法 → 空数据（只读视图，不回写）。 */
  function normalize(data) {
    if (!isValidShape(data)) {
      var imported = importLegacy(data);
      return imported || emptyData();
    }
    var copy = clone(data);
    if (typeof copy.updatedAt !== 'number') copy.updatedAt = 0;
    ensureInbox(copy.partitions);
    return copy;
  }

  /* ---------- UI ---------- */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function mount(container, ctx) {
    var current = normalize(ctx.getData());
    var currentPartition = INBOX_ID;
    var editingId = null;
    var editingImages = [];

    function toast(msg) {
      if (ctx && typeof ctx.toast === 'function') ctx.toast(msg);
      else if (typeof alert !== 'undefined') alert(msg);
    }
    /* 外壳若在挂载后写入更新数据（同步合并等），updatedAt 更大时采纳。 */
    function adoptIfNewer() {
      var fresh = ctx.getData();
      if (fresh && typeof fresh.updatedAt === 'number' && fresh.updatedAt > (current.updatedAt || 0)) {
        current = normalize(fresh);
      }
    }
    function commit(mutator) {
      adoptIfNewer();
      var next = clone(current);
      mutator(next);
      current = next;
      ctx.setData(clone(next));
      render();
    }

    container.innerHTML =
      '<div class="mod-review">' +
        '<div class="rv-toolbar">' +
          '<input class="rv-search" type="search" placeholder="搜索条目" aria-label="搜索条目">' +
          '<button type="button" class="rv-btn" data-act="export">导出 JSON</button>' +
          '<label class="rv-btn rv-file-btn">导入 JSON<input class="rv-import" type="file" accept=".json,application/json" hidden></label>' +
          '<button type="button" class="rv-btn rv-primary" data-act="add-entry">＋ 记一条</button>' +
        '</div>' +
        '<nav class="rv-chips" aria-label="分区"></nav>' +
        '<div class="rv-part-actions">' +
          '<button type="button" class="rv-btn rv-small" data-act="add-part">＋ 新建分区</button>' +
          '<button type="button" class="rv-btn rv-small" data-act="rename-part">改名</button>' +
          '<button type="button" class="rv-btn rv-small" data-act="delete-part">删除分区</button>' +
        '</div>' +
        '<main class="rv-list"></main>' +
        '<div class="rv-modal rv-hidden" data-role="editor">' +
          '<div class="rv-sheet" role="dialog" aria-modal="true">' +
            '<h2 class="rv-sheet-title">条目</h2>' +
            '<label class="rv-field">标题<input class="rv-f-title" type="text" placeholder="一句话标题"></label>' +
            '<div class="rv-row">' +
              '<label class="rv-field">日期<input class="rv-f-date" type="date"></label>' +
              '<label class="rv-field">分区<select class="rv-f-partition"></select></label>' +
            '</div>' +
            '<label class="rv-field">当时的判断<textarea class="rv-f-judgment" rows="3"></textarea></label>' +
            '<label class="rv-field">依据<textarea class="rv-f-basis" rows="3"></textarea></label>' +
            '<label class="rv-field">后来结果<textarea class="rv-f-result" rows="3" placeholder="还不知道就写：待验证"></textarea></label>' +
            '<label class="rv-field">修正或教训<textarea class="rv-f-lesson" rows="3"></textarea></label>' +
            '<div class="rv-img-block">' +
              '<div class="rv-img-head"><span>图片</span>' +
              '<label class="rv-btn rv-small rv-file-btn" data-role="add-image-btn">添加图片<input class="rv-f-images" type="file" accept="image/*" multiple hidden></label></div>' +
              '<div class="rv-thumb-row"></div>' +
            '</div>' +
            '<div class="rv-meta"></div>' +
            '<div class="rv-sheet-btns">' +
              '<button type="button" class="rv-btn rv-danger rv-hidden" data-act="delete-entry">删除条目</button>' +
              '<span class="rv-spacer"></span>' +
              '<button type="button" class="rv-btn" data-act="cancel-entry">取消</button>' +
              '<button type="button" class="rv-btn rv-primary" data-act="save-entry">保存</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="rv-lightbox rv-hidden" data-role="lightbox">' +
          '<button type="button" class="rv-lightbox-close" data-act="close-lightbox" aria-label="关闭">×</button>' +
          '<img class="rv-lightbox-img" alt="条目图片">' +
        '</div>' +
      '</div>';

    var root = container.querySelector('.mod-review');
    var $ = function (sel) { return root.querySelector(sel); };

    function render() {
      adoptIfNewer();
      var parts = livePartitions(current);
      if (!parts.some(function (p) { return p.id === currentPartition; })) currentPartition = INBOX_ID;
      var entries = liveEntries(current);
      $('.rv-chips').innerHTML = parts.map(function (p) {
        var n = entries.filter(function (e) { return e.partitionId === p.id; }).length;
        return '<button type="button" class="rv-chip' + (p.id === currentPartition ? ' rv-active' : '') +
          '" data-part="' + esc(p.id) + '">' + esc(p.name) + '<span class="rv-n">' + n + '</span></button>';
      }).join('');

      var kw = $('.rv-search').value;
      var list = searchEntries(entries.filter(function (e) { return e.partitionId === currentPartition; }), kw)
        .sort(function (x, y) {
          return String(y.date || '').localeCompare(String(x.date || '')) ||
                 String(y.updatedAt || '').localeCompare(String(x.updatedAt || ''));
        });

      if (!list.length) {
        $('.rv-list').innerHTML =
          '<div class="rv-empty">' + (kw.trim() ? '没有找到条目' : '暂无条目') +
          '<button type="button" class="rv-btn rv-primary" data-act="add-entry">＋ 记一条</button></div>';
        return;
      }
      $('.rv-list').innerHTML = list.map(function (e) {
        var imgs = entryImages(e);
        return '<article class="rv-card" data-id="' + esc(e.id) + '">' +
          '<h3>' + esc(e.title) +
            (e.suggestedPartition && e.partitionId === INBOX_ID
              ? '<span class="rv-tag">建议：' + esc(e.suggestedPartition) + '</span>' : '') +
          '</h3>' +
          '<span class="rv-date">' + esc(e.date) + '</span>' +
          (e.judgment ? '<p>' + esc(e.judgment) + '</p>' : '') +
          (imgs.length
            ? '<div class="rv-card-thumbs">' + imgs.map(function (src) {
                return '<img class="rv-card-thumb" src="' + esc(src) + '" alt="条目图片" loading="lazy">';
              }).join('') + '</div>'
            : '') +
        '</article>';
      }).join('');
    }

    function openLightbox(src) {
      $('.rv-lightbox-img').src = src;
      $('[data-role="lightbox"]').classList.remove('rv-hidden');
    }
    function closeLightbox() {
      $('[data-role="lightbox"]').classList.add('rv-hidden');
      $('.rv-lightbox-img').removeAttribute('src');
    }

    function renderEditImages() {
      $('.rv-thumb-row').innerHTML = editingImages.map(function (src, i) {
        return '<div class="rv-thumb"><img src="' + esc(src) + '" alt="条目图片" data-i="' + i + '">' +
          '<button type="button" class="rv-thumb-del" data-i="' + i + '" aria-label="删除图片">×</button></div>';
      }).join('');
      var full = editingImages.length >= MAX_IMAGES;
      $('.rv-f-images').disabled = full;
      $('[data-role="add-image-btn"]').classList.toggle('rv-disabled', full);
    }

    function openEntry(id) {
      adoptIfNewer();
      editingId = id || null;
      var e = id ? liveEntries(current).filter(function (x) { return x.id === id; })[0] : null;
      $('.rv-sheet-title').textContent = e ? '条目' : '记一条';
      $('.rv-f-title').value = e ? e.title || '' : '';
      $('.rv-f-date').value = e ? e.date || today() : today();
      $('.rv-f-partition').innerHTML = livePartitions(current).map(function (p) {
        return '<option value="' + esc(p.id) + '"' +
          (p.id === (e ? e.partitionId : currentPartition) ? ' selected' : '') + '>' + esc(p.name) + '</option>';
      }).join('');
      $('.rv-f-judgment').value = e ? e.judgment || '' : '';
      $('.rv-f-basis').value = e ? e.basis || '' : '';
      $('.rv-f-result').value = e ? e.result || '' : '待验证';
      $('.rv-f-lesson').value = e ? e.lesson || '' : '';
      $('.rv-meta').innerHTML = e
        ? [e.suggestedPartition ? '建议分区：' + esc(e.suggestedPartition) : '',
           e.source ? '来源：' + esc(e.source) : ''].filter(Boolean).join('<br>')
        : '';
      editingImages = e ? entryImages(e) : [];
      renderEditImages();
      $('[data-act="delete-entry"]').classList.toggle('rv-hidden', !e);
      $('[data-role="editor"]').classList.remove('rv-hidden');
    }
    function closeEntry() {
      $('[data-role="editor"]').classList.add('rv-hidden');
      editingId = null;
      editingImages = [];
    }

    function saveEntry() {
      var title = $('.rv-f-title').value.trim();
      if (!title) { toast('先填标题'); return; }
      var data = {
        title: title,
        date: $('.rv-f-date').value || today(),
        partitionId: $('.rv-f-partition').value || INBOX_ID,
        judgment: $('.rv-f-judgment').value.trim(),
        basis: $('.rv-f-basis').value.trim(),
        result: $('.rv-f-result').value.trim() || '待验证',
        lesson: $('.rv-f-lesson').value.trim(),
        images: editingImages.slice(),
        updatedAt: nowISO()
      };
      var id = editingId;
      commit(function (next) {
        if (id) {
          var e = next.entries.filter(function (x) { return x.id === id; })[0];
          if (e) Object.assign(e, data);
          else next.entries.push(Object.assign({ id: id, createdAt: nowISO(), source: '本人记录' }, data));
        } else {
          next.entries.push(Object.assign({ id: uid(), createdAt: nowISO(), source: '本人记录' }, data));
        }
      });
      currentPartition = data.partitionId;
      render();
      closeEntry();
    }

    /* 浏览器端压缩：最长边 1280px、JPEG 起步 0.7，再压到 ≤300KB，返回 data URL。 */
    function compressImage(file) {
      var source = null, objectUrl = null;
      function cleanup() {
        if (source && source.close) source.close();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      }
      var load = (typeof createImageBitmap !== 'undefined'
        ? createImageBitmap(file, { imageOrientation: 'from-image' }).catch(function () { return null; })
        : Promise.resolve(null)
      ).then(function (bmp) {
        if (bmp) { source = bmp; return { w: bmp.width, h: bmp.height }; }
        objectUrl = URL.createObjectURL(file);
        return new Promise(function (resolve, reject) {
          var img = new Image();
          img.onload = function () { source = img; resolve({ w: img.naturalWidth, h: img.naturalHeight }); };
          img.onerror = function () { reject(new Error('图片读取失败')); };
          img.src = objectUrl;
        });
      });
      return load.then(function (dim) {
        var size = fitDimensions(dim.w, dim.h, IMG_MAX_EDGE);
        var canvas = document.createElement('canvas');
        canvas.width = size.width; canvas.height = size.height;
        var c2d = canvas.getContext('2d');
        c2d.fillStyle = '#fff';
        c2d.fillRect(0, 0, size.width, size.height);
        c2d.drawImage(source, 0, 0, size.width, size.height);
        return encodeCanvasUnderLimit(canvas, IMG_MAX_BYTES, null, IMG_JPEG_QUALITY);
      }).then(function (url) { cleanup(); return url; }, function (err) { cleanup(); throw err; });
    }

    function exportJSON() {
      adoptIfNewer();
      /* 导出旧应用同款形状（version/partitions/entries），旧站可直接导入。 */
      var payload = { version: 1, partitions: clone(current.partitions), entries: clone(current.entries) };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'cognition-review-export-' + today() + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    }

    function importFile(file) {
      file.text().then(function (t) {
        var incoming;
        try { incoming = JSON.parse(t); } catch (e) { throw new Error('格式不对'); }
        var imported = importLegacy(incoming);
        if (!imported) throw new Error('格式不对');
        commit(function (next) {
          var merged = mergeData(next, imported);
          next.partitions = merged.partitions;
          next.entries = merged.entries;
        });
        toast('导入完成，现有 ' + summary(current).count + ' 条条目');
      }).catch(function (e) { toast('导入失败：' + e.message); });
    }

    root.addEventListener('click', function (ev) {
      var thumb = ev.target.closest('.rv-card-thumb');
      if (thumb) { ev.stopPropagation(); openLightbox(thumb.src); return; }
      var editThumb = ev.target.closest('.rv-thumb img');
      if (editThumb) { openLightbox(editingImages[Number(editThumb.dataset.i)]); return; }
      var thumbDel = ev.target.closest('.rv-thumb-del');
      if (thumbDel) {
        editingImages = removeImageAt(editingImages, Number(thumbDel.dataset.i));
        renderEditImages();
        return;
      }
      var chip = ev.target.closest('.rv-chip');
      if (chip) { currentPartition = chip.dataset.part; render(); return; }

      var btn = ev.target.closest('[data-act]');
      if (btn) {
        var act = btn.dataset.act;
        if (act === 'add-entry') openEntry(null);
        else if (act === 'cancel-entry') closeEntry();
        else if (act === 'save-entry') saveEntry();
        else if (act === 'close-lightbox') closeLightbox();
        else if (act === 'export') exportJSON();
        else if (act === 'delete-entry') {
          if (!editingId || !confirm('删除这条条目？')) return;
          var delId = editingId;
          commit(function (next) {
            var e = next.entries.filter(function (x) { return x.id === delId; })[0];
            if (e) { e.deleted = true; e.updatedAt = nowISO(); }
          });
          closeEntry();
        } else if (act === 'add-part') {
          var name = prompt('新分区名字：');
          if (!name || !name.trim()) return;
          name = name.trim();
          if (livePartitions(current).some(function (p) { return p.name === name; })) { toast('已有同名分区'); return; }
          var p = { id: uid(), name: name, createdAt: nowISO(), updatedAt: nowISO() };
          commit(function (next) { next.partitions.push(p); });
          currentPartition = p.id;
          render();
        } else if (act === 'rename-part') {
          if (currentPartition === INBOX_ID) { toast('收件箱不能改名'); return; }
          var part = current.partitions.filter(function (x) { return x.id === currentPartition; })[0];
          if (!part) return;
          var newName = prompt('分区新名字：', part.name);
          if (!newName || !newName.trim()) return;
          newName = newName.trim();
          if (livePartitions(current).some(function (x) { return x.id !== part.id && x.name === newName; })) { toast('已有同名分区'); return; }
          commit(function (next) {
            var q = next.partitions.filter(function (x) { return x.id === part.id; })[0];
            if (q) { q.name = newName; q.updatedAt = nowISO(); }
          });
        } else if (act === 'delete-part') {
          if (currentPartition === INBOX_ID) { toast('收件箱不能删除'); return; }
          var dp = current.partitions.filter(function (x) { return x.id === currentPartition; })[0];
          if (!dp) return;
          var n = liveEntries(current).filter(function (e) { return e.partitionId === dp.id; }).length;
          var msg = n
            ? '删除分区「' + dp.name + '」？里面 ' + n + ' 条条目会自动回到收件箱，不会丢。'
            : '删除空分区「' + dp.name + '」？';
          if (!confirm(msg)) return;
          commit(function (next) {
            next.entries.forEach(function (e) {
              if (!e.deleted && e.partitionId === dp.id) { e.partitionId = INBOX_ID; e.updatedAt = nowISO(); }
            });
            var q = next.partitions.filter(function (x) { return x.id === dp.id; })[0];
            if (q) { q.deleted = true; q.updatedAt = nowISO(); }
          });
          currentPartition = INBOX_ID;
          render();
        }
        return;
      }

      var card = ev.target.closest('.rv-card');
      if (card) { openEntry(card.dataset.id); return; }
      if (ev.target === $('[data-role="lightbox"]')) closeLightbox();
      if (ev.target === $('[data-role="editor"]')) closeEntry();
    });

    $('.rv-search').addEventListener('input', render);
    $('.rv-import').addEventListener('change', function (ev) {
      var f = ev.target.files[0];
      ev.target.value = '';
      if (f) importFile(f);
    });
    $('.rv-f-images').addEventListener('change', function (ev) {
      var files = Array.prototype.slice.call(ev.target.files);
      ev.target.value = '';
      if (!files.length) return;
      var room = MAX_IMAGES - editingImages.length;
      if (room <= 0) { toast('每条最多 ' + MAX_IMAGES + ' 张图片'); return; }
      var picked = files.slice(0, room);
      picked.reduce(function (chain, f) {
        return chain.then(function () {
          return compressImage(f).then(function (url) {
            editingImages = addImages(editingImages, [url]);
            renderEditImages();
          }).catch(function () { toast('图片添加失败：' + (f.name || '')); });
        });
      }, Promise.resolve()).then(function () {
        if (files.length > room) toast('每条最多 ' + MAX_IMAGES + ' 张图片，已添加 ' + picked.length + ' 张');
      });
    });

    render();
    return { openEntry: openEntry, render: render };
  }

  function openQuick(container, ctx) {
    var api = mount(container, ctx);
    api.openEntry(null);
    return api;
  }

  var api = { mount: mount, summary: summary, importLegacy: importLegacy, emptyData: emptyData, openQuick: openQuick };

  if (typeof window !== 'undefined') {
    window.WBModules = window.WBModules || {};
    window.WBModules.review = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Object.assign({}, api, {
      INBOX_ID: INBOX_ID, MAX_IMAGES: MAX_IMAGES, IMG_MAX_EDGE: IMG_MAX_EDGE, IMG_JPEG_QUALITY: IMG_JPEG_QUALITY,
      IMG_MAX_BYTES: IMG_MAX_BYTES, dataUrlBytes: dataUrlBytes, encodeCanvasUnderLimit: encodeCanvasUnderLimit,
      livePartitions: livePartitions, liveEntries: liveEntries, searchEntries: searchEntries,
      entryImages: entryImages, addImages: addImages, removeImageAt: removeImageAt,
      fitDimensions: fitDimensions, mergeData: mergeData, isValidShape: isValidShape
    });
  }
})();
