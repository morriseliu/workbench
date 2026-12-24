'use strict';
/* 个人工作台 — 外壳 + 支压二合一（一期）。资产/交易/复盘模块后续搬入，先外链旧站。
   数据存本机 IndexedDB；同步双通道：配置了 Cloudflare R2 时 R2 为主、Gist 备份双写，
   未配置 R2 时与原来完全一致（只走 Gist）。Gist ID / token / R2 密钥只存在浏览器
   localStorage，绝不进同步数据本身。
   支压数据直接取两站公开快照（只画区，无评分无信号，口径与两站一致）。 */
const LS_DATA = 'workbench-data-v1';
const LS_SETTINGS = 'workbench-settings-v1';
const IDB_NAME = 'workbench-db';
const IDB_STORE = 'kv';
const IDB_KEY = 'state-v1';
const GIST_FILE = 'workbench-data.json';
const GIST_CHUNK_MAX_BYTES = 800 * 1024; /* Gist API 对 >1MB 文件截断内容，每块控制在 800KB 内 */
const GIST_CHUNK_RE = /^workbench-data-(\d+)\.json$/;
const GIST_MANIFEST_FORMAT = 'workbench-chunked-v1';
const LS_SYNC_META = 'workbench-sync-meta-v1';
const LS_CONFLICTS = 'workbench-conflict-backups-v1';
const LS_PRE_SYNC = 'workbench-pre-sync-backups-v1';
const MODULE_KEYS = ['workbench', 'asset', 'trade', 'review'];

const SR_SITES = {
  orig: { label: '原版', base: 'https://morriseliu.github.io/support-resistance-zones/' },
  vol: { label: '放量版', base: 'https://morriseliu.github.io/support-resistance-zones-volume/' }
};
const OLD_SITES = {
  asset: { name: '资产管家', url: 'https://morriseliu.github.io/asset-manager/' },
  trade: { name: 'MT5 交易复盘', url: 'https://morriseliu.github.io/mt5-journal/' },
  review: { name: '认知复盘库', url: 'https://morriseliu.github.io/cognition-review/' }
};

/* 状态按模块命名空间存：modules.workbench 是外壳自身（偏好等），
   asset/trade/review 为后续模块预留，搬入前为 null。每个模块带 updatedAt，
   合并时逐模块取新的一份，互不覆盖。 */
function emptyState() {
  return {
    version: 1,
    modules: {
      workbench: { prefs: { srMarket: 'A' }, updatedAt: 0 },
      asset: null,
      trade: null,
      review: null
    }
  };
}
function isValidStateShape(s) {
  return !!s && typeof s === 'object' && !!s.modules && typeof s.modules === 'object';
}
/* 模块是否为空壳（无任何真实记录）。空壳可能来自启动竞态下模块先于数据
   加载挂载、或新设备首次打开。铁律：空数据永不覆盖有数据，不看时间戳。 */
function moduleIsEmpty(k, m) {
  if (!m || typeof m !== 'object') return true;
  const arr = key => Array.isArray(m[key]) && m[key].length > 0;
  if (k === 'asset') {
    if (['accounts', 'ledger', 'positions', 'debts', 'history', 'transfers', 'dca'].some(arr)) return false;
    if (Array.isArray(m.gateFunding) && m.gateFunding.some(x => x && (x.kind === 'leg' || x.kind === 'close' || x.kind === 'fee'))) return false;
    if (m.goalTarget != null || arr('mileLog') || arr('mileMarks') || arr('assetMonths')) return false;
    return true;
  }
  if (k === 'trade') return !arr('trades');
  if (k === 'review') {
    if (arr('entries')) return false;
    const parts = (Array.isArray(m.partitions) ? m.partitions : []).filter(p => p && !p.deleted && p.id !== 'inbox');
    return parts.length === 0;
  }
  return false; /* workbench 及未知模块不按空处理 */
}
function mergeState(a, b) {
  const out = emptyState();
  const keys = new Set([...Object.keys(out.modules),
    ...Object.keys((a && a.modules) || {}), ...Object.keys((b && b.modules) || {})]);
  for (const k of keys) {
    const ma = a && a.modules ? a.modules[k] : null;
    const mb = b && b.modules ? b.modules[k] : null;
    if (!ma) { out.modules[k] = mb || out.modules[k] || null; continue; }
    if (!mb) { out.modules[k] = ma; continue; }
    const ea = moduleIsEmpty(k, ma), eb = moduleIsEmpty(k, mb);
    if (ea !== eb) { out.modules[k] = ea ? mb : ma; continue; }
    out.modules[k] = (mb.updatedAt || 0) > (ma.updatedAt || 0) ? mb : ma;
  }
  if (!out.modules.workbench || typeof out.modules.workbench !== 'object') {
    out.modules.workbench = emptyState().modules.workbench;
  }
  if (!out.modules.workbench.prefs) out.modules.workbench.prefs = { srMarket: 'A' };
  return out;
}


/* 同步计划（防覆盖核心）：updatedAt 只代表用户真实编辑时间，行情/汇率等
   缓存保存不刷 updatedAt（见 moduleCtx.setData 的 kind）。
   base = 上次成功同步时各模块的 updatedAt（存本机，不同步）。
   - 本机无真实改动（updatedAt == base）：只拉不推，远端新就采用远端。
   - 只有本机改了：推本机。只有远端改了：拉远端。
   - 两边都改了且内容不同：冲突，新者为正本，旧者进冲突备份并提示，
     绝不静默整份覆盖。
   - base 未知（首次同步/升级后第一次）：退回按 updatedAt 新者胜，
     此时 updatedAt 已只认真实编辑，不再被行情刷新污染。 */
/* 内容键：键序无关的规范序列化。同一份内容经不同通道/版本写读后
   键序可能不同，按原始 JSON.stringify 比会误报不一致（2026-12-24）。 */
function canonicalStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) {
    return '[' + v.map(x => x === undefined ? 'null' : canonicalStringify(x)).join(',') + ']';
  }
  const parts = [];
  for (const k of Object.keys(v).sort()) {
    if (v[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + canonicalStringify(v[k]));
  }
  return '{' + parts.join(',') + '}';
}
function moduleContentKey(m) {
  if (!m) return '';
  const c = Object.assign({}, m); delete c.updatedAt;
  return canonicalStringify(c);
}
/* 同步写入快照：合并结果与全局 state 是同一对象，写入期间行情刷新
   （cache 保存）或用户编辑会把模块对象换掉，PUT 发的是旧内容、
   回读却拿新内容比对，必然误报「回读不一致」（2026-12-24 手机实测，
   资产页开着刷行情时高发）。写通道一律写快照、比快照。 */
function snapshotState(state) {
  return JSON.parse(JSON.stringify(state || emptyState()));
}
/* 回读判定：ok=一致；concurrent-newer=不一致的模块远端 updatedAt 都
   比写入的更新（另一台设备刚写了新版，数据没丢，下轮同步拉取合并，
   不算失败）；mismatch=真不一致（远端更旧/同版不同内容）。 */
function verifyReadback(written, after) {
  let concurrentNewer = false;
  for (const k of MODULE_KEYS) {
    const a = written && written.modules ? written.modules[k] : null;
    const b = after && after.modules ? after.modules[k] : null;
    if (moduleContentKey(a) === moduleContentKey(b) &&
        ((a && a.updatedAt) || 0) === ((b && b.updatedAt) || 0)) continue;
    if (b && !moduleIsEmpty(k, b) &&
        ((b.updatedAt || 0) > ((a && a.updatedAt) || 0))) {
      concurrentNewer = true; continue;
    }
    return 'mismatch';
  }
  return concurrentNewer ? 'concurrent-newer' : 'ok';
}
const defaultSleep = ms => new Promise(r => setTimeout(r, ms));
/* 回读校验统一入口：不一致先隔 1.2 秒重读一次（并行通道/另一设备
   的写入可能刚落地），重读仍真不一致才报错排队全量重同步合并，
   绝不盲目重写覆盖。返回 { concurrentNewer }。 */
async function verifyChannelWrite(channelName, written, readAfter, sleepFn) {
  let verdict = verifyReadback(written, await readAfter());
  if (verdict === 'mismatch') {
    await (sleepFn || defaultSleep)(1200);
    verdict = verifyReadback(written, await readAfter());
  }
  if (verdict === 'mismatch') {
    const err = new Error(channelName + '回读校验失败：写入后读回的内容与本机不一致，已排队自动重试');
    err.kind = 'verify'; err.retryable = true; throw err;
  }
  return { concurrentNewer: verdict === 'concurrent-newer' };
}
function planSync(local, remote, base) {
  const out = emptyState();
  const pulled = [], pushed = [], conflicts = [], recovered = [];
  const keys = new Set([...MODULE_KEYS,
    ...Object.keys((local && local.modules) || {}),
    ...Object.keys((remote && remote.modules) || {})]);
  for (const k of keys) {
    const L = local && local.modules ? local.modules[k] : null;
    const R = remote && remote.modules ? remote.modules[k] : null;
    if (!L && !R) { out.modules[k] = out.modules[k] || null; continue; }
    if (!R) { out.modules[k] = L; if ((L.updatedAt || 0) > 0 && !moduleIsEmpty(k, L)) pushed.push(k); continue; }
    if (!L) { out.modules[k] = R; pulled.push(k); continue; }
    /* 空壳永不覆盖有数据（不看时间戳、不看 base）：空壳的 updatedAt 可能
       被缓存保存保留成真数据的时间戳，按新者胜会把真数据整份盖掉。
       本机空、远端有 → 拉远端；本机有、远端空 → 推本机把远端恢复。 */
    const lEmpty = moduleIsEmpty(k, L), rEmpty = moduleIsEmpty(k, R);
    if (lEmpty !== rEmpty) {
      if (lEmpty) { out.modules[k] = R; pulled.push(k); }
      else { out.modules[k] = L; pushed.push(k); }
      recovered.push(k);
      continue;
    }
    const baseAt = base && typeof base[k] === 'number' ? base[k] : null;
    const sameContent = moduleContentKey(L) === moduleContentKey(R);
    if (baseAt === null) {
      /* 升级后首次同步：旧数据的 updatedAt 可能已被行情刷新污染，
         内容不同就按冲突处理（新者为正本、旧者备份并提示），不静默覆盖。 */
      if (sameContent) { out.modules[k] = (R.updatedAt || 0) > (L.updatedAt || 0) ? R : L; continue; }
      const localWins = (L.updatedAt || 0) >= (R.updatedAt || 0);
      out.modules[k] = localWins ? L : R;
      conflicts.push({ module: k, kept: localWins ? 'local' : 'remote',
        loser: localWins ? R : L, winnerUpdatedAt: Math.max(L.updatedAt || 0, R.updatedAt || 0) });
      if (localWins) pushed.push(k); else pulled.push(k);
      continue;
    }
    const localChanged = (L.updatedAt || 0) !== baseAt;
    const remoteChanged = (R.updatedAt || 0) !== baseAt;
    if (localChanged && remoteChanged && !sameContent) {
      const localWins = (L.updatedAt || 0) >= (R.updatedAt || 0);
      out.modules[k] = localWins ? L : R;
      conflicts.push({ module: k, kept: localWins ? 'local' : 'remote',
        loser: localWins ? R : L, winnerUpdatedAt: Math.max(L.updatedAt || 0, R.updatedAt || 0) });
      if (localWins) pushed.push(k); else pulled.push(k);
    } else if (remoteChanged && !localChanged) {
      out.modules[k] = R; pulled.push(k);
    } else {
      out.modules[k] = L;
      if (localChanged) pushed.push(k);
    }
  }
  if (!out.modules.workbench || typeof out.modules.workbench !== 'object') {
    out.modules.workbench = emptyState().modules.workbench;
  }
  if (!out.modules.workbench.prefs) out.modules.workbench.prefs = { srMarket: 'A' };
  return { state: out, pulled, pushed, conflicts, recovered,
    needPush: pushed.length > 0 || conflicts.length > 0 || !remote };
}
function syncBaseOf(state) {
  const base = {};
  for (const k of MODULE_KEYS) {
    const m = state && state.modules ? state.modules[k] : null;
    base[k] = m && typeof m.updatedAt === 'number' ? m.updatedAt : 0;
  }
  return base;
}

/* 同步诊断：token/Gist ID 粘贴时可能带入空格换行、全角字符、中文标点、零宽字符，
   混进请求头会非法，fetch 发出前直接抛 TypeError，看起来像网络问题（已实测复现）。
   全角字母数字先转半角救回来（全删会把整个 token 删空），其余只保留合法字符。 */
function toHalfWidth(s) {
  return s.replace(/[\uFF01-\uFF5E]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ');
}
function cleanCredential(v) { return toHalfWidth(String(v || '')).replace(/[^A-Za-z0-9_]/g, ''); }
function cleanGistId(v) { return toHalfWidth(String(v || '')).replace(/[^A-Za-z0-9]/g, ''); }
function isNetworkError(e) { return !!e && (e.name === 'TypeError' || e instanceof TypeError); }
const NETWORK_ERROR_MSG = '连不上 GitHub，检查网络或代理后重试';
function httpSyncError(step, status, headers) {
  let msg = step + '失败 HTTP ' + status, kind = 'http', retryable = false;
  const remaining = headers && headers.get ? headers.get('x-ratelimit-remaining') : null;
  if (status === 401) { msg += '：Token 已失效或填错，请到设置里重新粘贴'; kind = 'token'; }
  else if (status === 403 && (remaining === '0' || remaining === 0)) { msg += '：GitHub 限流，稍后自动重试'; kind = 'ratelimit'; retryable = true; }
  else if (status === 403) { msg += '：Token 权限不够（需要 gist 权限）'; kind = 'token'; }
  else if (status === 404) { msg += '：Gist 不存在或 Token 无权访问'; kind = 'gist'; }
  else if (status === 429) { msg += '：GitHub 限流，稍后自动重试'; kind = 'ratelimit'; retryable = true; }
  else if (status >= 500) { msg += '：GitHub 服务端异常，稍后自动重试'; kind = 'server'; retryable = true; }
  const err = new Error(msg); err.kind = kind; err.retryable = retryable; err.status = status;
  return err;
}
/* 抗抖动：网络错误/超时/限流/5xx 自动重试，退避 1s→3s→7s，共 4 次尝试。
   Token/Gist 类错误不重试（重试也没用），立即报具体原因。 */
const RETRY_DELAYS = [1000, 3000, 7000];
async function fetchWithRetry(fetchFn, url, opts, sleepFn, step) {
  const stepLabel = step || '请求';
  const sleep = sleepFn || (ms => new Promise(r => setTimeout(r, ms)));
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const r = await fetchFn(url, opts);
      const retryableStatus = r && (r.status === 429 || r.status >= 500 ||
        (r.status === 403 && r.headers && r.headers.get && r.headers.get('x-ratelimit-remaining') === '0'));
      if (!retryableStatus || attempt === RETRY_DELAYS.length) return r;
      lastErr = httpSyncError(stepLabel, r.status, r.headers);
    } catch (e) {
      if (e && e.name === 'TimeoutError') {
        const err = new Error(stepLabel + '超时（已自动重试）'); err.kind = 'timeout'; err.retryable = true; err.step = stepLabel; lastErr = err;
      } else if (isNetworkError(e)) {
        const detail = (e && e.message) ? '（' + e.name + ': ' + e.message + '）' : '';
        const err = new Error(stepLabel + '网络层失败' + detail + '，已自动重试'); err.kind = 'network'; err.retryable = true; err.step = stepLabel; lastErr = err;
      } else throw e;
      if (attempt === RETRY_DELAYS.length) throw lastErr;
    }
    await sleep(RETRY_DELAYS[attempt]);
  }
  throw lastErr || new Error(NETWORK_ERROR_MSG);
}

/* Gist 同步切块：GIST_FILE 存清单，状态 JSON 切成多块同存一个 Gist。
   单文件（GIST_FILE 直接是状态 JSON）也可读，下次同步自动转切块格式。 */
function chunkFileName(i) { return 'workbench-data-' + String(i).padStart(3, '0') + '.json'; }
function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
function splitTextByBytes(text, maxBytes) {
  const chunks = [];
  let start = 0, bytes = 0, i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const chLen = cp > 0xFFFF ? 2 : 1;
    const chBytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + chBytes > maxBytes && i > start) {
      chunks.push(text.slice(start, i));
      start = i; bytes = 0;
    }
    bytes += chBytes; i += chLen;
  }
  if (start < text.length || chunks.length === 0) chunks.push(text.slice(start));
  return chunks;
}
function buildGistWritePayload(state, existingFileNames, existingFiles) {
  const text = JSON.stringify(state);
  const chunks = splitTextByBytes(text, GIST_CHUNK_MAX_BYTES);
  const all = {};
  all[GIST_FILE] = JSON.stringify({ format: GIST_MANIFEST_FORMAT, chunks: chunks.length, length: text.length, hash: fnv1a(text) });
  chunks.forEach((c, i) => { all[chunkFileName(i)] = c; });
  const files = {};
  for (const name of Object.keys(all)) {
    const ex = existingFiles && existingFiles[name];
    /* 远端已有同内容文件就不重传：大状态下只传变了的分片，
       避免每次整份 PATCH 数 MB 被网络/代理掐断。 */
    if (ex && !ex.truncated && typeof ex.content === 'string' && ex.content === all[name]) continue;
    files[name] = { content: all[name] };
  }
  for (const name of existingFileNames || []) {
    if (GIST_CHUNK_RE.test(name) && !(name in all)) files[name] = null;
  }
  return { files };
}
/* 把写入拆成多批（清单最后）：单次大 PATCH 被掐断时逐批写，
   每批体积小得多。清单在最后一批，写完前远端清单仍指向旧分片数。 */
function splitWriteBatches(files, maxBytes) {
  const limit = maxBytes || 400 * 1024;
  const names = Object.keys(files || {}).sort((a, b) =>
    (a === GIST_FILE ? 1 : 0) - (b === GIST_FILE ? 1 : 0));
  const batches = [];
  let cur = {}, curBytes = 0;
  for (const name of names) {
    const v = files[name];
    const size = v && typeof v.content === 'string' ? v.content.length : 0;
    if (curBytes > 0 && curBytes + size > limit) { batches.push(cur); cur = {}; curBytes = 0; }
    cur[name] = v; curBytes += size;
  }
  if (Object.keys(cur).length) batches.push(cur);
  return batches;
}
async function gistFileText(file, fetchRawText) {
  if (!file) return null;
  if (file.truncated || typeof file.content !== 'string') {
    if (file.raw_url && fetchRawText) return fetchRawText(file.raw_url);
    throw new Error('远端数据不完整');
  }
  return file.content;
}
/* 读远端状态：无数据文件返回 null；单文件直接解析；切块按清单拼回并校验。
   任何残缺/损坏都抛错，调用方中止同步，绝不拿本地数据覆盖远端。
   只认工作台自己的文件，Gist 里其他应用的文件不碰。 */
async function readGistState(gist, fetchRawText) {
  const files = (gist && gist.files) || {};
  const main = files[GIST_FILE];
  if (!main) {
    if (Object.keys(files).some(n => GIST_CHUNK_RE.test(n))) throw new Error('远端数据不完整');
    return null;
  }
  const mainText = await gistFileText(main, fetchRawText);
  let parsed;
  try { parsed = JSON.parse(mainText); } catch (e) { throw new Error('远端数据损坏'); }
  if (isValidStateShape(parsed)) return parsed;
  if (!parsed || parsed.format !== GIST_MANIFEST_FORMAT || !Number.isInteger(parsed.chunks) || parsed.chunks < 1) {
    throw new Error('远端数据损坏');
  }
  let text = '';
  for (let i = 0; i < parsed.chunks; i++) {
    const part = await gistFileText(files[chunkFileName(i)], fetchRawText);
    if (typeof part !== 'string') throw new Error('远端数据不完整');
    text += part;
  }
  if (text.length !== parsed.length || fnv1a(text) !== parsed.hash) throw new Error('远端数据损坏');
  let state;
  try { state = JSON.parse(text); } catch (e) { throw new Error('远端数据损坏'); }
  if (!isValidStateShape(state)) throw new Error('远端数据损坏');
  return state;
}

/* 存储层：io 由浏览器端注入（IndexedDB + localStorage），Node 测试注入假实现。
   IndexedDB 有合法数据用它；无则读 localStorage 迁移；IndexedDB 不可用回退
   localStorage（mode='ls'）。persistState 失败直接抛错，绝不静默。 */
function createStore(io) {
  let mode = null;
  async function loadState() {
    let idbValue = null, idbOk = true;
    try { idbValue = await io.idbGet(); } catch (e) { idbOk = false; }
    if (idbOk && isValidStateShape(idbValue)) {
      mode = 'idb';
      return { state: mergeState(emptyState(), idbValue), mode, migrated: false };
    }
    let raw = null;
    try { raw = io.lsGet(); } catch (e) { raw = null; }
    let state = emptyState(), migrated = false;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!isValidStateShape(parsed)) throw new Error('shape');
        state = mergeState(emptyState(), parsed);
        migrated = true;
      } catch (e) {
        try { io.lsBackupCorrupt(raw); } catch (_) {}
        state = emptyState();
      }
    }
    if (idbOk) {
      try {
        await io.idbPut(state);
        mode = 'idb';
        return { state, mode, migrated };
      } catch (e) { /* 迁移写入失败：回退 localStorage */ }
    }
    mode = 'ls';
    return { state, mode, migrated: false };
  }
  async function persistState(state) {
    if (mode === 'idb') { await io.idbPut(state); return; }
    io.lsSet(JSON.stringify(state));
  }
  return { loadState, persistState, getMode: () => mode };
}

function planAutoCreate(existingId) { return { needsConfirm: !!cleanGistId(existingId) }; }
async function createGist(fetchFn, token, state, sleepFn) {
  const headers = { 'Authorization': 'Bearer ' + cleanCredential(token), 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' };
  const payload = { description: '个人工作台数据', public: false, files: buildGistWritePayload(state, []).files };
  const r = await fetchWithRetry(fetchFn, 'https://api.github.com/gists', { method: 'POST', headers, body: JSON.stringify(payload) }, sleepFn);
  if (!r.ok) throw httpSyncError('创建', r.status, r.headers);
  const gist = await r.json();
  if (!gist || !gist.id) throw new Error('创建失败：GitHub 未返回 Gist ID');
  return gist.id;
}

/* 测试连接（分层诊断）：直连 / 带 token / token 长度前缀，区分卡在哪一层。 */
async function fetchWithTimeout(fetchFn, url, opts, timeoutMs) {
  const ms = timeoutMs || 8000;
  const o = Object.assign({}, opts || {});
  let ctrl = null, timedOut = false;
  if (typeof AbortController !== 'undefined') { ctrl = new AbortController(); o.signal = ctrl.signal; }
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
      const err = new Error('timeout'); err.name = 'TimeoutError'; reject(err);
    }, ms);
  });
  try {
    return await Promise.race([fetchFn(url, o), timeout]);
  } catch (e) {
    if (timedOut) { const err = new Error('timeout'); err.name = 'TimeoutError'; throw err; }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
async function testConnection(fetchFn, gistId, token, timeoutMs) {
  const id = cleanGistId(gistId), tk = cleanCredential(token);
  let step1;
  try {
    const r = await fetchWithTimeout(fetchFn, 'https://api.github.com/', {}, timeoutMs);
    step1 = '直连通 HTTP ' + r.status;
  } catch (e) {
    step1 = e && e.name === 'TimeoutError' ? '直连超时' : '直连不通（网络层）';
  }
  let step2;
  if (!id) step2 = '带token未测（无Gist ID）';
  else if (!tk) step2 = '带token未测（无token）';
  else {
    try {
      const headers = { 'Authorization': 'Bearer ' + tk, 'Accept': 'application/vnd.github+json' };
      const r = await fetchWithTimeout(fetchFn, 'https://api.github.com/gists/' + encodeURIComponent(id), { headers }, timeoutMs);
      if (r.status === 401 || r.status === 403) step2 = '带token通 HTTP ' + r.status + '（token问题）';
      else if (r.status === 404) step2 = '带token通 HTTP 404（Gist不存在）';
      else step2 = '带token通 HTTP ' + r.status;
    } catch (e) {
      step2 = e && e.name === 'TimeoutError' ? '带token超时' : '带token不通（网络层）';
    }
  }
  const tokenPart = tk ? 'token ' + tk.length + '位 ' + tk.slice(0, 4) : 'token 未填';
  const gistPart = 'Gist ID ' + id.length + '位';
  return [step1, step2, tokenPart, gistPart].join(' · ');
}

/* ---- Cloudflare R2 同步通道（S3 兼容 API，浏览器直连，SigV4 签名） ----
   对象布局：workbench/state.json 为正本；workbench/backups/state-prev.json
   是上一次被覆盖前的远端正本（滚动一份）；冲突备份
   workbench/backups/conflict-<模块>-<时间戳>-<哈希>.json（同内容同名，重复同步不堆积）。
   密钥只从设置（localStorage）传入，绝不写进 state。 */
const R2_STATE_KEY = 'workbench/state.json';
const R2_PREV_KEY = 'workbench/backups/state-prev.json';
const R2_CONFLICT_PREFIX = 'workbench/backups/conflict-';

/* R2 字段清洗：粘贴常带空格/换行/全角/零宽字符，全部去掉；其余字符原样保留
   （Secret 不做字符集过滤，填错了由签名错误明确报出来，不静默改密钥）。 */
function cleanR2Field(v) {
  return toHalfWidth(String(v || '')).replace(/[\s\u200B-\u200D\uFEFF]/g, '');
}
function cleanR2Config(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    accountId: cleanR2Field(r.accountId).toLowerCase(),
    bucket: cleanR2Field(r.bucket).toLowerCase(),
    accessKeyId: cleanR2Field(r.accessKeyId),
    secretAccessKey: cleanR2Field(r.secretAccessKey)
  };
}
const R2_FIELD_LABELS = { accountId: 'Account ID', bucket: 'Bucket 名', accessKeyId: 'Access Key ID', secretAccessKey: 'Secret Access Key' };
function r2MissingFields(cfg) {
  const c = cleanR2Config(cfg);
  return Object.keys(R2_FIELD_LABELS).filter(k => !c[k]);
}
function isR2Configured(cfg) { return r2MissingFields(cfg).length === 0; }
/* Gist 备份同步开关：默认开（旧设置无此字段=开）；关掉后同步只走 R2，
   读和写都不碰 Gist。没配齐 R2 时不许关——否则没有任何同步通道，
   强制按开处理，保存时明确提示。配置本身保留，随时可开回。 */
function gistSyncEnabled(rawSettings) {
  const r = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  if (r.gistSync !== false) return true;
  return !(isR2Configured(r.r2) || isAccountLoggedIn(r.account));
}

/* ---- 账号同步通道（Cloudflare Worker 中间层，方案一） ----
   登录一次拿会话令牌（存本机 localStorage，90 天），之后自动同步，
   不用填任何密钥。Worker 绑定 Liu 自己的 R2 桶，与直连 R2 通道共用
   同一份 workbench/state.json；密码只在登录瞬间发给 Worker 校验，
   本机不存密码，前端不持有 R2 密钥。 */
const ACCOUNT_API = 'https://workbench-sync.114678891.workers.dev';
function cleanAccount(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  return {
    username: typeof a.username === 'string' ? a.username.trim() : '',
    token: typeof a.token === 'string' ? a.token.trim() : '',
    expiresAt: typeof a.expiresAt === 'number' ? a.expiresAt : 0
  };
}
function isAccountLoggedIn(raw) {
  const a = cleanAccount(raw);
  return !!(a.token && a.expiresAt > Date.now());
}
async function accountRequest(fetchFn, path, opts) {
  const o = opts || {};
  const step = o.step || '账号同步';
  let r;
  try {
    r = await fetchWithTimeout(fetchFn, ACCOUNT_API + path, {
      method: o.method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' },
        o.token ? { 'Authorization': 'Bearer ' + o.token } : {}),
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
      cache: 'no-store'
    }, o.timeoutMs || 30000);
  } catch (e) {
    const err = new Error(step + '失败（网络）：连不上账号服务器，检查网络后重试');
    err.kind = 'network'; err.retryable = true; throw err;
  }
  let data = null;
  try { data = await r.json(); } catch (e) { /* 下面统一报 */ }
  if (!r.ok || !data || data.ok !== true) {
    const msg = (data && data.error) || ('HTTP ' + r.status);
    const err = new Error(step + '失败：' + msg);
    err.kind = r.status === 401 ? 'auth' : (r.status >= 500 ? 'server' : 'config');
    err.retryable = r.status >= 500;
    err.status = r.status;
    throw err;
  }
  return data;
}
/* 登录自动重试：workers.dev 域名国内时通时断（2026-12-21/24 手机实测），
   一次连不上不等于服务器挂了。只重试网络/服务端错误，密码错（401）
   立刻报不重试。登录幂等可安全重试；注册不走这里（防重复注册误报）。 */
async function accountLoginWithRetry(fetchFn, body, opts) {
  const o = opts || {};
  const maxAttempts = o.maxAttempts || 5;
  const sleepFn = o.sleepFn || (ms => new Promise(r => setTimeout(r, ms)));
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await accountRequest(fetchFn, '/auth/login',
        { method: 'POST', body, step: '登录', timeoutMs: o.timeoutMs || 8000 });
    } catch (e) {
      lastErr = e;
      if (!e.retryable || attempt === maxAttempts) throw e;
      if (o.onRetry) o.onRetry(attempt + 1, maxAttempts, e);
      await sleepFn(Math.min(1000 * Math.pow(2, attempt - 1), 8000));
    }
  }
  throw lastErr;
}
function createAccountChannel(fetchFn, account, opts) {
  const a = cleanAccount(account);
  const o = opts || {};
  return {
    name: '账号→R2桶',
    /* workers.dev 域名在国内网络不稳定（2026-12-21 手机实测连不上，
       R2 直连域名可达）。已配 R2 直连时账号通道与 R2 共用同一份
       state.json，账号通道失败自动降级走 R2，不报部分成功、不刷重试。 */
    degradable: !!o.degradable,
    async read() {
      const data = await accountRequest(fetchFn, '/state',
        { token: a.token, step: '账号读取远端',
          timeoutMs: o.degradable ? 12000 : 30000 });
      if (data.state && !isValidStateShape(data.state)) {
        const err = new Error('账号读取远端失败（数据损坏）：远端数据形状不对，已中止同步，不会覆盖');
        err.kind = 'verify'; err.retryable = false; throw err;
      }
      return data.state || null;
    },
    async write(state, ctx) {
      const snap = snapshotState(state);
      await accountRequest(fetchFn, '/state', {
        method: 'PUT', token: a.token, step: '账号写入远端', timeoutMs: 60000,
        body: { state: snap, prevRemote: (ctx && ctx.prevRemote) || null,
          conflicts: (ctx && ctx.conflicts) || [] }
      });
      /* 回读校验与其它通道同一口径：比写入快照（不是活对象），
         跨设备新版不误报，真不一致重读一次仍不一致才报错。 */
      return verifyChannelWrite('账号', snap, () => this.read(), o.sleepFn);
    }
  };
}

/* 数据体积：当前状态 JSON 的 UTF-8 字节数、MB、按 Gist 分片上限切的片数。
   设置页与顶栏状态都显示这个口径。 */
function utf8ByteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i);
    if (cp > 0xFFFF) i++;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}
function stateSizeInfo(state) {
  const text = JSON.stringify(state || emptyState());
  const bytes = utf8ByteLength(text);
  return { bytes, mb: bytes / 1048576, chunks: splitTextByBytes(text, GIST_CHUNK_MAX_BYTES).length };
}
function formatStateSize(info) {
  const size = info.bytes < 10240
    ? Math.max(1, Math.round(info.bytes / 1024)) + ' KB'
    : info.mb.toFixed(2) + ' MB';
  return '数据 ' + size + ' · Gist 分片 ' + info.chunks + ' 片';
}

/* ---- SigV4 签名（WebCrypto；Node 测试注入同一套 crypto.subtle） ---- */
function awsUriEncode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function bytesToHex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function subtleOf(opts) {
  const subtle = (opts && opts.subtle) ||
    (typeof crypto !== 'undefined' && crypto.subtle) || null;
  if (!subtle) {
    const err = new Error('R2 签名失败（配置）：浏览器不支持 WebCrypto，请用 HTTPS 打开工作台');
    err.kind = 'config'; err.retryable = false;
    throw err;
  }
  return subtle;
}
async function sha256Hex(subtle, text) {
  return bytesToHex(await subtle.digest('SHA-256', new TextEncoder().encode(text)));
}
async function hmacBytes(subtle, key, text) {
  const keyBytes = typeof key === 'string' ? new TextEncoder().encode(key) : new Uint8Array(key);
  const k = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return subtle.sign('HMAC', k, new TextEncoder().encode(text));
}
/* 通用 SigV4：返回要带的请求头（不含 host，浏览器自动带且与签名 host 一致）。 */
async function sigv4Headers(o) {
  const subtle = subtleOf(o);
  const date = o.date || new Date();
  const amzDate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = o.region || 'auto', service = o.service || 's3';
  const payloadHash = await sha256Hex(subtle, o.body || '');
  const headers = { host: o.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (o.contentType) headers['content-type'] = o.contentType;
  const signedNames = Object.keys(headers).sort();
  const canonicalHeaders = signedNames.map(k => k + ':' + String(headers[k]).trim() + '\n').join('');
  const canonicalQuery = Object.keys(o.query || {}).sort()
    .map(k => awsUriEncode(k) + '=' + awsUriEncode(o.query[k])).join('&');
  const canonicalRequest = [o.method, o.canonicalUri, canonicalQuery,
    canonicalHeaders, signedNames.join(';'), payloadHash].join('\n');
  const scope = dateStamp + '/' + region + '/' + service + '/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    await sha256Hex(subtle, canonicalRequest)].join('\n');
  let k = await hmacBytes(subtle, 'AWS4' + o.secretAccessKey, dateStamp);
  k = await hmacBytes(subtle, k, region);
  k = await hmacBytes(subtle, k, service);
  k = await hmacBytes(subtle, k, 'aws4_request');
  const signature = bytesToHex(await hmacBytes(subtle, k, stringToSign));
  const out = {
    'Authorization': 'AWS4-HMAC-SHA256 Credential=' + o.accessKeyId + '/' + scope +
      ', SignedHeaders=' + signedNames.join(';') + ', Signature=' + signature,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  };
  if (o.contentType) out['Content-Type'] = o.contentType;
  return out;
}
function r2Host(cfg) { return cleanR2Config(cfg).accountId + '.r2.cloudflarestorage.com'; }
function r2CanonicalUri(cfg, key) {
  const c = cleanR2Config(cfg);
  return '/' + [c.bucket].concat(String(key).split('/')).map(awsUriEncode).join('/');
}
function r2ObjectUrl(cfg, key) { return 'https://' + r2Host(cfg) + r2CanonicalUri(cfg, key); }

/* R2 错误分步标注：签名 / 权限 / 配置（bucket）/ 网络·CORS / 服务端分开报，
   不笼统说「同步失败」。kind 决定是否自动重试（签名/权限/配置重试没用）。 */
function parseS3Error(text) {
  const t = String(text || '');
  const code = (t.match(/<Code>([^<]+)<\/Code>/) || [])[1] || '';
  const message = (t.match(/<Message>([^<]+)<\/Message>/) || [])[1] || '';
  return { code, message };
}
function r2HttpError(step, status, bodyText) {
  const { code } = parseS3Error(bodyText);
  let kind = 'http', retryable = false, hint = '';
  if (code === 'SignatureDoesNotMatch') {
    kind = 'signature';
    hint = '签名对不上：Secret Access Key 没粘全或粘错了，重新粘贴一遍';
  } else if (code === 'RequestTimeTooSkewed' || code === 'RequestExpired') {
    kind = 'signature';
    hint = '签名时间对不上：这台设备的系统时间不准，先校准时间';
  } else if (code === 'InvalidAccessKeyId' || code === 'AccessDenied' || code === 'Unauthorized') {
    kind = 'permission';
    hint = '权限不够：检查 Access Key ID 是否填错、R2 token 权限是否选 Object Read & Write 且范围包含这个 bucket';
  } else if (code === 'NoSuchBucket') {
    kind = 'bucket';
    hint = 'bucket 不存在：检查 Bucket 名和 Account ID 是否填对、bucket 是否已在后台建好';
  } else if (code === 'NoSuchKey') {
    kind = 'notfound'; hint = '对象不存在';
  } else if (status === 403) {
    kind = 'permission';
    hint = '被拒绝：多半是 Access Key / Secret 填错，或 token 权限范围没包含这个 bucket';
  } else if (status === 404) {
    kind = 'bucket';
    hint = '找不到：检查 Bucket 名和 Account ID';
  } else if (status === 301 || status === 307 || status === 308) {
    kind = 'bucket';
    hint = 'bucket 区域对不上：建 bucket 时选默认 jurisdiction，不要选 EU 等区域';
  } else if (status === 429 || status >= 500) {
    kind = 'server'; retryable = true; hint = 'R2 服务端异常，稍后自动重试';
  }
  const err = new Error(step + '失败（' +
    ({ signature: '签名', permission: '权限', bucket: '配置', notfound: '不存在', server: '服务端', http: 'HTTP' })[kind] +
    '）：HTTP ' + status + (code ? ' ' + code : '') + (hint ? '，' + hint : ''));
  err.kind = kind; err.retryable = retryable; err.status = status; err.code = code; err.step = step;
  return err;
}
/* 一次 R2 请求：每次尝试重新签名（时间戳不能过期复用）。
   网络层 TypeError 在浏览器里分不清是真断网还是 CORS 拦截，明确这样报。 */
async function r2Request(fetchFn, cfg, method, key, body, step, opts) {
  const o = opts || {};
  const c = cleanR2Config(cfg);
  const missing = r2MissingFields(c);
  if (missing.length) {
    const err = new Error(step + '失败（配置）：R2 配置不完整，缺 ' +
      missing.map(k => R2_FIELD_LABELS[k]).join('、'));
    err.kind = 'config'; err.retryable = false; err.step = step;
    throw err;
  }
  const contentType = body != null ? (o.contentType || 'application/json') : null;
  const attempt = async () => {
    const headers = await sigv4Headers({
      method, host: r2Host(c), canonicalUri: r2CanonicalUri(c, key),
      body: body || '', contentType,
      accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey,
      date: o.now ? o.now() : new Date(), subtle: o.subtle
    });
    return fetchWithTimeout(fetchFn, r2ObjectUrl(c, key), {
      method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body,
      cache: 'no-store'
    }, o.timeoutMs || 30000);
  };
  try {
    if (o.noRetry) return await attempt();
    return await fetchWithRetry(attempt, r2ObjectUrl(c, key), {}, o.sleepFn, step);
  } catch (e) {
    if (e && (e.kind === 'network' || isNetworkError(e))) {
      const err = new Error(step + '失败（网络/CORS）：连不上 R2。先查网络；网络正常的话，' +
        '多半是 bucket 还没配 CORS，或 Account ID 填错（浏览器拦截时不给具体原因）');
      err.kind = 'network'; err.retryable = true; err.step = step;
      throw err;
    }
    if (e && (e.kind === 'timeout' || e.name === 'TimeoutError')) {
      const err = new Error(step + '失败（网络）：请求 R2 超时，检查网络后重试');
      err.kind = 'timeout'; err.retryable = true; err.step = step;
      throw err;
    }
    throw e;
  }
}
async function r2GetObject(fetchFn, cfg, key, step, opts) {
  const r = await r2Request(fetchFn, cfg, 'GET', key, null, step || 'R2 读取远端', opts);
  if (r.ok) return r.text();
  const text = await r.text().catch(() => '');
  if (r.status === 404 && parseS3Error(text).code === 'NoSuchKey') return null;
  throw r2HttpError(step || 'R2 读取远端', r.status, text);
}
async function r2HeadObject(fetchFn, cfg, key, step, opts) {
  const r = await r2Request(fetchFn, cfg, 'HEAD', key, null, step || 'R2 检查远端', opts);
  if (r.ok) {
    return { exists: true,
      etag: r.headers && r.headers.get ? r.headers.get('etag') : null,
      contentLength: r.headers && r.headers.get ? r.headers.get('content-length') : null };
  }
  if (r.status === 404) return { exists: false }; /* HEAD 无错误体，bucket/key 哪样缺分不清，调用方再 GET 分辨 */
  const text = r.text ? await r.text().catch(() => '') : '';
  throw r2HttpError(step || 'R2 检查远端', r.status, text);
}
async function r2PutObject(fetchFn, cfg, key, body, step, opts) {
  const r = await r2Request(fetchFn, cfg, 'PUT', key, body, step || 'R2 写入远端',
    Object.assign({}, opts || {},
      { timeoutMs: Math.max(60000, (opts && opts.timeoutMs) || 0) }));
  if (!r.ok) throw r2HttpError(step || 'R2 写入远端', r.status, await r.text().catch(() => ''));
  return { etag: r.headers && r.headers.get ? r.headers.get('etag') : null };
}
/* 读 R2 正本：没有对象返回 null（首次同步）；损坏直接抛错中止，
   调用方绝不拿本地数据去覆盖一个读不懂的远端。 */
async function r2ReadState(fetchFn, cfg, opts) {
  const text = await r2GetObject(fetchFn, cfg, R2_STATE_KEY, 'R2 读取远端', opts);
  if (text === null) return null;
  let state;
  try { state = JSON.parse(text); } catch (e) {
    const err = new Error('R2 读取远端失败（数据损坏）：远端 state.json 不是合法 JSON，已中止同步，不会覆盖');
    err.kind = 'corrupt'; err.retryable = false; throw err;
  }
  if (!isValidStateShape(state)) {
    const err = new Error('R2 读取远端失败（数据损坏）：远端数据形状不对，已中止同步，不会覆盖');
    err.kind = 'corrupt'; err.retryable = false; throw err;
  }
  return state;
}
function conflictBackupKey(c) {
  const loserAt = c.loser && typeof c.loser.updatedAt === 'number' ? c.loser.updatedAt : 0;
  return R2_CONFLICT_PREFIX + c.module + '-' + loserAt + '-' +
    fnv1a(moduleContentKey(c.loser)) + '.json';
}
/* 写 R2 正本：先存备份（被覆盖的旧正本 + 冲突落败份），再写正本，最后回读校验。
   备份写失败就中止，绝不在没有退路时覆盖。 */
async function r2WriteState(fetchFn, cfg, state, opts) {
  const o = opts || {};
  const snap = snapshotState(state);
  if (o.prevRemote && JSON.stringify(o.prevRemote) !== JSON.stringify(snap)) {
    await r2PutObject(fetchFn, cfg, R2_PREV_KEY, JSON.stringify(o.prevRemote),
      'R2 写入同步前备份', o);
  }
  for (const c of o.conflicts || []) {
    await r2PutObject(fetchFn, cfg, conflictBackupKey(c),
      JSON.stringify({ module: c.module, kept: c.kept, at: Date.now(), data: c.loser }),
      'R2 写入冲突备份', o);
  }
  await r2PutObject(fetchFn, cfg, R2_STATE_KEY, JSON.stringify(snap), 'R2 写入远端', o);
  return verifyChannelWrite('R2 ', snap, () => r2ReadState(fetchFn, cfg, o), o.sleepFn);
}
/* 测试 R2 连接：HEAD 探活，404 再 GET 分辨 bucket 不存在还是还没数据。单次不重试。 */
async function testR2Connection(fetchFn, cfg, opts) {
  const c = cleanR2Config(cfg);
  const missing = r2MissingFields(c);
  if (missing.length) return 'R2 配置不完整（缺 ' + missing.map(k => R2_FIELD_LABELS[k]).join('、') + '）';
  const o = Object.assign({ noRetry: true, timeoutMs: 10000 }, opts || {});
  try {
    const head = await r2HeadObject(fetchFn, c, R2_STATE_KEY, 'R2 测试连接', o);
    if (head.exists) return 'R2 连接通 · bucket 可达 · 已有同步数据';
    const text = await r2GetObject(fetchFn, c, R2_STATE_KEY, 'R2 测试连接', o);
    return text === null
      ? 'R2 连接通 · bucket 可达 · 还没有同步数据，首次同步会创建'
      : 'R2 连接通 · bucket 可达 · 已有同步数据';
  } catch (e) {
    return (e && e.message) || String(e);
  }
}

/* ---- 双通道同步（R2 为主、Gist 备份） ----
   铁律与单通道一致：缓存保存不上传（只看 updatedAt 是否真实变化）、
   空不覆盖非空、同步前备份、冲突备份、回读校验、错误标步骤。
   双通道新增铁律：任一已配置通道读/写失败，本轮不推进同步基准 base——
   否则失败通道里那份旧数据下轮会被误判成「远端改过」反盖新数据。
   读失败的通道本轮绝不写入（不知道里面有什么，不能盲写覆盖）。 */

/* Gist 通道：读写逻辑与原 gistSync 完全同一套（分片、拆批、回读校验），
   抽成通道供双写复用；legacyContext 给浏览器端做旧文件导入。 */
function createGistChannel(fetchFn, gistId, token, opts) {
  const o = opts || {};
  const id = cleanGistId(gistId), tk = cleanCredential(token);
  const headers = { 'Authorization': 'Bearer ' + tk, 'Accept': 'application/vnd.github+json' };
  const doFetch = (url, fetchOpts, step, timeoutMs) =>
    fetchWithRetry((u, oo) => fetchWithTimeout(fetchFn, u, oo, timeoutMs || 30000),
      url, fetchOpts, o.sleepFn, step);
  /* raw_url 不带 Authorization（带了触发跨域预检直接 TypeError），与原逻辑一致。 */
  const fetchRawText = async url => {
    const r = await doFetch(url, { cache: 'no-store' }, '读取远端分片');
    if (!r.ok) throw httpSyncError('读取远端分片', r.status, r.headers);
    return r.text();
  };
  let gist = null;
  return {
    name: 'Gist',
    degradable: !!o.degradable,
    legacyContext: () => gist ? { gist, fetchRawText } : null,
    async read() {
      const r = await doFetch('https://api.github.com/gists/' + encodeURIComponent(id),
        { headers }, 'Gist 读取远端');
      if (!r.ok) throw httpSyncError('Gist 读取远端', r.status, r.headers);
      gist = await r.json();
      return readGistState(gist, fetchRawText);
    },
    async write(state, ctx) {
      const snap = snapshotState(state);
      const conflicts = (ctx && ctx.conflicts) || [];
      const payload = buildGistWritePayload(snap,
        Object.keys((gist && gist.files) || {}), (gist && gist.files) || {});
      for (const c of conflicts) {
        const loserAt = c.loser && typeof c.loser.updatedAt === 'number' ? c.loser.updatedAt : 0;
        payload.files['workbench-conflict-' + c.module + '-' + loserAt + '-' +
          fnv1a(moduleContentKey(c.loser)) + '.json'] =
          { content: JSON.stringify({ module: c.module, kept: c.kept, at: Date.now(), data: c.loser }) };
      }
      if (!Object.keys(payload.files).length) return true;
      const patchOnce = async files => {
        const w = await doFetch('https://api.github.com/gists/' + encodeURIComponent(id), {
          method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ files })
        }, 'Gist 写入远端', 60000);
        if (!w.ok) throw httpSyncError('Gist 写入远端', w.status, w.headers);
      };
      try {
        await patchOnce(payload.files);
      } catch (e) {
        if (!e || (e.kind !== 'network' && e.kind !== 'timeout')) throw e;
        const batches = splitWriteBatches(payload.files);
        if (batches.length <= 1) throw e;
        for (const b of batches) await patchOnce(b);
      }
      return verifyChannelWrite('Gist ', snap, async () => {
        const vr = await doFetch('https://api.github.com/gists/' + encodeURIComponent(id),
          { headers }, 'Gist 回读校验');
        if (!vr.ok) throw httpSyncError('Gist 回读校验', vr.status, vr.headers);
        return readGistState(await vr.json(), fetchRawText);
      }, o.sleepFn);
    }
  };
}
function createR2Channel(fetchFn, cfg, opts) {
  const o = opts || {};
  return {
    name: 'R2直连',
    /* 与账号通道共用同一份 state.json：任一通即已同步，另一条失败
       自动降级（2026-12-23 修复：此前只有账号可降级，R2 域名连不上
       时哪怕账号通了也报部分成功；电脑没登录账号+Gist 关时更只剩
       R2 单通道，一断全断）。 */
    degradable: !!o.degradable,
    read: () => r2ReadState(fetchFn, cfg,
      o.degradable ? Object.assign({}, o, { timeoutMs: o.timeoutMs || 15000 }) : o),
    write: (state, ctx) => r2WriteState(fetchFn, cfg, state,
      Object.assign({}, opts || {}, { prevRemote: ctx && ctx.prevRemote, conflicts: (ctx && ctx.conflicts) || [] }))
  };
}

/* 双远端合并：先用 planSync 合并两份远端（R2 作「本机」侧、Gist 作远端侧，
   同一 base），再 planSync 本机与合并后的远端。两边都改过同一模块时
   冲突在任一步都会被检出、落败份进备份，不静默覆盖。
   primary/backup 传 undefined = 该通道读失败（未知，不参与合并也不写入）；
   传 null = 通道可达但还没有数据。 */
function mergeDualRemotes(local, primary, backup, base) {
  if (primary === undefined && backup === undefined) return null;
  if (primary === undefined || backup === undefined) {
    const plan = planSync(local, primary === undefined ? backup : primary, base);
    return { state: plan.state, pulled: plan.pulled, pushed: plan.pushed,
      conflicts: plan.conflicts, recovered: plan.recovered || [] };
  }
  if (!primary || !backup) {
    const plan = planSync(local, primary || backup || null, base);
    return { state: plan.state, pulled: plan.pulled, pushed: plan.pushed,
      conflicts: plan.conflicts, recovered: plan.recovered || [] };
  }
  const remotePlan = planSync(primary, backup, base);
  const plan = planSync(local, remotePlan.state, base);
  const seen = new Set(), conflicts = [];
  for (const c of remotePlan.conflicts.concat(plan.conflicts)) {
    const key = c.module + '|' + fnv1a(moduleContentKey(c.loser));
    if (seen.has(key)) continue;
    seen.add(key); conflicts.push(c);
  }
  const union = (a, b) => Array.from(new Set([].concat(a || [], b || [])));
  return { state: plan.state, pulled: plan.pulled, pushed: plan.pushed,
    conflicts, recovered: union(remotePlan.recovered, plan.recovered) };
}

/* 多通道远端合并（账号 + R2 + Gist）：逐份远端与已合并结果再 planSync，
   口径与双通道一致——冲突检出、落败份进备份、空不覆盖。
   remotes 里 undefined = 该通道读失败（不参与合并也不写入），null = 无数据。 */
function mergeMultiRemotes(local, remotes, base) {
  const known = (remotes || []).filter(r => r !== undefined);
  if (!known.length) return null;
  let remoteMerged = null;
  const conflicts = [];
  const recovered = [];
  for (const remote of known) {
    if (!remote) continue;
    if (!remoteMerged) { remoteMerged = remote; continue; }
    const p = planSync(remoteMerged, remote, base);
    remoteMerged = p.state;
    conflicts.push(...p.conflicts);
    recovered.push(...(p.recovered || []));
  }
  const plan = planSync(local, remoteMerged, base);
  conflicts.push(...plan.conflicts);
  recovered.push(...(plan.recovered || []));
  const seen = new Set(), uniqConflicts = [];
  for (const c of conflicts) {
    const key = c.module + '|' + fnv1a(moduleContentKey(c.loser));
    if (seen.has(key)) continue;
    seen.add(key); uniqConflicts.push(c);
  }
  return { state: plan.state, pulled: plan.pulled, pushed: plan.pushed,
    conflicts: uniqConflicts, recovered: Array.from(new Set(recovered)) };
}

/* 某通道是否需要写入合并结果：远端还没有数据要种下；模块 updatedAt
   与远端不同（真实编辑/从另一通道拉到的新版/空壳恢复）要写；
   仅缓存内容不同（updatedAt 相同）不写——缓存保存不上传。
   冲突/旧数据导入的模块强制写（同时间戳不同内容也要落盘+存备份）。 */
function channelNeedsWrite(merged, remote, forceModules) {
  if (!remote) return true;
  const force = new Set(forceModules || []);
  const keys = new Set([...MODULE_KEYS,
    ...Object.keys((merged && merged.modules) || {}),
    ...Object.keys((remote && remote.modules) || {})]);
  for (const k of keys) {
    const L = merged && merged.modules ? merged.modules[k] : null;
    const R = remote && remote.modules ? remote.modules[k] : null;
    if (!L && !R) continue;
    if (!R) { if (!moduleIsEmpty(k, L) || (L.updatedAt || 0) > 0) return true; continue; }
    if (!L) continue; /* 合并结果不会丢掉远端模块，planSync 取并集 */
    if (moduleContentKey(L) === moduleContentKey(R)) continue;
    if ((L.updatedAt || 0) !== (R.updatedAt || 0)) return true;
    if (force.has(k)) return true;
  }
  return false;
}

/* 旧副本防回滚守卫：某通道的远端模块比 base（上次成功同步版本）还旧，
   说明这份副本漏了上次同步（当时该通道没通），绝不能让它把本机拉回
   旧版——把该模块替换成本机版本参与合并，合并后 channelNeedsWrite
   会判定需要写入，下轮把这份旧副本补齐。这是「任一通道通即算同步
   成功、base 可推进」的前提。base 未知时不守卫（首次同步走冲突逻辑）。 */
function guardStaleRemote(remote, local, base) {
  if (!remote || !remote.modules || !base) return remote;
  let changed = false;
  const modules = Object.assign({}, remote.modules);
  for (const k of Object.keys(modules)) {
    const baseAt = typeof base[k] === 'number' ? base[k] : null;
    const rAt = modules[k] && typeof modules[k].updatedAt === 'number'
      ? modules[k].updatedAt : 0;
    if (baseAt !== null && rAt < baseAt) {
      modules[k] = (local && local.modules && local.modules[k]) || modules[k];
      changed = true;
    }
  }
  return changed ? Object.assign({}, remote, { modules }) : remote;
}

/* 双通道同步编排（浏览器与模拟测试共用同一份逻辑）。
   deps: { local, base, channels:[{name,read,write}], setLocal(state),
     persist():Promise<bool>, savePreSyncBackup(local), saveConflictBackups(conflicts),
     afterMerge(state):Promise<importedModules[]> }
   返回 { status:'ok'|'partial'|'failed', baseAdvance, retryable, state,
     pulled, pushed, conflicts, recovered, imported, channels:[{name,readOk,writeOk,skipped,error}] } */
async function runDualSync(deps) {
  const channels = deps.channels || [];
  const reads = await Promise.all(channels.map(async ch => {
    try {
      const remote = await ch.read();
      const guarded = guardStaleRemote(remote, deps.local, deps.base || null);
      return { ch, ok: true, remote: guarded,
        staleGuarded: guarded !== remote, error: null };
    } catch (e) { return { ch, ok: false, remote: undefined, error: e }; }
  }));
  const results = reads.map(r => ({ name: r.ch.name, readOk: r.ok,
    writeOk: false, skipped: false, error: r.error || null }));
  if (!reads.some(r => r.ok)) {
    return { status: 'failed', baseAdvance: false,
      retryable: reads.some(r => !r.error || r.error.retryable !== false),
      state: deps.local, pulled: [], pushed: [], conflicts: [], recovered: [],
      imported: [], channels: results };
  }
  if (deps.savePreSyncBackup) deps.savePreSyncBackup(deps.local);
  const merged = mergeMultiRemotes(deps.local,
    reads.map(r => r.ok ? r.remote : undefined), deps.base || null);
  const state = merged.state;
  if (deps.setLocal) deps.setLocal(state);
  let imported = [];
  if (deps.afterMerge) {
    try { imported = await deps.afterMerge(state) || []; } catch (e) { imported = []; }
  }
  if (deps.saveConflictBackups) deps.saveConflictBackups(merged.conflicts);
  let persistOk = true;
  if (deps.persist) {
    try { persistOk = await deps.persist() !== false; } catch (e) { persistOk = false; }
  }
  const forceModules = merged.conflicts.map(c => c.module).concat(imported);
  /* 写快照不写活对象：写入期间行情刷新/用户编辑会换掉全局 state 的
     模块对象，活对象回读比对必然误报（2026-12-24 根因）。 */
  const writeState = snapshotState(state);
  await Promise.all(reads.map(async (r, i) => {
    if (!r.ok) return; /* 读失败的通道绝不盲写 */
    const need = merged.conflicts.length > 0 || r.staleGuarded ||
      channelNeedsWrite(writeState, r.remote, forceModules);
    if (!need) { results[i].writeOk = true; results[i].skipped = true; return; }
    try {
      const wr = await r.ch.write(writeState,
        { conflicts: merged.conflicts, prevRemote: r.remote, imported });
      results[i].writeOk = true;
      if (wr && wr.concurrentNewer) results[i].concurrentNewer = true;
    } catch (e) {
      results[i].error = e;
    }
  }));
  const allOk = persistOk && results.every(r => r.readOk && r.writeOk);
  const anyOk = results.some(r => r.readOk && r.writeOk);
  /* 降级：可降级通道失败但至少一条通道已同步成功时，算同步成功、
     推进 base、不排队重试刷屏；下次常规同步再试失败通道，旧副本由
     guardStaleRemote 防回滚并强制补写。无任何通道成功时不降级。 */
  const degraded = results.filter((r, i) =>
    channels[i].degradable && !(r.readOk && r.writeOk)).map(r => r.name);
  const coreOk = persistOk && results.every((r, i) =>
    channels[i].degradable || (r.readOk && r.writeOk));
  const okWithDegrade = !allOk && coreOk && anyOk && degraded.length > 0;
  return { status: (allOk || okWithDegrade) ? 'ok' : (anyOk ? 'partial' : 'failed'),
    baseAdvance: allOk || okWithDegrade, persistOk,
    degraded: okWithDegrade ? degraded : [],
    retryable: okWithDegrade ? false :
      (results.some(r => r.error && r.error.retryable !== false) || !persistOk),
    state, pulled: merged.pulled, pushed: merged.pushed,
    conflicts: merged.conflicts, recovered: merged.recovered,
    imported, channels: results };
}

/* 双通道结果文案：成功/部分成功/失败都标明每个通道到哪一步。 */
function formatDualSyncMessage(result, opts) {
  const o = opts || {};
  const time = o.time || new Date().toLocaleTimeString();
  const label = o.label || (k => k);
  const degraded = result.degraded || [];
  const names = result.channels
    .filter(c => degraded.indexOf(c.name) < 0).map(c => c.name).join(' + ');
  const errOf = c => (c.error && c.error.message) || String(c.error || '未知错误');
  if (result.status === 'ok') {
    let msg;
    if (result.conflicts.length) {
      msg = '同步冲突：' + result.conflicts.map(c => label(c.module)).join('、') +
        '两边都改过，已保留较新一份，另一份已备份（' + names + '）';
    } else if (result.recovered && result.recovered.length) {
      msg = '已阻止空数据覆盖，' + result.recovered.map(label).join('、') + '数据已保留/恢复（' + names + '）';
    } else if (result.pulled.length && result.channels.some(c => c.writeOk && !c.skipped)) {
      msg = '已拉取更新（' + result.pulled.map(label).join('、') + '）并' +
        (names.indexOf(' + ') > 0 ? '多写' : '同步') + '（' + names + '）';
    } else if (result.pulled.length) {
      msg = '已拉取更新（' + result.pulled.map(label).join('、') + '）（' + names + '）';
    } else if (result.channels.some(c => c.writeOk && !c.skipped)) {
      msg = names.indexOf(' + ') > 0 ? '已多写同步（' + names + '）' : '已同步（' + names + '）';
    } else {
      msg = names.indexOf(' + ') > 0 ? '已同步，无变化（' + names + '）' : '已同步（' + names + '），无变化';
    }
    /* 如实逐通道显示通断，不掩盖（Liu 2026-12-23 明确要求）：
       账号→R2桶 通 = 数据已进 R2 桶（10GB）；R2直连 是浏览器直连
       r2.cloudflarestorage.com 的另一条路，断了单独标 ✗ 和原因。 */
    const chanLine = result.channels.map(c => {
      if (c.readOk && c.writeOk) {
        return c.name + '✓' + (c.concurrentNewer ? '（另一台设备刚写了新版，马上拉取）' : '');
      }
      return c.name + '✗(' + errOf(c) + ')';
    }).join(' · ');
    msg += ' · 通道：' + chanLine;
    if (degraded.length) msg += ' · 数据已存通的通道，未丢';
    return msg + ' · ' + time;
  }
  const okNames = result.channels.filter(c => c.readOk && c.writeOk).map(c => c.name);
  const bad = result.channels.filter(c => !(c.readOk && c.writeOk));
  const badText = bad.map(c => c.name + '：' + errOf(c)).join('；');
  const persistText = result.persistOk === false ? '；本机保存失败' : '';
  if (result.status === 'partial') {
    return '部分同步成功：' + okNames.join('、') + ' 已同步，' + badText + persistText +
      ' · 数据未丢' + (o.retryText || '') + ' · ' + (o.lastSyncText || '');
  }
  return '同步失败：' + badText + persistText + ' · ' + (o.lastSyncText || '') + (o.retryText || '');
}

/* ---- 支压口径（与两站一致，只展示事实） ----
   危险距离：支撑 ≤1%，压力 ≤3%（2026-12-12 定，只改支撑）。
   完好支撑 = 危险区里没有翻转区；翻转支撑 = 含有已托住的翻转区。
   跌破区下沿的完好区不算；未托住/未验证的翻转区不算。 */
function hasFlippedSupport(r) {
  return (r.flipped_supports || []).some(z => z.distance <= 0.01 && z.hold_status !== 'invalid' && z.hold_status !== 'unverifiable');
}
/* 支撑类型（卡片显式标签用，与筛选同一口径）：
   含有已托住的翻转区 = flipped（翻转支撑），否则 intact（完好支撑）。 */
function srSupportKind(r) {
  return hasFlippedSupport(r) ? 'flipped' : 'intact';
}
function srCounts(rows) {
  const all = rows || [];
  const sup = all.filter(r => r.in_support_danger);
  const res = all.filter(r => r.in_resistance_danger);
  const flip = sup.filter(hasFlippedSupport).length;
  return {
    support: sup.length,
    supportNew: sup.filter(r => r.is_new_danger).length,
    intact: sup.length - flip,
    flipped: flip,
    resistance: res.length,
    resistanceNew: res.filter(r => r.is_new_danger).length,
    expansion: all.filter(r => r.in_expansion_list).length,
    contraction: all.filter(r => r.in_contraction_list).length
  };
}
/* 支撑类型行计数：随当前量能筛选变化（选缩量后，全部/完好/翻转
   显示缩量名单内的只数），避免计数与实际显示对不上。 */
function srKindCounts(rows, volList) {
  const base = srFilter(rows, { market: 'A', danger: 'support', volList, kind: 'all' });
  const flip = base.filter(hasFlippedSupport).length;
  return { all: base.length, intact: base.length - flip, flipped: flip };
}
/* 支撑危险总览+子分区（Liu 2026-12-15）：只保留完好支撑（翻转支撑
   不再展示，数据管线与原站不动，仅工作台展示层去掉），一级分区
   标题带总数；其下三个子分区全展开：放量、缩量、量能正常
   （既非放量也非缩量，就是正好到了支撑点），子标题带只数，
   一级总数 = 三个子分区只数之和。入参是当前名单（搜索后亦然），
   各级只数都按这份名单算，标题数字与实际渲染一致。 */
function srSections(list) {
  return ['intact'].map(kind => {
    const rows = (list || []).filter(r => srSupportKind(r) === kind);
    const subs = [
      { key: 'expansion', label: '放量', rows: rows.filter(r => r.in_expansion_list) },
      { key: 'contraction', label: '缩量', rows: rows.filter(r => r.in_contraction_list) },
      { key: 'normal', label: '量能正常', rows: rows.filter(r => !r.in_expansion_list && !r.in_contraction_list) }
    ];
    return {
      kind,
      label: kind === 'intact' ? '完好支撑' : '翻转支撑',
      rows,
      subs,
      expansion: subs[0].rows.length,
      contraction: subs[1].rows.length,
      normal: subs[2].rows.length
    };
  });
}
/* 名单筛选（合并单视图）：market A/US，danger support/resistance，
   volList all/expansion/contraction（量能标签筛选，仅支撑侧），
   kind all/intact/flipped（仅 A 股支撑侧）。量能字段由 mergeVolInfo 并入。 */
function srFilter(rows, opt) {
  const { market, danger, volList, kind } = opt;
  let key;
  if (danger === 'resistance') key = 'in_resistance_danger';
  else if (volList === 'expansion') key = 'in_expansion_list';
  else if (volList === 'contraction') key = 'in_contraction_list';
  else key = 'in_support_danger';
  let out = (rows || []).filter(r => r[key]);
  if (market === 'A' && danger === 'support') {
    if (kind === 'intact') out = out.filter(r => !hasFlippedSupport(r));
    if (kind === 'flipped') out = out.filter(hasFlippedSupport);
  }
  const distKey = danger === 'support' ? 'nearest_support_distance' : 'nearest_resistance_distance';
  out.sort((a, b) => (a[distKey] ?? 9) - (b[distKey] ?? 9));
  return out;
}
/* 把量能站的量能信息并到原版名单行上（按代码匹配）：volume_ratio 与
   放量/缩量名单标记。调用方须先确认两站快照日一致，不一致时不并、不标。 */
function mergeVolInfo(rows, volRows) {
  const m = new Map((volRows || []).map(r => [r.symbol, r]));
  return (rows || []).map(r => {
    const v = m.get(r.symbol);
    if (!v) return r;
    return { ...r, volume_ratio: v.volume_ratio,
      in_expansion_list: !!v.in_expansion_list, in_contraction_list: !!v.in_contraction_list, mild_volume: !!v.mild_volume };
  });
}
function tradingDaysBetween(fromDate, toDate) {
  let n = 0;
  const d = new Date(fromDate + 'T00:00:00');
  const end = new Date(toDate + 'T00:00:00');
  while (d < end) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SR_SITES, OLD_SITES, GIST_FILE, GIST_CHUNK_MAX_BYTES, emptyState, mergeState, planSync, syncBaseOf, moduleContentKey, moduleIsEmpty, isValidStateShape, createStore, chunkFileName, splitTextByBytes, buildGistWritePayload, splitWriteBatches, readGistState, cleanCredential, cleanGistId, isNetworkError, httpSyncError, fetchWithRetry, NETWORK_ERROR_MSG, planAutoCreate, createGist, fetchWithTimeout, testConnection, hasFlippedSupport, srSupportKind, srCounts, srKindCounts, srSections, srFilter, mergeVolInfo, tradingDaysBetween,
    R2_STATE_KEY, R2_PREV_KEY, cleanR2Config, r2MissingFields, isR2Configured, R2_FIELD_LABELS,
    stateSizeInfo, formatStateSize, sigv4Headers, r2ObjectUrl, parseS3Error, r2HttpError,
    r2Request, r2GetObject, r2HeadObject, r2PutObject, r2ReadState, r2WriteState,
    testR2Connection, conflictBackupKey, createGistChannel, createR2Channel,
    mergeDualRemotes, mergeMultiRemotes, channelNeedsWrite, runDualSync, snapshotState, verifyReadback, canonicalStringify, formatDualSyncMessage, gistSyncEnabled, guardStaleRemote,
    ACCOUNT_API, cleanAccount, isAccountLoggedIn, accountRequest, accountLoginWithRetry, createAccountChannel };
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const esc = s => String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ICONS = {
    home: '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5.5 9.5V21h13V9.5"/></svg>',
    asset: '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/></svg>',
    trade: '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V9"/><path d="M10 19V5"/><path d="M16 19v-8"/><path d="M21 19H3"/></svg>',
    review: '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h13a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5z"/><path d="M5 4v16"/><path d="M9 9h6M9 13h4"/></svg>',
    sr: '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5-6 4 3 6-8"/><path d="M14 6h4v4"/></svg>'
  };
  const NAV = [
    { id: 'home', label: '首页' },
    { id: 'asset', label: '资产' },
    { id: 'trade', label: '交易' },
    { id: 'review', label: '复盘' },
    { id: 'sr', label: '支压' }
  ];

  let state = emptyState();
  let loaded = false;
  let curView = 'home';
  let syncTimer = null;

  /* ---- 存储 ---- */
  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbGet() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }
  async function idbPut(value) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
  const store = createStore({
    idbGet, idbPut,
    lsGet: () => localStorage.getItem(LS_DATA),
    lsSet: v => localStorage.setItem(LS_DATA, v),
    lsBackupCorrupt: v => localStorage.setItem(LS_DATA + '-corrupt', v)
  });
  const limitTag = () => store.getMode() === 'ls' ? ' · 本机存储受限' : '';
  let lastSizeRenderAt = 0;
  async function persist() {
    try {
      await store.persistState(state);
      /* 数据体积显示跟随保存刷新（节流，行情缓存保存频繁时不反复算体积） */
      if (Date.now() - lastSizeRenderAt > 3000) renderSyncState();
      return true;
    } catch (e) { setStatus('本机保存失败'); return false; }
  }
  function prefs() { return state.modules.workbench.prefs; }
  async function savePrefs(patch) {
    if (!loaded) return; /* 加载前 state 是空壳，落盘会覆盖真数据 */
    Object.assign(prefs(), patch);
    state.modules.workbench.updatedAt = Date.now();
    await persist();
    scheduleSync();
  }

  /* 设置只存本机 localStorage：Gist ID/token 与 R2 四字段同存一份，
     旧设置没有 r2 字段时按未配置处理，行为与原来一致。 */
  function settings() {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (e) { s = {}; }
    const r2 = cleanR2Config(s.r2);
    const account = cleanAccount(s.account);
    return { gistId: cleanGistId(s.gistId), token: cleanCredential(s.token), r2, account,
      gistSync: gistSyncEnabled({ gistSync: s.gistSync, r2, account }) };
  }
  function hasSyncConfig(s) {
    return isAccountLoggedIn(s.account) || isR2Configured(s.r2) ||
      (s.gistSync && !!(s.gistId && s.token));
  }
  /* 状态同时写顶栏和设置弹窗内的状态行：弹窗打开时顶栏被盖住，
     同步进度/结果/失败原因必须在弹窗里看得见，不能点了像没反应。 */
  function setStatus(msg) {
    $('statusLine').textContent = msg || '';
    const el = $('syncResult');
    if (el) el.textContent = msg || '';
    const btn = $('btnRetrySync');
    if (btn) btn.classList.toggle('hidden',
      !(msg && (msg.indexOf('同步失败') === 0 || msg.indexOf('部分同步成功') === 0)));
  }
  function lastSyncText() {
    const t = syncMeta().lastSyncAt;
    return t ? '上次成功 ' + new Date(t).toLocaleString() : '尚无成功同步记录';
  }
  function errText(e) {
    if (e && e.name === 'TimeoutError') return '连不上 GitHub，请求超时，检查网络或代理后重试';
    return (e && e.message) || String(e || '未知错误');
  }
  function renderSyncState() {
    lastSizeRenderAt = Date.now();
    const s = settings();
    const r2ok = isR2Configured(s.r2);
    const r2partial = !r2ok && r2MissingFields(s.r2).length < 4;
    const gistok = !!(s.gistId && s.token);
    const acctok = isAccountLoggedIn(s.account);
    let label;
    if (acctok) label = '<span class="dot"></span>账号同步 · ' + s.account.username;
    else if (r2ok && gistok && s.gistSync) label = '<span class="dot"></span>R2 主 · Gist 备份';
    else if (r2ok && !s.gistSync) label = '<span class="dot"></span>R2 同步（Gist 已关）';
    else if (r2ok) label = '<span class="dot"></span>R2 同步';
    else if (gistok) label = '<span class="dot"></span>同步已配置' + (r2partial ? ' · R2 配置不完整' : '');
    else label = '<span class="dot off"></span>未配置同步' + (r2partial ? ' · R2 配置不完整' : '');
    const html = label + ' · ' + formatStateSize(stateSizeInfo(state));
    $('syncState').innerHTML = html;
    $('syncStateSide').innerHTML = html;
    const ds = $('dataSize');
    if (ds) ds.textContent = '当前' + formatStateSize(stateSizeInfo(state));
  }

  /* ---- 导航与视图 ---- */
  function buildNav() {
    const html = NAV.map(n =>
      '<button type="button" data-view="' + n.id + '">' + ICONS[n.id] + n.label + '</button>').join('');
    $('bottomNav').innerHTML = html;
    $('sideNav').innerHTML = html;
    document.querySelectorAll('#bottomNav button, #sideNav button').forEach(b => {
      b.addEventListener('click', () => showView(b.getAttribute('data-view')));
    });
  }
  function showView(id) {
    curView = id;
    document.querySelectorAll('#bottomNav button, #sideNav button').forEach(b => {
      b.classList.toggle('on', b.getAttribute('data-view') === id);
    });
    $('view-home').classList.toggle('hidden', id !== 'home');
    $('view-sr').classList.toggle('hidden', id !== 'sr');
    ['asset', 'trade', 'review'].forEach(m =>
      $('view-' + m).classList.toggle('hidden', id !== m));
    $('pageTitle').textContent = id === 'sr' ? '支压模型'
      : id === 'home' ? '工作台' : NAV.find(n => n.id === id).label;
    if (id === 'sr') ensureSrData();
    if (id === 'home') renderHome();
    if (MODULES[id]) { mountModule(id); maybeSyncIfStale(); }
    if (location.hash !== '#' + id) history.replaceState(null, '', '#' + id);
    window.scrollTo(0, 0);
  }

  /* ---- 首页模块卡片 ---- */
  function renderModuleGrid(srInfo, sums) {
    if (srInfo) lastSrInfo = srInfo; else srInfo = lastSrInfo;
    if (sums) lastSums = sums; else sums = lastSums || {};
    const srNum = srInfo ? srInfo.count + ' <small>只危险</small>' : '—';
    const srDelta = srInfo
      ? '<div class="delta gold">新增 ' + srInfo.newCount + ' 只 · A 股完好支撑</div>'
      : '<div class="delta muted">数据加载中</div>';
    $('moduleGrid').innerHTML =
      '<button type="button" class="card modcard" data-go="asset"><div class="label">' + ICONS.asset + '资产</div><div class="num">' + fmtMoney(sums.assetSum && sums.assetSum.total) + '</div><div class="delta ' + (sums.assetSum && sums.assetSum.todayPnl != null ? (sums.assetSum.todayPnl >= 0 ? 'up' : 'down') : 'muted') + '">' + (sums.assetSum && sums.assetSum.todayPnl != null ? '今日 ' + (sums.assetSum.todayPnl >= 0 ? '+' : '') + fmtMoney(sums.assetSum.todayPnl) : (sums.assetSum && sums.assetSum.total != null ? '今日 —' : '暂无数据')) + '</div></button>' +
      '<button type="button" class="card modcard" data-go="trade"><div class="label">' + ICONS.trade + '交易 · 本月</div><div class="num ' + (sums.tradeSum && sums.tradeSum.count ? (sums.tradeSum.monthPnl >= 0 ? 'up' : 'down') : '') + '">' + (sums.tradeSum && sums.tradeSum.count ? fmtMoney(sums.tradeSum.monthPnl, '$') : '—') + '</div><div class="delta muted">' + (sums.tradeSum && sums.tradeSum.count ? '共 ' + sums.tradeSum.count + ' 笔' : '暂无数据') + '</div></button>' +
      '<button type="button" class="card modcard" data-go="review"><div class="label">' + ICONS.review + '认知复盘</div><div class="num">' + (sums.reviewSum ? sums.reviewSum.count + ' <small>条</small>' : '—') + '</div><div class="delta muted">' + (sums.reviewSum && sums.reviewSum.count ? '点开记录' : '暂无数据') + '</div></button>' +
      '<button type="button" class="card modcard" data-go="sr"><div class="label">' + ICONS.sr + '支压 · 今日</div><div class="num">' + srNum + '</div>' + srDelta + '</button>';
    document.querySelectorAll('#moduleGrid .modcard').forEach(c => {
      c.addEventListener('click', () => showView(c.getAttribute('data-go')));
    });
  }


  /* ---- 资产/交易/复盘模块 ---- */
  const MODULES = (typeof window !== 'undefined' && window.WBModules) || {};
  const mounted = {};
  /* 模块代际：同步拉取/导入替换了模块数据就 +1。旧代际的模块内存（旧 S）
     再 save 一律忽略并触发重挂，防旧内存二次覆盖新数据。 */
  const moduleGen = {};
  function bumpModuleGen(name) { moduleGen[name] = (moduleGen[name] || 0) + 1; }
  function syncMeta() {
    try { return JSON.parse(localStorage.getItem(LS_SYNC_META) || '{}') || {}; }
    catch (e) { return {}; }
  }
  function saveSyncMeta(patch) {
    try { localStorage.setItem(LS_SYNC_META, JSON.stringify(Object.assign(syncMeta(), patch))); }
    catch (e) {}
  }
  function moduleCtx(name) {
    const gen = moduleGen[name] || 0;
    return {
      getData: () => state.modules[name] || null,
      /* kind='edit'（默认）：用户真实改动，刷 updatedAt 并触发上传。
         kind='cache'：行情/汇率/自动派生数据，只存本机，不刷 updatedAt、
         不触发上传，绝不冒充真实改动去覆盖另一台设备。 */
      setData: (data, opts) => {
        if (!data || typeof data !== 'object') return;
        if (!loaded) return; /* 数据未加载完时模块内存是空壳，任何保存都不能落盘 */
        if ((moduleGen[name] || 0) !== gen) {
          if (mounted[name]) mountModule(name, false, true);
          return;
        }
        const kind = opts && opts.kind === 'cache' ? 'cache' : 'edit';
        const prev = state.modules[name];
        /* 空壳永不覆盖有数据：启动竞态/旧内存的空保存直接忽略并重挂，
           只有用户明确清空（allowEmpty）才放行。 */
        if (!(opts && opts.allowEmpty) && prev && !moduleIsEmpty(name, prev) && moduleIsEmpty(name, data)) {
          bumpModuleGen(name);
          if (mounted[name]) mountModule(name, false, true);
          setStatus('已阻止空数据覆盖' + ((NAV.find(n => n.id === name) || {}).label || name) + '，数据已恢复显示');
          return;
        }
        if (kind === 'cache') {
          data.updatedAt = prev && typeof prev.updatedAt === 'number' ? prev.updatedAt : (data.updatedAt || 0);
          state.modules[name] = data;
          persist();
        } else {
          data.updatedAt = Math.max(Date.now(), ((prev && prev.updatedAt) || 0) + 1);
          state.modules[name] = data;
          persist().then(() => scheduleSync());
        }
        renderHome();
      },
      toast: msg => setStatus(msg),
      navigate: id => showView(id)
    };
  }
  const remountTimers = {};
  function moduleModalOpen(name) {
    const box = $('mod-' + name);
    return !!(box && box.querySelector('.modal-ov.show,.q-ov.show'));
  }
  function mountModule(name, quick, force) {
    const mod = MODULES[name];
    const box = $('mod-' + name);
    if (!mod || !box) return;
    /* 数据加载完成前不挂载：此时 state 还是空壳，模块会把空数据当真数据，
       加载后又因「已挂载」不重挂，空壳保存会覆盖真数据。加载完成后
       启动流程会挂载当前视图。 */
    if (!loaded) return;
    /* 已挂载模块不重复挂载：重复挂载会重置模块内页签/滚动，
       并再次触发模块内自动刷新与同步。数据被同步/导入改动时才 force。 */
    if (mounted[name] && !quick && !force) return;
    /* 同步/导入触发的 force 重挂载若撞上弹窗打开，延后到弹窗关闭，
       否则整模块重写会关弹窗、丢正在填的表单。 */
    if (force && !quick && mounted[name] && moduleModalOpen(name)) {
      clearTimeout(remountTimers[name]);
      remountTimers[name] = setTimeout(() => mountModule(name, false, true), 1000);
      return;
    }
    if (quick && mod.openQuick) mod.openQuick(box, moduleCtx(name));
    else mod.mount(box, moduleCtx(name));
    mounted[name] = true;
  }
  function fmtMoney(v, cur) {
    if (v == null || !isFinite(v)) return '—';
    const sign = v < 0 ? '-' : '';
    return sign + (cur || '¥') + Math.abs(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  }
  function renderHome() {
    let assetSum = { total: null, todayPnl: null };
    let tradeSum = { monthPnl: 0, count: 0 };
    let reviewSum = { count: 0 };
    try { if (MODULES.asset) assetSum = MODULES.asset.summary(state.modules.asset); } catch (e) {}
    try { if (MODULES.trade) tradeSum = MODULES.trade.summary(state.modules.trade); } catch (e) {}
    try { if (MODULES.review) reviewSum = MODULES.review.summary(state.modules.review); } catch (e) {}
    $('heroTotal').textContent = fmtMoney(assetSum.total);
    const hd = $('heroDelta');
    if (assetSum.todayPnl == null) { hd.textContent = state.modules.asset ? '' : '暂无资产数据'; hd.className = 'muted'; }
    else {
      hd.textContent = '今日 ' + (assetSum.todayPnl >= 0 ? '+' : '') + fmtMoney(assetSum.todayPnl).replace('¥', '¥');
      hd.className = assetSum.todayPnl >= 0 ? 'up' : 'down';
    }
    renderModuleGrid(lastSrInfo, { assetSum, tradeSum, reviewSum });
  }
  let lastSrInfo = null;
  let lastSums = null;
  $('quickAsset').addEventListener('click', () => { showView('asset'); mountModule('asset', true); });
  $('quickReview').addEventListener('click', () => { showView('review'); mountModule('review', true); });
  $('quickTrade').addEventListener('click', () => { showView('trade'); mountModule('trade', true); });

  /* 旧数据导入：文件自动识别归属模块；同步时同 Gist 里的旧文件在模块为空时自动导入 */
  const LEGACY_FILES = { asset: 'asset-manager-data.json', trade: 'mt5-journal-data.json', review: 'cognition-review-data.json' };
  function tryImportLegacy(obj) {
    for (const name of ['asset', 'trade', 'review']) {
      const mod = MODULES[name];
      if (!mod || !mod.importLegacy) continue;
      let data = null;
      try { data = mod.importLegacy(obj); } catch (e) { data = null; }
      /* 空导入不覆盖已有数据（文件选错/空文件时保住本机数据） */
      if (data && !(moduleIsEmpty(name, data) && state.modules[name] && !moduleIsEmpty(name, state.modules[name]))) {
        data.updatedAt = Date.now();
        state.modules[name] = data;
        return name;
      }
    }
    return null;
  }
  $('btnImportLegacy').addEventListener('click', () => $('legacyFile').click());
  $('legacyFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    if (!loaded) { setStatus('数据加载中，稍后再导入'); return; }
    try {
      const obj = JSON.parse(await f.text());
      const name = tryImportLegacy(obj);
      if (!name) { setStatus('无法识别这个数据文件'); return; }
      bumpModuleGen(name);
      await persist(); scheduleSync(); renderHome();
      if (mounted[name]) mountModule(name, false, true);
      setStatus('旧数据已导入：' + NAV.find(n => n.id === name).label);
    } catch (err) { setStatus('导入失败：' + err.message); }
  });
  async function importLegacyFromGist(gist, fetchRawText) {
    const files = (gist && gist.files) || {};
    let imported = [];
    for (const name of ['asset', 'trade', 'review']) {
      if (state.modules[name]) continue; /* 只在模块为空时导入，绝不覆盖已有数据 */
      const mod = MODULES[name];
      if (!mod || !mod.importLegacy) continue;
      try {
        let data = null;
        if (name === 'review' && Object.keys(files).some(n => n.indexOf('cognition-review-data') === 0)) {
          data = mod.importLegacy({ files });
        } else if (files[LEGACY_FILES[name]]) {
          const text = await gistFileText(files[LEGACY_FILES[name]], fetchRawText);
          data = mod.importLegacy(JSON.parse(text));
        }
        /* 旧文件是空数据就不导入、不打新时间戳，避免空壳被推上 Gist */
        if (data && !moduleIsEmpty(name, data)) { data.updatedAt = Date.now(); state.modules[name] = data; imported.push(name); }
      } catch (e) { /* 旧文件损坏不阻断同步 */ }
    }
    return imported;
  }

  /* ---- 设置与同步 ---- */
  function openSettings() {
    const s = settings();
    $('sGistId').value = s.gistId;
    $('sToken').value = s.token;
    $('sGistSync').checked = s.gistSync;
    $('sR2Account').value = s.r2.accountId;
    $('sR2Bucket').value = s.r2.bucket;
    $('sR2AccessKey').value = s.r2.accessKeyId;
    $('sR2Secret').value = s.r2.secretAccessKey;
    $('sAcctUser').value = s.account.username;
    $('sAcctPass').value = '';
    $('sAcctCode').value = '';
    renderAccountState();
    $('testResult').textContent = '';
    $('syncResult').textContent = '';
    renderSyncState();
    refreshRestoreButtons();
    $('settingsModal').classList.remove('hidden');
  }
  /* 数据恢复入口：同步前快照（整份）与冲突备份（单模块），都在本机
     localStorage。恢复后打新时间戳并同步，另一台会拉到恢复的数据。 */
  function readJsonList(key) {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  }
  function refreshRestoreButtons() {
    const pre = readJsonList(LS_PRE_SYNC);
    const con = readJsonList(LS_CONFLICTS);
    const b1 = $('btnRestorePreSync'), b2 = $('btnRestoreConflict');
    if (b1) {
      b1.disabled = !pre.length;
      b1.textContent = pre.length
        ? '恢复同步前备份（' + new Date(pre[pre.length - 1].at).toLocaleString() + '）'
        : '恢复同步前备份（无）';
    }
    if (b2) {
      const last = con[con.length - 1];
      b2.disabled = !con.length;
      b2.textContent = last
        ? '恢复冲突备份（' + ((NAV.find(n => n.id === last.module) || {}).label || last.module) +
          ' · ' + new Date(last.at).toLocaleString() + '）'
        : '恢复冲突备份（无）';
    }
  }
  async function applyRestoredState(nextState, onlyModule) {
    if (onlyModule) {
      const data = nextState;
      data.updatedAt = Date.now();
      state.modules[onlyModule] = data;
      bumpModuleGen(onlyModule);
      if (mounted[onlyModule]) mountModule(onlyModule, false, true);
    } else {
      state = mergeState(emptyState(), nextState);
      for (const name of ['asset', 'trade', 'review']) {
        if (state.modules[name]) state.modules[name].updatedAt = Date.now();
        bumpModuleGen(name);
        if (mounted[name]) mountModule(name, false, true);
      }
    }
    await persist();
    renderHome();
    scheduleSync();
  }
  $('btnRestorePreSync').addEventListener('click', async () => {
    const pre = readJsonList(LS_PRE_SYNC);
    const last = pre[pre.length - 1];
    if (!last || !isValidStateShape(last.state)) { setStatus('没有可恢复的同步前备份'); return; }
    if (!confirm('恢复到 ' + new Date(last.at).toLocaleString() + ' 同步前的数据？当前数据会被这份备份替换，并同步到另一台。')) return;
    savePreSyncBackup(state);
    await applyRestoredState(last.state, null);
    setStatus('已恢复同步前备份，正在同步');
    refreshRestoreButtons();
  });
  $('btnRestoreConflict').addEventListener('click', async () => {
    const con = readJsonList(LS_CONFLICTS);
    const last = con[con.length - 1];
    if (!last || !last.data) { setStatus('没有可恢复的冲突备份'); return; }
    const label = (NAV.find(n => n.id === last.module) || {}).label || last.module;
    if (!confirm('恢复冲突备份里的' + label + '数据（' + new Date(last.at).toLocaleString() + '）？当前' + label + '数据会被替换，并同步到另一台。')) return;
    savePreSyncBackup(state);
    await applyRestoredState(last.data, last.module);
    setStatus('已恢复冲突备份（' + label + '），正在同步');
    refreshRestoreButtons();
  });
  function renderAccountState() {
    const s = settings();
    const el = $('acctState');
    if (!el) return;
    el.textContent = isAccountLoggedIn(s.account)
      ? '已登录 · ' + s.account.username + ' · 登录有效期至 ' +
        new Date(s.account.expiresAt).toLocaleDateString()
      : '未登录';
    $('btnAcctLogout').classList.toggle('hidden', !isAccountLoggedIn(s.account));
  }
  function saveAccountSession(account) {
    let s = {};
    try { s = JSON.parse(localStorage.getItem(LS_SETTINGS) || '{}'); } catch (e) { s = {}; }
    s.account = cleanAccount(account);
    localStorage.setItem(LS_SETTINGS, JSON.stringify(s));
    renderSyncState();
    renderAccountState();
  }
  async function accountAuth(kind) {
    const username = $('sAcctUser').value.trim();
    const password = $('sAcctPass').value;
    if (!username || !password) { setStatus('填用户名和密码'); return; }
    const btn = kind === 'register' ? $('btnAcctRegister') : $('btnAcctLogin');
    btn.disabled = true;
    setStatus(kind === 'register' ? '注册中…' : '登录中…');
    try {
      const body = { username, password };
      if (kind === 'register') body.setupCode = $('sAcctCode').value.trim();
      const data = kind === 'register'
        ? await accountRequest(fetch, '/auth/register',
            { method: 'POST', body, step: '注册' })
        : await accountLoginWithRetry(fetch, body, {
            onRetry: (n, max) => setStatus('登录连不上账号服务器（域名时通时断），自动重试第 ' + n + '/' + max + ' 次…')
          });
      saveSettingsFromInputs();
      saveAccountSession({ username: data.username, token: data.token, expiresAt: data.expiresAt });
      $('sAcctPass').value = '';
      $('sAcctCode').value = '';
      setStatus('已登录 · ' + data.username + '，正在同步');
      await syncNow();
    } catch (e) {
      const still = isAccountLoggedIn(settings().account);
      setStatus(errText(e) + (still
        ? '。本机登录态仍有效，数据照常同步，不用重复登录'
        : '。数据在本机安全，R2 直连/Gist 通道照常同步，稍后再登录'));
    } finally {
      btn.disabled = false;
    }
  }
  $('btnAcctLogin').addEventListener('click', () => accountAuth('login'));
  $('btnAcctRegister').addEventListener('click', () => accountAuth('register'));
  $('btnAcctLogout').addEventListener('click', async () => {
    const s = settings();
    try {
      await accountRequest(fetch, '/auth/logout',
        { method: 'POST', token: s.account.token, step: '退出登录' });
    } catch (e) { /* 服务端会话过期也照样清本机 */ }
    saveAccountSession({ username: s.account.username, token: '', expiresAt: 0 });
    setStatus('已退出账号同步，本机数据保留');
  });
  function closeSettings() { $('settingsModal').classList.add('hidden'); }
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettingsSide').addEventListener('click', openSettings);
  $('btnCloseSettings').addEventListener('click', closeSettings);
  $('settingsModal').addEventListener('click', e => { if (e.target === $('settingsModal')) closeSettings(); });
  /* 保存输入框当前值（清洗后回填）。立即同步/自动创建先调用它，
     不要求用户先点保存设置，避免用旧值或空值静默失败。 */
  function saveSettingsFromInputs() {
    const gistId = cleanGistId($('sGistId').value);
    const token = cleanCredential($('sToken').value);
    const r2 = cleanR2Config({
      accountId: $('sR2Account').value, bucket: $('sR2Bucket').value,
      accessKeyId: $('sR2AccessKey').value, secretAccessKey: $('sR2Secret').value
    });
    const wantGistSync = $('sGistSync').checked;
    const account = settings().account;
    const gistSync = gistSyncEnabled({ gistSync: wantGistSync, r2, account });
    const gistSyncBlocked = !wantGistSync && gistSync;
    $('sGistSync').checked = gistSync;
    $('sGistId').value = gistId;
    $('sToken').value = token;
    $('sR2Account').value = r2.accountId;
    $('sR2Bucket').value = r2.bucket;
    $('sR2AccessKey').value = r2.accessKeyId;
    $('sR2Secret').value = r2.secretAccessKey;
    localStorage.setItem(LS_SETTINGS, JSON.stringify({ gistId, token, r2, gistSync, account }));
    renderSyncState();
    return { gistId, token, r2, gistSync, gistSyncBlocked, account };
  }
  $('btnSaveSettings').addEventListener('click', () => {
    const s = saveSettingsFromInputs();
    const missing = r2MissingFields(s.r2);
    if (s.gistSyncBlocked) {
      setStatus('设置已保存 · 未登录账号且 R2 未配齐，Gist 备份同步不能关，已保持开启' + limitTag());
    } else if (missing.length === 0) {
      setStatus('设置已保存 · ' + (!s.gistSync ? '只走 R2（Gist 已关）'
        : (s.gistId && s.token ? 'R2 为主、Gist 备份双写' : 'R2 同步')) + limitTag());
    } else if (missing.length < 4) {
      setStatus('设置已保存 · R2 配置不完整（缺 ' +
        missing.map(k => R2_FIELD_LABELS[k]).join('、') + '），暂只用 Gist' + limitTag());
    } else {
      setStatus('设置已保存' + limitTag());
    }
  });

  let syncing = false, syncQueued = false, syncRetryTimer = null;
  /* 同步前本机快照：每次同步真正改动本机数据前，先把当前整份状态存一份
     到 localStorage（保留最近 3 份），同步出任何问题都能在设置里恢复。 */
  function savePreSyncBackup(snapshot) {
    try {
      const prev = JSON.parse(localStorage.getItem(LS_PRE_SYNC) || '[]');
      prev.push({ at: Date.now(), state: snapshot });
      let keep = prev.slice(-3);
      for (;;) {
        try { localStorage.setItem(LS_PRE_SYNC, JSON.stringify(keep)); return; }
        catch (e) { if (keep.length <= 1) return; keep = keep.slice(1); }
      }
    } catch (e) {}
  }
  function saveConflictBackups(conflicts) {
    if (!conflicts.length) return;
    try {
      const prev = JSON.parse(localStorage.getItem(LS_CONFLICTS) || '[]');
      const now = Date.now();
      for (const c of conflicts) prev.push({ at: now, module: c.module, kept: c.kept, data: c.loser });
      localStorage.setItem(LS_CONFLICTS, JSON.stringify(prev.slice(-10)));
    } catch (e) {}
  }
  async function gistSync() {
    if (!loaded) { setStatus('数据加载中，稍后再同步'); return false; }
    const s = settings();
    if (!s.token) { setStatus('先填 GitHub Token' + limitTag()); return false; }
    if (!s.gistId) { setStatus('未配置 Gist 同步' + limitTag()); return false; }
    if (syncing) { syncQueued = true; setStatus('同步中…'); return false; }
    syncing = true;
    setStatus('同步中…');
    const channel = createGistChannel(fetch, s.gistId, s.token);
    try {
      const remote = await channel.read();
      const meta = syncMeta();
      savePreSyncBackup(state);
      const plan = planSync(state, remote, meta.base || null);
      state = plan.state;
      const legacy = channel.legacyContext();
      const imported = legacy ? await importLegacyFromGist(legacy.gist, legacy.fetchRawText) : [];
      const needPush = plan.needPush || imported.length > 0;
      if (needPush) await channel.write(state, { conflicts: plan.conflicts });
      saveConflictBackups(plan.conflicts);
      if (!(await persist())) { setStatus('已同步到 Gist，本机保存失败'); return false; }
      saveSyncMeta({ base: syncBaseOf(state), lastSyncAt: Date.now(), failCount: 0, lastFailAt: 0, lastFailReason: '' });
      try {
        renderHome();
        /* 拉取/导入改了哪个已挂载模块，就失效并重挂哪个（不只当前视图），
           旧内存靠代际守卫挡住，弹窗打开时 mountModule 自行延后。 */
        const changed = new Set([...plan.pulled, ...imported]);
        for (const name of changed) {
          bumpModuleGen(name);
          if (mounted[name]) mountModule(name, false, true);
        }
      } catch (e) { /* 渲染异常不把已成功的同步报成失败 */ }
      const label = k => (NAV.find(n => n.id === k) || {}).label || k;
      const time = new Date().toLocaleTimeString();
      let msg;
      if (plan.conflicts.length) {
        msg = '同步冲突：' + plan.conflicts.map(c => label(c.module)).join('、') +
          '两边都改过，已保留较新一份，另一份已备份 · ' + time;
      } else if (plan.recovered && plan.recovered.length) {
        msg = '已阻止空数据覆盖，' + plan.recovered.map(label).join('、') + '数据已保留/恢复 · ' + time;
      } else if (plan.pulled.length && needPush) {
        msg = '已拉取更新（' + plan.pulled.map(label).join('、') + '）并上传 · ' + time;
      } else if (plan.pulled.length) {
        msg = '已拉取更新（' + plan.pulled.map(label).join('、') + '）· ' + time;
      } else if (needPush) {
        msg = '已上传到私有 Gist · ' + time;
      } else {
        msg = '已同步，无变化 · ' + time;
      }
      setStatus(msg + limitTag());
      return true;
    } catch (e) {
      const retryable = !e || e.retryable !== false;
      const failCount = (syncMeta().failCount || 0) + 1;
      saveSyncMeta({ failCount, lastFailAt: Date.now(), lastFailReason: errText(e) });
      let nextText = '';
      if (retryable) {
        const delay = Math.min(300000, 30000 * Math.pow(2, Math.min(failCount - 1, 4)));
        clearTimeout(syncRetryTimer);
        syncRetryTimer = setTimeout(() => { syncNow(); }, delay);
        nextText = ' · ' + Math.round(delay / 1000) + '秒后自动重试';
      }
      setStatus('同步失败：' + errText(e) + ' · ' + lastSyncText() + nextText + limitTag());
      return false;
    } finally {
      syncing = false;
      if (syncQueued) { syncQueued = false; syncNow(); }
    }
  }

  /* 双通道同步：R2 为主、Gist 备份双写。任一通道失败不丢数据、不推进
     base，失败通道下轮自动补齐；状态文案标明每个通道到哪一步。 */
  async function dualSync() {
    if (!loaded) { setStatus('数据加载中，稍后再同步'); return false; }
    const s = settings();
    if (syncing) { syncQueued = true; setStatus('同步中…'); return false; }
    syncing = true;
    setStatus('同步中…');
    try {
      /* 多通道任一通即同步成功（2026-12-23 根治）：账号与 R2 共用同一
         state.json，Gist 是独立副本但有旧副本防回滚守卫。两条以上通道
         时全部可降级；只剩单通道时失败照常报错。
         Gist 开关关着但已配置时不参与常规同步，只在主通道全失败时作
         应急通道（见下方），避免再出现单通道一断全断。 */
      const gistConfigured = !!(s.gistId && s.token);
      const multi = (isAccountLoggedIn(s.account) ? 1 : 0) +
        (isR2Configured(s.r2) ? 1 : 0) +
        (s.gistSync && gistConfigured ? 1 : 0) > 1;
      const channels = [];
      if (isAccountLoggedIn(s.account)) channels.push(createAccountChannel(fetch, s.account,
        { degradable: multi }));
      if (isR2Configured(s.r2)) channels.push(createR2Channel(fetch, s.r2,
        { degradable: multi }));
      let gistChannel = null;
      if (s.gistSync && gistConfigured) {
        gistChannel = createGistChannel(fetch, s.gistId, s.token,
          { degradable: multi });
        channels.push(gistChannel);
      }
      const result = await runDualSync({
        local: state,
        base: syncMeta().base || null,
        channels,
        setLocal: next => { state = next; },
        persist,
        savePreSyncBackup,
        saveConflictBackups,
        afterMerge: async () => {
          const legacy = gistChannel && gistChannel.legacyContext();
          return legacy ? importLegacyFromGist(legacy.gist, legacy.fetchRawText) : [];
        }
      });
      /* 应急通道：主通道全失败且 Gist 已配置但开关关着时，用 Gist 兜底
         保存本机数据（旧副本守卫防回滚）。应急成功不推进 base——主通道
         副本还旧着，推进 base 会让下次主通道同步误判；改为 2 分钟后
         自动重试主通道补齐。状态如实标注应急，不冒充主通道成功。 */
      let emergencyOk = false;
      if (result.status !== 'ok' && !s.gistSync && gistConfigured) {
        try {
          const emChannel = createGistChannel(fetch, s.gistId, s.token);
          const em = await runDualSync({
            local: state, base: syncMeta().base || null,
            channels: [emChannel],
            setLocal: next => { state = next; },
            persist, savePreSyncBackup, saveConflictBackups
          });
          emergencyOk = em.status === 'ok';
          if (emergencyOk) {
            result.pulled = Array.from(new Set(result.pulled.concat(em.pulled)));
            result.imported = result.imported.concat(em.imported);
          }
        } catch (e) { emergencyOk = false; }
      }
      const label = k => (NAV.find(n => n.id === k) || {}).label || k;
      if (result.status === 'ok') {
        saveSyncMeta({ base: syncBaseOf(state), lastSyncAt: Date.now(),
          failCount: 0, lastFailAt: 0, lastFailReason: '' });
      }
      try {
        renderHome();
        renderSyncState();
        const changed = new Set([...result.pulled, ...result.imported]);
        for (const name of changed) {
          bumpModuleGen(name);
          if (mounted[name]) mountModule(name, false, true);
        }
      } catch (e) { /* 渲染异常不把同步结果报反 */ }
      /* 另一台设备刚写了新版：本轮算同步成功，5 秒后再同步一轮拉取合并。 */
      if (result.status === 'ok' && result.channels.some(c => c.concurrentNewer)) {
        clearTimeout(syncRetryTimer);
        syncRetryTimer = setTimeout(() => { syncNow(); }, 5000);
      }
      let retryText = '';
      if (result.status !== 'ok') {
        const failCount = (syncMeta().failCount || 0) + 1;
        const reason = result.channels.filter(c => c.error)
          .map(c => c.name + '：' + errText(c.error)).join('；');
        saveSyncMeta({ failCount, lastFailAt: Date.now(), lastFailReason: reason });
        if (emergencyOk || result.retryable) {
          const delay = emergencyOk ? 120000 :
            Math.min(300000, 30000 * Math.pow(2, Math.min(failCount - 1, 4)));
          clearTimeout(syncRetryTimer);
          syncRetryTimer = setTimeout(() => { syncNow(); }, delay);
          retryText = ' · ' + Math.round(delay / 1000) + '秒后自动重试主通道';
        } else {
          retryText = ' · 修好配置后点「立即同步」';
        }
      }
      if (emergencyOk) {
        const badNames = result.channels.filter(c => !(c.readOk && c.writeOk))
          .map(c => c.name).join('、');
        setStatus('已同步（Gist 应急通道）· ' + badNames +
          '暂时连不上，数据已兜底保存未丢' + retryText + limitTag());
        return true;
      }
      const singleHint = channels.length === 1 && !gistConfigured &&
        !isAccountLoggedIn(s.account)
        ? ' · 当前只有一条同步通道，在设置里登录账号可多一条备用通道' : '';
      setStatus(formatDualSyncMessage(result,
        { label, lastSyncText: lastSyncText(), retryText }) + singleHint + limitTag());
      return result.status === 'ok';
    } catch (e) {
      setStatus('同步失败：' + errText(e) + ' · ' + lastSyncText() + limitTag());
      return false;
    } finally {
      syncing = false;
      if (syncQueued) { syncQueued = false; syncNow(); }
    }
  }
  /* 同步入口分发：已登录账号或配了 R2 走多通道；都没配与原来一致（只走 Gist）。 */
  function syncNow() {
    const s = settings();
    if (isAccountLoggedIn(s.account) || isR2Configured(s.r2)) return dualSync();
    const missing = r2MissingFields(s.r2);
    if (missing.length < 4 && !(s.gistId && s.token)) {
      setStatus('R2 配置不完整（缺 ' + missing.map(k => R2_FIELD_LABELS[k]).join('、') + '），填齐四项后同步' + limitTag());
      return Promise.resolve(false);
    }
    return gistSync();
  }
  /* 打开先拉取：启动/切回前台/进入模块时，距上次成功同步超 60 秒先同步。
     本机无真实改动时 gistSync 只拉不推，不会拿旧快照覆盖远端。 */
  function maybeSyncIfStale() {
    if (!loaded || syncing) return;
    if (!hasSyncConfig(settings())) return;
    if (Date.now() - (syncMeta().lastSyncAt || 0) < 60000) return;
    syncNow();
  }
  function scheduleSync() {
    if (!hasSyncConfig(settings())) return;
    clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, 2500);
  }
  $('btnSyncNow').addEventListener('click', async () => {
    const btn = $('btnSyncNow');
    btn.disabled = true;
    try {
      saveSettingsFromInputs();
      await syncNow();
    } catch (e) {
      setStatus('同步失败：' + errText(e) + limitTag());
    } finally {
      btn.disabled = false;
    }
  });
  const retryBtn = $('btnRetrySync');
  if (retryBtn) retryBtn.addEventListener('click', async () => {
    retryBtn.disabled = true;
    try { await syncNow(); } finally { retryBtn.disabled = false; }
  });
  window.addEventListener('online', () => { maybeSyncIfStale(); });
  $('btnCreateGist').addEventListener('click', async () => {
    if (!loaded) { setStatus('数据加载中，稍后再创建'); return; }
    const saved = saveSettingsFromInputs();
    const token = saved.token;
    if (!token) { setStatus('先填 GitHub Token'); return; }
    if (planAutoCreate($('sGistId').value).needsConfirm &&
        !confirm('将新建一个 Gist 并替换当前 Gist ID，本地数据会同步到新 Gist。继续？')) return;
    const btn = $('btnCreateGist');
    btn.disabled = true;
    setStatus('创建 Gist 中…');
    try {
      const id = await createGist((u, o) => fetchWithTimeout(fetch, u, o, 15000), token, state);
      $('sGistId').value = id;
      localStorage.setItem(LS_SETTINGS, JSON.stringify({ gistId: id, token, r2: saved.r2, gistSync: saved.gistSync, account: saved.account }));
      renderSyncState();
      if (await syncNow()) setStatus('已创建 Gist 并同步 · ' + new Date().toLocaleTimeString() + limitTag());
    } catch (e) {
      setStatus('创建失败：' + errText(e) + limitTag());
    } finally {
      btn.disabled = false;
    }
  });
  $('btnTestR2').addEventListener('click', async () => {
    const btn = $('btnTestR2');
    btn.disabled = true;
    $('testResult').textContent = '测试 R2 中…';
    try {
      const cfg = cleanR2Config({
        accountId: $('sR2Account').value, bucket: $('sR2Bucket').value,
        accessKeyId: $('sR2AccessKey').value, secretAccessKey: $('sR2Secret').value
      });
      $('testResult').textContent = await testR2Connection(fetch, cfg);
    } catch (e) {
      $('testResult').textContent = '测试失败：' + errText(e);
    } finally {
      btn.disabled = false;
    }
  });
  $('btnTestConnection').addEventListener('click', async () => {
    const btn = $('btnTestConnection');
    btn.disabled = true;
    $('testResult').textContent = '测试中…';
    try {
      $('testResult').textContent = await testConnection(fetch, $('sGistId').value, $('sToken').value);
    } catch (e) {
      $('testResult').textContent = '测试失败：' + errText(e);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---- 支压模块（合并单视图） ----
     一份危险名单（原版站数据），放量/缩量标签与 R 并入同一行（量能站数据，
     仅当两站快照日一致才标，不一致不标、绝不拿别的日期顶替）。
     A 股 + 美股都在；美股量能名单只含完好支撑，无标签就不标。 */
  const srState = {
    view: 'danger', market: 'A', danger: 'support',
    search: '', allSearch: '', zoneFilter: 'all'
  };
  const srCache = { orig: null, vol: null }; /* 每站 { manifest, A, US, errors } */
  const srFull = { A: null, US: null };      /* 全部支压位全量扫描，点开才下 */
  let srLoading = null;
  const histState = {
    type: 'paper', year: new Date().getFullYear(), month: new Date().getMonth(),
    date: null, data: {}, expKind: 'all', conKind: 'all'
  };

  function bust(url) { return url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(); }
  async function fetchJSON(url, label) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return await resp.json();
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise(r => setTimeout(r, 600));
      }
    }
    throw new Error(label + '取不到（' + (lastErr ? lastErr.message : '未知错误') + '）');
  }
  async function loadSrSite(siteKey, force) {
    if (srCache[siteKey] && !force) return srCache[siteKey];
    const base = SR_SITES[siteKey].base + 'data/';
    const manifest = await fetchJSON(bust(base + 'manifest.json'), '快照信息');
    const ver = encodeURIComponent(manifest.generated_at || '');
    const loadMarket = async (dangerFile, scanFile, label) => {
      try { return await fetchJSON(base + dangerFile + '?v=' + ver, label); }
      catch (e) { return fetchJSON(base + scanFile + '?v=' + ver, label); }
    };
    const [aRes, usRes] = await Promise.allSettled([
      loadMarket('a_danger.json', 'a_scan.json', 'A 股数据'),
      loadMarket('us_danger.json', 'us_scan.json', '美股数据')
    ]);
    const entry = {
      manifest,
      A: aRes.status === 'fulfilled' ? aRes.value : null,
      US: usRes.status === 'fulfilled' ? usRes.value : null,
      errors: [aRes, usRes].filter(r => r.status === 'rejected').map(r => r.reason.message)
    };
    srCache[siteKey] = entry;
    return entry;
  }
  /* 合并后名单行：原版行 + 量能信息（快照日一致才并）。 */
  function mergedRows(market) {
    const orig = srCache.orig;
    if (!orig || !orig[market]) return null;
    const vol = srCache.vol;
    const dateKey = market === 'A' ? 'snapshot_date_a' : 'snapshot_date_us';
    if (vol && vol[market] && vol.manifest[dateKey] &&
        vol.manifest[dateKey] === orig.manifest[dateKey]) {
      return mergeVolInfo(orig[market], vol[market]);
    }
    return orig[market];
  }
  function volDatesMatch(market) {
    const orig = srCache.orig, vol = srCache.vol;
    if (!orig || !vol) return false;
    const dateKey = market === 'A' ? 'snapshot_date_a' : 'snapshot_date_us';
    return !!vol.manifest[dateKey] && vol.manifest[dateKey] === orig.manifest[dateKey];
  }

  function fmtPct(x) {
    if (x === null || x === undefined) return '—';
    return (x * 100).toFixed(2) + '%';
  }
  function fmtSignedPct(x) {
    if (x === null || x === undefined) return '—';
    return (x > 0 ? '+' : '') + (x * 100).toFixed(2) + '%';
  }
  function pctSpan(x) {
    const cls = x === null || x === undefined ? '' : x > 0 ? 'pctUp' : x < 0 ? 'pctDown' : '';
    return '<span class="' + cls + '">' + fmtSignedPct(x) + '</span>';
  }
  /* 入选价标注：只标 A 股支撑名单。入选价 = 首次进入支撑危险区那天的收盘价
     （发布时算好存 entry_date/entry_close，离开再回来按回来那天重算）；
     今日涨跌 today_pct 发布时算好；较入选价现算。没有入选记录就不标。 */
  function entryMeta(r) {
    if (!r.entry_close || r.close === null || r.close === undefined) return '';
    const cum = r.close / r.entry_close - 1;
    const d = (r.entry_date || '').split('-');
    const dTxt = d.length === 3 ? Number(d[1]) + '月' + Number(d[2]) + '日' : (r.entry_date || '');
    return '入选价 <b>' + r.entry_close.toFixed(2) + '</b>（' + dTxt + '）· 较入选价 ' + pctSpan(cum);
  }
  function zoneText(z) {
    if (!z) return '';
    const dates = (z.touches || []).map(t => t.date).join(' / ');
    let s = z.lo.toFixed(2) + ' – ' + z.hi.toFixed(2) + ' · ' + z.n_touches + ' 次' + (dates ? ' · ' + dates : '');
    if (z.flipped) s += '<span class="tag flip">翻转</span>';
    if (z.flipped && z.hold_status === 'invalid') s += '<span class="tag plain">未托住</span>';
    if (z.flipped && z.hold_status === 'unverifiable') s += '<span class="tag plain">未验证</span>';
    if (z.crossed_edge) s += '<span class="tag plain">已穿区沿</span>';
    if (z.weekly_same_price) s += '<span class="tag plain">日周同价</span>';
    return '<div class="zone">' + s + '</div>';
  }
  function volTagsHtml(r) {
    let tags = '';
    if (r.is_new_danger) tags += '<span class="tag new">新增</span>';
    if (r.in_expansion_list) tags += '<span class="tag exp">放量</span>';
    if (r.mild_volume) tags += '<span class="tag exp">温和放量</span>';
    else if (r.in_contraction_list) tags += '<span class="tag con">缩量</span>';
    return tags;
  }
  /* 支撑类型显式标签：每只支撑危险票标明完好/翻转，与筛选同一口径。 */
  function kindTagHtml(r) {
    return srSupportKind(r) === 'flipped'
      ? '<span class="tag flipped">翻转支撑</span>'
      : '<span class="tag intact">完好支撑</span>';
  }

  function renderSrBanner() {
    const el = $('srBanner');
    const entry = srCache.orig;
    if (!entry) {
      el.className = 'banner stale';
      el.innerHTML = '<b>数据未取到。</b>请点刷新数据重试。';
      return;
    }
    const m = entry.manifest;
    const today = new Date();
    const todayStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    const oldest = [m.snapshot_date_us, m.snapshot_date_a].filter(Boolean).sort()[0];
    const age = oldest ? tradingDaysBetween(oldest, todayStr) : 999;
    const stale = age > 2;
    el.className = 'banner' + (stale ? ' stale' : '');
    const val = m.validation || {};
    const ms = m.market_status || {};
    const valText = val.status === 'PASS'
      ? '<span class="ok">校验通过</span>'
      : val.status === 'PARTIAL'
        ? '<span class="bad">' + (ms.A === 'PASS' ? 'A股已更新' : 'A股未更新') + '，' + (ms.US === 'PASS' ? '美股已更新' : '美股未更新') + '</span>'
        : '<span class="bad">校验：' + esc(val.status || '未知') + '</span>';
    const vol = srCache.vol;
    let volLine = '';
    if (vol) {
      const vm = vol.manifest;
      volLine = '<br>量能快照：A 股 ' + (vm.snapshot_date_a || '—') + ' · 美股 ' + (vm.snapshot_date_us || '—') +
        (vm.volume_rule ? ' · 放量 R ≥ ' + (vm.volume_rule.expansion_min ?? '—') +
          ' · 缩量 R ≤ ' + (vm.volume_rule.contraction_max ?? '—') + '（窗口 ' + (vm.volume_rule.window ?? '—') + ' 日）' : '') +
        (!volDatesMatch('A') || !volDatesMatch('US') ? ' · <b class="bad">量能快照日与名单不一致的 market 不标量能标签</b>' : '');
    } else {
      volLine = '<br>量能数据未取到，不标放量/缩量标签。';
    }
    el.innerHTML =
      '快照：A 股 <b>' + (m.snapshot_date_a || '—') + '</b> · 美股 <b>' + (m.snapshot_date_us || '—') + '</b> · ' + valText +
      '<br>生成 ' + (m.generated_at || '—') + '（UTC）· 成功取数 A 股 ' + (m.a_success ?? '—') + '/' + (m.a_universe ?? '—') +
      ' · 美股 ' + (m.us_success ?? '—') + '/' + (m.us_universe ?? '—') + volLine +
      (entry.errors.length ? '<br><b class="bad">' + esc(entry.errors.join('；')) + '</b>' : '') +
      (stale ? '<br><b class="bad">过期提示：快照已超过 2 个交易日未更新（最早快照日 ' + oldest + '，距今约 ' + age + ' 个交易日），旧数据不得当作新数据使用。</b>' : '');
  }
  function renderSrNotes() {
    $('srNotes').innerHTML =
      '<p>进入条件：收盘价在区内（距离 0），或离支撑区沿 ≤1%、离压力区沿 ≤3%。一只票可同时进两个细区。危险区是价格贴近区沿的位置提示，不是买卖信号。只显示当前市场。</p>' +
      '<p>完好支撑指危险区里没有翻转区。工作台支撑名单只展示完好支撑，翻转支撑不在此展示，摘要与分区只数均为完好口径。</p>' +
      '<p>入选价（仅 A 股支撑名单）：首次进入支撑危险区那天的收盘价，从 2026 年 12 月 14 日起记；离开名单再回来，按回来那天重新算。今日涨跌跟前一交易日比。</p>' +
      '<p>量能：R = 当日成交量 / 前 20 日均量。放量 R ≥ 1.5，缩量 R ≤ 0.7，只对支撑危险名单过滤（K 线不足 20 根的票 R 为空，不进量能名单）。美股量能只做完好支撑。历史回测（2026-05-29 → 2026-11-26，A 股）三臂全部亏损：原版 −8.43%、放量 −2.50%、缩量 −6.44%；美股分区暂无回测结果。名单不是买入建议。</p>' +
      '<p>图例：支撑区蓝色色带，压力区/翻转区橙色色带，第二道及更远支撑灰色虚线；K 线红涨绿跌，下方为成交量。区按冻结规格算出（摆动点前后各 5 根、区宽 ≤ 触碰时 ATR(14)、≥2 次触碰、破区只看收盘价越过区沿）。只画区，不打分、不给信号。</p>';
  }

  function srCardHtml(r) {
    const { market, danger } = srState;
    const zones = danger === 'support'
      ? (r.supports || []).concat(r.flipped_supports || [])
      : (r.resistances || []).concat(r.flipped_resistances || []);
    const nearPct = danger === 'support' ? 0.01 : 0.03;
    const near = zones.filter(z => z.distance <= nearPct).map(zoneText).join('');
    const d = danger === 'support' ? r.nearest_support_distance : r.nearest_resistance_distance;
    const cur = r.currency === 'CNY' ? '元' : '$';
    const showEntry = market === 'A' && danger === 'support';
    const meta = [];
    if (showEntry && entryMeta(r)) meta.push(entryMeta(r));
    meta.push((danger === 'support' ? '距支撑区 ' : '距压力区 ') + '<b>' + fmtPct(d) + '</b>');
    if (r.volume_ratio !== null && r.volume_ratio !== undefined) {
      meta.push('R <b>' + Number(r.volume_ratio).toFixed(2) + '</b>');
    }
    const today = showEntry && r.today_pct !== null && r.today_pct !== undefined
      ? ' <span class="muted" style="font-size:12.5px">今日</span> ' + pctSpan(r.today_pct) : '';
    return '<button type="button" class="srcard" data-symbol="' + esc(r.symbol) + '">' +
      '<div class="top"><span class="name">' + esc(r.symbol) + ' ' + esc(r.name || '') +
      (danger === 'support' ? kindTagHtml(r) : '') + volTagsHtml(r) + '</span>' +
      '<span class="close">' + (r.close === null || r.close === undefined ? '数据未取到' : r.close.toFixed(2) + ' ' + cur) + today + '</span></div>' +
      '<div class="meta">' + meta.join(' · ') + '</div>' + near + '</button>';
  }

  function renderSr() {
    document.querySelectorAll('#srViewSeg button').forEach(b =>
      b.classList.toggle('on', b.getAttribute('data-srview') === srState.view));
    document.querySelectorAll('#srMarketSeg button').forEach(b =>
      b.classList.toggle('on', b.getAttribute('data-market') === srState.market));
    document.querySelectorAll('#srDangerSeg button').forEach(b =>
      b.classList.toggle('on', b.getAttribute('data-danger') === srState.danger));
    $('srDangerControls').classList.toggle('hidden', srState.view !== 'danger');
    $('srAllSection').classList.toggle('hidden', srState.view !== 'all');
    $('srHistorySection').classList.toggle('hidden', srState.view !== 'history');
    $('srRemovedSection').classList.toggle('hidden', srState.view !== 'removed');
    renderSrBanner();
    renderSrNotes();
    if (srState.view === 'all') { renderSrAll(); return; }
    if (srState.view === 'history') { renderHistory(); return; }
    if (srState.view === 'removed') { renderSrRemoved(); return; }

    const rows = mergedRows(srState.market);
    if (!rows) {
      $('srSummary').textContent = '';
      $('srCards').innerHTML = '<div class="empty">数据未取到，点刷新数据重试</div>';
      return;
    }
    const c = srCounts(rows);
    /* 支撑侧只展示完好支撑（Liu 2026-12-15：翻转支撑不做了，
       仅工作台展示层去掉，管线与原站不动）。摘要数字同步完好口径。 */
    const intactRows = rows.filter(r => r.in_support_danger && !hasFlippedSupport(r));
    const intactNew = intactRows.filter(r => r.is_new_danger).length;
    const intactExp = intactRows.filter(r => r.in_expansion_list).length;
    const intactCon = intactRows.filter(r => r.in_contraction_list).length;
    let list = srFilter(rows, { market: srState.market, danger: srState.danger, volList: 'all', kind: 'all' });
    if (srState.danger === 'support') list = list.filter(r => !hasFlippedSupport(r));
    const q = srState.search.trim().toLowerCase();
    if (q) list = list.filter(r => (r.symbol + ' ' + (r.name || '')).toLowerCase().includes(q));
    const marketLabel = srState.market === 'A' ? 'A 股' : '美股';
    $('srSummary').innerHTML = '<b>' + marketLabel + '</b> · 完好支撑 <b>' + c.intact + '</b> 只（新增 ' + intactNew +
      ' · 放量 ' + intactExp + ' · 缩量 ' + intactCon + ' · 量能正常 ' + (c.intact - intactExp - intactCon) +
      '）· 压力危险 <b>' + c.resistance +
      '</b> 只（新增 ' + c.resistanceNew + '）· 当前显示 <b>' + list.length + '</b> 只';
    if (srState.danger === 'support') {
      /* 总览+子分区全展开：完好支撑总数下分放量/缩量/量能正常，
         子分区 0 只也保留标题看全貌；搜索时空子分区隐藏。 */
      $('srCards').innerHTML = srSections(list).map(s =>
        '<div class="srsection"><span class="srsection-title ' + s.kind + '">' + s.label + ' ' +
        s.rows.length + '只</span></div>' +
        s.subs.filter(sub => !q || sub.rows.length).map(sub =>
          '<div class="srsubsection"><span class="srsubsection-title ' + sub.key + '">' + sub.label +
          ' ' + sub.rows.length + '只</span></div>' +
          sub.rows.map(srCardHtml).join('')
        ).join('')
      ).join('');
    } else if (!list.length) {
      $('srCards').innerHTML = '<div class="empty">暂无进入该名单的票</div>';
    } else {
      $('srCards').innerHTML = list.map(srCardHtml).join('');
    }
    document.querySelectorAll('#srCards .srcard').forEach(el => {
      el.addEventListener('click', () => showSrDetail(el.getAttribute('data-symbol')));
    });
  }

  /* 全部支压位：全量扫描点开才下载（约危险名单 4 倍大），与原站一致。 */
  async function loadSrFull(market) {
    if (srFull[market]) return srFull[market];
    const entry = srCache.orig;
    if (!entry) throw new Error('快照未取到');
    const ver = encodeURIComponent(entry.manifest.generated_at || '');
    const file = market === 'A' ? 'a_scan.json' : 'us_scan.json';
    const rows = await fetchJSON(SR_SITES.orig.base + 'data/' + file + '?v=' + ver,
      market === 'A' ? 'A 股数据' : '美股数据');
    srFull[market] = volDatesMatch(market) && srCache.vol[market]
      ? mergeVolInfo(rows, srCache.vol[market]) : rows;
    return srFull[market];
  }
  function allZonesOf(r) {
    return (r.supports || []).concat(r.resistances || [], r.flipped_supports || [], r.flipped_resistances || []);
  }
  async function renderSrAll() {
    const market = srState.market;
    if (!srFull[market]) {
      $('srAllCount').textContent = '正在加载全量数据……';
      $('srAllCards').innerHTML = '<div class="empty">加载中…</div>';
      try { await loadSrFull(market); }
      catch (e) {
        $('srAllCount').textContent = '全量数据取不到（' + e.message + '），请点刷新数据重试。';
        $('srAllCards').innerHTML = '';
        return;
      }
      if (srState.view !== 'all' || srState.market !== market) return;
    }
    const q = srState.allSearch.trim().toLowerCase();
    const f = srState.zoneFilter;
    let rows = srFull[market].slice();
    if (q) rows = rows.filter(r => (r.symbol + ' ' + (r.name || '')).toLowerCase().includes(q));
    if (f === 'valid') rows = rows.filter(r => r.has_valid_zone);
    if (f === 'none') rows = rows.filter(r => !r.has_valid_zone);
    if (f === 'weekly') rows = rows.filter(r => allZonesOf(r).some(z => z.weekly_same_price));
    $('srAllCount').innerHTML = (market === 'A' ? 'A 股' : '美股') + '共 <b>' + rows.length + '</b> 只';
    const cur = market === 'A' ? '元' : '$';
    $('srAllCards').innerHTML = rows.length ? rows.map(r => {
      const sup = (r.supports || []).concat(r.flipped_supports || []).map(zoneText).join('');
      const res = (r.resistances || []).concat(r.flipped_resistances || []).map(zoneText).join('');
      return '<button type="button" class="srcard" data-symbol="' + esc(r.symbol) + '">' +
        '<div class="top"><span class="name">' + esc(r.symbol) + ' ' + esc(r.name || '') + volTagsHtml(r) + '</span>' +
        '<span class="close">' + (r.close === null || r.close === undefined ? '数据未取到' : r.close.toFixed(2) + ' ' + cur) + '</span></div>' +
        '<div class="meta">距支撑 <b>' + fmtPct(r.nearest_support_distance) + '</b> · 距压力 <b>' + fmtPct(r.nearest_resistance_distance) + '</b>' +
        (r.volume_ratio !== null && r.volume_ratio !== undefined ? ' · R <b>' + Number(r.volume_ratio).toFixed(2) + '</b>' : '') + '</div>' +
        (sup ? '<div class="zgroup">支撑区</div>' + sup : '') +
        (res ? '<div class="zgroup">压力区</div>' + res : '') +
        (!sup && !res ? '<div class="zone">无有效区</div>' : '') + '</button>';
    }).join('') : '<div class="empty">没有符合的票</div>';
    document.querySelectorAll('#srAllCards .srcard').forEach(el => {
      el.addEventListener('click', () => showSrDetail(el.getAttribute('data-symbol')));
    });
  }

  /* 历史回顾：纸面名单（原站 paper_lists，仅 A 股）与量能名单
     （量能站 volume_lists / us_volume_lists）两份存档都在。 */
  function histKey() { return histState.type + ':' + srState.market; }
  async function loadHistory() {
    const key = histKey();
    if (histState.data[key]) return histState.data[key];
    let url, label;
    if (histState.type === 'paper') {
      url = SR_SITES.orig.base + 'data/paper_lists.json'; label = '历史名单';
    } else {
      url = SR_SITES.vol.base + 'data/' + (srState.market === 'A' ? 'volume_lists.json' : 'us_volume_lists.json');
      label = '量能历史名单';
    }
    const data = await fetchJSON(bust(url), label);
    histState.data[key] = data;
    const keys = Object.keys(data.dates || {}).sort();
    if (keys.length && (!histState.date || !data.dates[histState.date])) {
      histState.date = keys[keys.length - 1];
      const p = histState.date.split('-').map(Number);
      histState.year = p[0]; histState.month = p[1] - 1;
    }
    return data;
  }
  function histDateStr(y, m, d) {
    return y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  }
  async function renderHistory() {
    /* 美股没有纸面名单，自动切到量能名单，别让用户对着空页。 */
    if (srState.market === 'US' && histState.type === 'paper') histState.type = 'volume';
    document.querySelectorAll('#histTypeSeg button').forEach(b =>
      b.classList.toggle('on', b.getAttribute('data-hist') === histState.type));
    let data;
    try {
      $('calHint').textContent = histState.data[histKey()] ? '' : '正在加载历史名单……';
      data = await loadHistory();
      try { await loadSrRemoved(histState.type === 'volume' && srState.market === 'US'); } catch (e) {}
      $('calHint').textContent = '';
    } catch (e) {
      $('calHint').textContent = '历史名单取不到：' + e.message + '，请稍后重试。';
      return;
    }
    const dates = data.dates || {};
    $('calMonth').textContent = histState.year + '年' + (histState.month + 1) + '月';
    let html = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
      .map(w => '<div class="calwd">' + w + '</div>').join('');
    const lead = (new Date(histState.year, histState.month, 1).getDay() + 6) % 7;
    for (let i = 0; i < lead; i++) html += '<div class="calday empty"></div>';
    const dim = new Date(histState.year, histState.month + 1, 0).getDate();
    for (let d = 1; d <= dim; d++) {
      const ds = histDateStr(histState.year, histState.month, d);
      const remHist = (histState.type === 'volume' && srState.market === 'US') ? srRemovedUsCache : srRemovedCache;
      const has = !!dates[ds] || !!(remHist && remHist[ds]);
      const cls = 'calday' + (has ? ' has' : ' dim') + (ds === histState.date ? ' sel' : '');
      html += has
        ? '<button type="button" class="' + cls + '" data-date="' + ds + '">' + d + '</button>'
        : '<div class="' + cls + '">' + d + '</div>';
    }
    $('calGrid').innerHTML = html;
    document.querySelectorAll('#calGrid button.calday').forEach(btn => {
      btn.addEventListener('click', () => { histState.date = btn.getAttribute('data-date'); renderHistory(); });
    });
    renderHistoryLists(data);
  }
  function histRowsHtml(items, ccy) {
    return items.length ? '<div class="card listcard">' + items.map(r =>
      '<div class="row"><span><b>' + esc(r.symbol) + '</b> ' + esc(r.name || '') +
      (r.flipped === true ? '<span class="tag flip">翻转</span>' : '') + '</span>' +
      '<span class="r">' + (r.close === null || r.close === undefined ? '数据未取到' : r.close.toFixed(2) + ' ' + ccy) +
      '<br><span class="sub">距支撑 ' + fmtPct(r.nearest_support_distance) + '</span></span></div>').join('') + '</div>'
      : '<div class="empty">这天该名单为空</div>';
  }
  function renderHistoryLists(data) {
    const entry = histState.date ? (data.dates || {})[histState.date] : null;
    if (!entry) {
      $('historyMeta').textContent = '这天没有名单。';
      $('historyLists').innerHTML = '';
      $('historyNote').textContent = data.excluded_note || data.note || '';
      renderHistoryRemoved(histState.date, histState.type === 'volume' && srState.market === 'US');
      return;
    }
    const p = histState.date.split('-').map(Number);
    const dateTxt = p[0] + '年' + p[1] + '月' + p[2] + '日';
    if (histState.type === 'paper') {
      $('historyMeta').innerHTML = '<b>' + dateTxt + '</b>名单（快照 ' + (entry.snapshot_date_a || '—') +
        '，校验 ' + esc(entry.validation_status || '—') + '）· 完好臂 <b>' + entry.intact.length +
        '</b> 只 · 翻转臂 <b>' + entry.flipped.length + '</b> 只';
      $('historyLists').innerHTML =
        '<div class="sectitle">完好臂（' + entry.intact.length + ' 只）</div>' + histRowsHtml(entry.intact, '元') +
        '<div class="sectitle" style="margin-top:16px">翻转臂（' + entry.flipped.length + ' 只）</div>' + histRowsHtml(entry.flipped, '元');
    } else {
      const ccy = srState.market === 'A' ? '元' : '$';
      const exp = entry.expansion || [], con = entry.contraction || [];
      const filterKind = (items, kind) => kind === 'all' ? items
        : items.filter(r => kind === 'flipped' ? r.flipped === true : r.flipped !== true);
      const kindSeg = (which, kind, items) =>
        '<div class="seg histkind" data-which="' + which + '">' +
        [['all', '全部（' + items.length + '）'],
         ['intact', '完好支撑（' + items.filter(r => r.flipped !== true).length + '）'],
         ['flipped', '翻转支撑（' + items.filter(r => r.flipped === true).length + '）']]
          .map(([k, label]) => '<button type="button" data-kind="' + k + '"' +
            (k === kind ? ' class="on"' : '') + '>' + label + '</button>').join('') + '</div>';
      $('historyMeta').innerHTML = '<b>' + dateTxt + '</b>量能名单（' + (srState.market === 'A' ? 'A 股' : '美股') +
        '）· 放量 <b>' + exp.length + '</b> 只 · 缩量 <b>' + con.length + '</b> 只';
      $('historyLists').innerHTML =
        '<div class="sectitle">放量名单（' + exp.length + ' 只）</div>' +
        (srState.market === 'A' ? kindSeg('exp', histState.expKind, exp) : '') +
        histRowsHtml(filterKind(exp, histState.expKind), ccy) +
        '<div class="sectitle" style="margin-top:16px">缩量名单（' + con.length + ' 只）</div>' +
        (srState.market === 'A' ? kindSeg('con', histState.conKind, con) : '') +
        histRowsHtml(filterKind(con, histState.conKind), ccy);
      document.querySelectorAll('.histkind button').forEach(b => {
        b.addEventListener('click', () => {
          const which = b.parentElement.getAttribute('data-which');
          if (which === 'exp') histState.expKind = b.getAttribute('data-kind');
          else histState.conKind = b.getAttribute('data-kind');
          renderHistory();
        });
      });
    }
    $('historyNote').textContent = data.excluded_note || data.note || '';
    const remHist2 = (histState.type === 'volume' && srState.market === 'US') ? srRemovedUsCache : srRemovedCache;
    renderHistoryRemoved(remHist2 && remHist2[histState.date] ? histState.date : (entry.snapshot_date_a || entry.benchmark_date || histState.date), histState.type === 'volume' && srState.market === 'US');
  }


  /* 今日移走 / 历史移走 (2026-12-17): 读原版站 data/removed.json，
     完好支撑名单被移走的股票和原因，口径与两站一致。 */
  let srRemovedCache = null, srRemovedUsCache = null;
  async function loadSrRemoved(us) {
    if (us) { if (!srRemovedUsCache) srRemovedUsCache = await fetchJSON(bust(SR_SITES.orig.base + 'data/removed_us.json'), '美股移走名单'); return srRemovedUsCache; }
    if (!srRemovedCache) srRemovedCache = await fetchJSON(bust(SR_SITES.orig.base + 'data/removed.json'), '移走名单');
    return srRemovedCache;
  }
  function removedCardsHtml(items) {
    if (!items.length) return '<div class="empty">这天没有移走的</div>';
    return items.map(r =>
      '<div class="srcard"><div class="top"><span class="name">' + esc(r.symbol) + ' ' + esc(r.name || '') + '</span>' +
      '<span class="close">' + (r.prev_close == null ? '—' : r.prev_close.toFixed(2)) + ' → ' +
      (r.close == null ? '—' : r.close.toFixed(2)) + ' 元 ' + pctSpan(r.pct) + '</span></div>' +
      '<div class="meta">' + esc(r.reason) +
      (r.reason === '涨离支撑区' && r.distance != null ? '（距离 ' + fmtPct(r.distance) + '）' : '') + '</div></div>').join('');
  }
  async function renderSrRemoved() {
    try {
      const hist = await loadSrRemoved();
      const keys = Object.keys(hist).sort();
      const key = keys[keys.length - 1];
      if (!key) { $('srRemovedMeta').textContent = '还没有移走记录'; return; }
      $('srRemovedMeta').innerHTML = 'A股 <b>' + key + '</b> 从完好支撑名单移走 <b>' + hist[key].removed.length +
        '</b> 只（跟 ' + hist[key].prev_date + ' 名单比）';
      $('srRemovedCards').innerHTML = removedCardsHtml(hist[key].removed);
      try {
        const histUs = await loadSrRemoved(true);
        const keysUs = Object.keys(histUs).sort();
        const keyUs = keysUs[keysUs.length - 1];
        if (keyUs) {
          $('srRemovedUsMeta').innerHTML = '美股 <b>' + keyUs + '</b> 从完好支撑名单移走 <b>' + histUs[keyUs].removed.length + '</b> 只（跟 ' + histUs[keyUs].prev_date + ' 名单比）';
          $('srRemovedUsCards').innerHTML = removedCardsHtml(histUs[keyUs].removed);
        } else { $('srRemovedUsMeta').textContent = '美股移走记录从今晚刷新起开始记'; }
      } catch (err) { $('srRemovedUsMeta').textContent = '美股移走记录从今晚刷新起开始记'; }
    } catch (e) {
      $('srRemovedMeta').textContent = '移走名单取不到，点刷新数据重试';
    }
  }
  async function renderHistoryRemoved(snapshotDate, us) {
    const el = $('historyRemoved');
    if (!el) return;
    try {
      const hist = await loadSrRemoved(us);
      const e = snapshotDate ? hist[snapshotDate] : null;
      el.innerHTML = e
        ? '<div class="sectitle" style="margin-top:16px">这天从完好支撑移走（' + e.removed.length + ' 只）</div>' + removedCardsHtml(e.removed)
        : '<div class="sectitle" style="margin-top:16px">这天移走（无记录）</div>';
    } catch (err) { el.innerHTML = ''; }
  }

  async function ensureSrData(force) {
    if (srLoading && !force) return srLoading;
    if (force) { srFull.A = null; srFull.US = null; histState.data = {}; }
    srLoading = (async () => {
      const [origRes, volRes] = await Promise.allSettled([loadSrSite('orig', force), loadSrSite('vol', force)]);
      if (origRes.status === 'rejected') srCache.orig = null;
      if (volRes.status === 'rejected') srCache.vol = null;
      renderSr();
      renderHomeSr();
    })();
    try { await srLoading; } finally { srLoading = null; }
  }

  /* 首页支压前 3 只：A 股完好支撑（翻转不展示），按距支撑区由近到远，带量能标签。 */
  function renderHomeSr() {
    const rows = mergedRows('A');
    if (!rows) {
      renderModuleGrid(null);
      $('homeSrList').innerHTML = '<div class="empty">支压数据未取到</div>';
      $('homeSrMore').textContent = '';
      $('homeSrNote').textContent = '';
      return;
    }
    const c = srCounts(rows);
    const intactNew = rows.filter(r => r.in_support_danger && !hasFlippedSupport(r) && r.is_new_danger).length;
    renderModuleGrid({ count: c.intact, newCount: intactNew });
    const top = srFilter(rows, { market: 'A', danger: 'support', volList: 'all', kind: 'intact' }).slice(0, 3);
    $('homeSrList').innerHTML = top.length ? top.map(r => {
      const today = r.today_pct === null || r.today_pct === undefined ? '' : pctSpan(r.today_pct);
      return '<button type="button" class="row" data-symbol="' + esc(r.symbol) + '"><span><b>' +
        esc(r.symbol) + ' ' + esc(r.name || '') + '</b>' + kindTagHtml(r) + volTagsHtml(r) + '</span>' +
        '<span class="r">' + today + '<br><span class="sub">距支撑 ' + fmtPct(r.nearest_support_distance) + '</span></span></button>';
    }).join('') : '<div class="empty">暂无支撑危险的票</div>';
    document.querySelectorAll('#homeSrList .row').forEach(el => {
      el.addEventListener('click', () => {
        srState.market = 'A'; srState.view = 'danger'; srState.danger = 'support';
        showView('sr'); showSrDetail(el.getAttribute('data-symbol'));
      });
    });
    $('homeSrMore').textContent = c.intact + ' 只 ›';
    $('homeSrNote').textContent = '快照 ' + (srCache.orig.manifest.snapshot_date_a || '—') + ' · A 股完好支撑';
  }
  $('homeSrMore').addEventListener('click', () => showView('sr'));

  /* ---- 支压详情（K 线 + 全部区） ---- */
  function drawChart(canvas, kl, rec) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const padL = 56, padR = 10, padT = 14, padB = 22;
    const volH = 70, priceH = H - volH - padT - padB;
    const n = kl.date.length;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) { lo = Math.min(lo, kl.low[i]); hi = Math.max(hi, kl.high[i]); }
    allZonesOf(rec).forEach(z => { lo = Math.min(lo, z.lo); hi = Math.max(hi, z.hi); });
    const span = (hi - lo) || 1;
    lo -= span * 0.04; hi += span * 0.04;
    const px = i => padL + (i / Math.max(n - 1, 1)) * (W - padL - padR);
    const py = v => padT + ((hi - v) / (hi - lo)) * priceH;
    const cw = Math.max(1, (W - padL - padR) / n * 0.7);
    function band(z, color, fill, dashed, label) {
      ctx.fillStyle = fill;
      ctx.fillRect(padL, py(z.hi), W - padL - padR, py(z.lo) - py(z.hi));
      ctx.strokeStyle = color; ctx.lineWidth = 1.4;
      ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath(); ctx.moveTo(padL, py(z.hi)); ctx.lineTo(W - padR, py(z.hi)); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(padL, py(z.lo)); ctx.lineTo(W - padR, py(z.lo)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color; ctx.font = '12px sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(label, padL + 4, Math.max(py(z.hi) - 4, 12));
    }
    (rec.supports || []).forEach((z, i) => {
      if (i === 0) band(z, '#2563eb', 'rgba(37,99,235,0.12)', false,
        '支撑 ' + z.lo.toFixed(2) + '–' + z.hi.toFixed(2) + ' · ' + z.n_touches + '次 · ' + z.first_touch + '～' + z.last_touch);
      else band(z, '#6b7280', 'rgba(107,114,128,0.08)', true,
        '支撑 ' + z.lo.toFixed(2) + '–' + z.hi.toFixed(2) + ' · ' + z.n_touches + '次');
    });
    (rec.flipped_supports || []).forEach(z => {
      if (z.hold_status === 'invalid' || z.hold_status === 'unverifiable') {
        band(z, '#6b7280', 'rgba(107,114,128,0.08)', true,
          '翻转区（未托住） ' + z.lo.toFixed(2) + '–' + z.hi.toFixed(2) + ' · ' + z.n_touches + '次');
      } else {
        band(z, '#d97706', 'rgba(217,119,6,0.10)', false,
          '翻转支撑 ' + z.lo.toFixed(2) + '–' + z.hi.toFixed(2) + ' · ' + z.n_touches + '次');
      }
    });
    (rec.resistances || []).concat(rec.flipped_resistances || []).forEach(z =>
      band(z, '#d97706', 'rgba(217,119,6,0.12)', false,
        (z.flipped ? '翻转压力 ' : '压力 ') + z.lo.toFixed(2) + '–' + z.hi.toFixed(2) + ' · ' + z.n_touches + '次 · ' + z.first_touch + '～' + z.last_touch));
    for (let i = 0; i < n; i++) {
      const up = kl.close[i] >= kl.open[i];
      const c = up ? '#e05252' : '#2ca06a';
      ctx.strokeStyle = c; ctx.fillStyle = c; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px(i), py(kl.high[i])); ctx.lineTo(px(i), py(kl.low[i])); ctx.stroke();
      const y1 = py(Math.max(kl.open[i], kl.close[i])), y2 = py(Math.min(kl.open[i], kl.close[i]));
      ctx.fillRect(px(i) - cw / 2, y1, cw, Math.max(1, y2 - y1));
    }
    for (let k = 0; k <= 4; k++) {
      const v = lo + ((hi - lo) * k) / 4;
      ctx.fillStyle = '#4b5563'; ctx.font = '11px sans-serif'; ctx.textAlign = 'left';
      ctx.fillText(v.toFixed(2), 4, py(v) + 4);
      ctx.strokeStyle = '#e5e7eb'; ctx.beginPath(); ctx.moveTo(padL, py(v)); ctx.lineTo(W - padR, py(v)); ctx.stroke();
    }
    const vTop = padT + priceH + 8, vBot = H - padB;
    let vmax = 0; for (let i = 0; i < n; i++) vmax = Math.max(vmax, kl.volume[i] || 0);
    for (let i = 0; i < n; i++) {
      const up = kl.close[i] >= kl.open[i];
      ctx.fillStyle = up ? '#e05252' : '#2ca06a';
      const h = vmax ? ((kl.volume[i] || 0) / vmax) * (vBot - vTop) : 0;
      ctx.fillRect(px(i) - cw / 2, vBot - h, cw, h);
    }
    ctx.fillStyle = '#4b5563'; ctx.fillText('成交量', 4, vTop + 10);
    ctx.fillStyle = '#4b5563'; ctx.textAlign = 'center';
    const step = Math.max(1, Math.floor(n / 6));
    for (let i = 0; i < n; i += step) ctx.fillText(kl.date[i].slice(0, 7), px(i), H - 6);
  }

  async function showSrDetail(symbol) {
    const mkt = srState.market;
    const rows = mergedRows(mkt) || [];
    const rec = rows.find(r => r.symbol === symbol) ||
      (srFull[mkt] || []).find(r => r.symbol === symbol);
    if (!rec) return;
    $('detailTitle').textContent = rec.symbol + ' ' + (rec.name || '') + '（' + (mkt === 'A' ? 'A 股' : '美股') + '）';
    const snap = srCache.orig
      ? (mkt === 'A' ? srCache.orig.manifest.snapshot_date_a : srCache.orig.manifest.snapshot_date_us) : null;
    $('detailMeta').innerHTML = '收盘价 ' + (rec.close === null || rec.close === undefined ? '数据未取到' : rec.close.toFixed(2)) +
      ' · 快照日 ' + (snap || '—') +
      (mkt === 'A' && entryMeta(rec) ? ' · ' + entryMeta(rec) + ' · 今日 ' + pctSpan(rec.today_pct) : '') +
      '<br>距支撑区 <b>' + fmtPct(rec.nearest_support_distance) + '</b> · 距压力区 <b>' + fmtPct(rec.nearest_resistance_distance) + '</b>' +
      (rec.volume_ratio !== null && rec.volume_ratio !== undefined
        ? ' · R <b>' + Number(rec.volume_ratio).toFixed(2) + '</b>' : '') +
      (rec.in_expansion_list ? '<span class="tag exp">放量</span>' :
        rec.in_contraction_list ? '<span class="tag con">缩量</span>' : '');
    const groups = [
      ['支撑区', rec.supports], ['翻转支撑区', rec.flipped_supports],
      ['压力区', rec.resistances], ['翻转压力区', rec.flipped_resistances]
    ];
    $('detailZones').innerHTML = groups
      .filter(g => g[1] && g[1].length)
      .map(g => '<div class="zgroup">' + g[0] + '</div>' + g[1].map(zoneText).join('')).join('')
      || '<div class="zone">无有效区</div>';
    $('detailModal').classList.remove('hidden');
    const canvas = $('detailChart');
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    let kl = null, lastErr = null;
    for (let attempt = 0; attempt < 2 && !kl; attempt++) {
      try {
        const url = bust(SR_SITES.orig.base + 'data/kline/' + mkt.toLowerCase() + '/' + symbol + '.json');
        const resp = await fetch(url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        kl = await resp.json();
      } catch (e) {
        lastErr = e;
        if (attempt === 0) await new Promise(r => setTimeout(r, 600));
      }
    }
    if (!kl) {
      $('detailMeta').innerHTML += '<br>K 线数据未取到：' + esc(lastErr ? lastErr.message : '未知错误');
      return;
    }
    try { drawChart(canvas, kl, rec); }
    catch (e) { $('detailMeta').innerHTML += '<br>画图失败：' + esc(e.message); }
  }
  $('btnCloseDetail').addEventListener('click', () => $('detailModal').classList.add('hidden'));
  $('detailModal').addEventListener('click', e => { if (e.target === $('detailModal')) $('detailModal').classList.add('hidden'); });

  /* ---- 支压控件 ---- */
  document.querySelectorAll('#srViewSeg button').forEach(b => b.addEventListener('click', () => {
    srState.view = b.getAttribute('data-srview');
    renderSr();
  }));
  document.querySelectorAll('#srMarketSeg button').forEach(b => b.addEventListener('click', () => {
    srState.market = b.getAttribute('data-market');
    savePrefs({ srMarket: srState.market });
    renderSr();
  }));
  document.querySelectorAll('#srDangerSeg button').forEach(b => b.addEventListener('click', () => {
    srState.danger = b.getAttribute('data-danger');
    renderSr();
  }));
  document.querySelectorAll('#histTypeSeg button').forEach(b => b.addEventListener('click', () => {
    histState.type = b.getAttribute('data-hist');
    histState.date = null;
    renderHistory();
  }));
  $('calPrev').addEventListener('click', () => {
    histState.month--; if (histState.month < 0) { histState.month = 11; histState.year--; }
    renderHistory();
  });
  $('calNext').addEventListener('click', () => {
    histState.month++; if (histState.month > 11) { histState.month = 0; histState.year++; }
    renderHistory();
  });
  $('srSearch').addEventListener('input', e => { srState.search = e.target.value; renderSr(); });
  $('srAllSearch').addEventListener('input', e => { srState.allSearch = e.target.value; renderSrAll(); });
  $('srZoneFilter').addEventListener('change', e => { srState.zoneFilter = e.target.value; renderSrAll(); });
  $('srRefresh').addEventListener('click', async () => {
    $('srRefresh').disabled = true;
    try { await ensureSrData(true); } finally { $('srRefresh').disabled = false; }
  });

  /* ---- 启动 ---- */
  buildNav();
  renderModuleGrid(null);
  renderSyncState();
  const startView = (location.hash || '').slice(1);
  showView(NAV.some(n => n.id === startView) ? startView : 'home');
  setStatus('加载中…');
  ensureSrData();
  store.loadState().then(r => {
    state = r.state;
    loaded = true;
    const p = prefs();
    if (p.srMarket === 'A' || p.srMarket === 'US') srState.market = p.srMarket;
    setStatus(store.getMode() === 'ls' ? '本机存储受限' : '');
    renderSyncState();
    renderHome();
    if (MODULES[curView]) mountModule(curView);
    maybeSyncIfStale();
  }).catch(() => {
    setStatus('加载失败');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeSyncIfStale();
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
