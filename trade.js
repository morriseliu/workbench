/* 个人工作台 · 交易模块（MT5 交易复盘搬入）
   数据形状：state.modules.trade = { updatedAt, schema, trades, account, settings }
   trades/account 沿用旧应用字段名，旧 Gist / JSON 备份可原样导入（importLegacy）。
   手续费口径与旧应用一致：存了 fee 用存的；有 commission 字段不重复扣；
   否则数量 × $6，每条已平仓记录扣一次。 */
(function () {
  'use strict';

  /* ================= 核心逻辑（源自旧应用 core.js，口径不变） ================= */
const OLD_KEY = 'trading_journal_v1';
const DATA_KEY = 'mt5_journal_v2';
/** 同域「全能资产管家」读取的余额 / 每日盈亏快照，与交易库分开存放 */
const SUMMARY_KEY = 'mt5_journal_account_summary';
const SCHEMA = 2;
const GIST_VERSION = 2;

const ASSET_TYPES = ['外汇', '贵金属', '指数', '股票', '基金', '加密货币', '期货', '期权', '其他'];
const DEFAULT_LEVERAGE = { '股票': 1, '基金': 1, '外汇': 100, '贵金属': 100, '指数': 100, '加密货币': 10, '期货': 10, '期权': 1, '其他': 1 };
const EMOTIONS = ['冷静', '自信', '贪婪', '恐惧', 'FOMO', '报复交易', '犹豫', '疲惫'];

// ---------- 小工具 ----------
const pad = n => String(n).padStart(2, '0');
const round = (v, d = 2) => { const p = Math.pow(10, d); return Math.round((Number(v) + Number.EPSILON) * p) / p; };
const isNum = v => v !== null && v !== '' && v !== undefined && isFinite(Number(v));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

// ---------- 订单截图 ----------
const MAX_SHOTS = 3;
const SHOT_MAX_BYTES = 300 * 1024; /* 新截图压缩上限 300KB；已有截图不动 */
/** 只保留本工具生成的图片（data:image/...），丢弃其它来源的字符串，避免脏数据进同步 */
/* data URL 实际字节数（base64 还原后）。 */
function dataUrlBytes(url) {
  const str = String(url || '');
  const i = str.indexOf(',');
  const b64 = i >= 0 ? str.slice(i + 1) : str;
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.max(0, Math.floor(b64.length * 3 / 4) - pad);
}
/* 画布重编码压到 maxBytes 内：先逐档降 JPEG 质量，还超就等比缩尺寸再试，
   直到达标。只用于新添加的截图。 */
function encodeCanvasUnderLimit(canvas, maxBytes, createCanvas, startQuality) {
  const make = createCanvas || (() => document.createElement('canvas'));
  let qualities = [startQuality || 0.72, 0.62, 0.52, 0.44, 0.36, 0.3]
    .filter((q, i, arr) => q <= (startQuality || 0.72) && arr.indexOf(q) === i);
  let cur = canvas, best = null;
  for (;;) {
    for (const q of qualities) {
      const url = cur.toDataURL('image/jpeg', q);
      if (!best || dataUrlBytes(url) < dataUrlBytes(best)) best = url;
      if (dataUrlBytes(url) <= maxBytes) return url;
    }
    if (Math.max(cur.width, cur.height) <= 96) return best;
    const next = make();
    next.width = Math.max(1, Math.round(cur.width * 0.8));
    next.height = Math.max(1, Math.round(cur.height * 0.8));
    const c2 = next.getContext('2d');
    c2.fillStyle = '#fff';
    c2.fillRect(0, 0, next.width, next.height);
    c2.drawImage(cur, 0, 0, next.width, next.height);
    cur = next;
    qualities = [0.6, 0.5, 0.42, 0.35, 0.3];
  }
}
function sanitizeShots(shots) {
  if (!Array.isArray(shots)) return [];
  return shots.filter(s => typeof s === 'string' && s.startsWith('data:image/')).slice(0, MAX_SHOTS);
}

/** 统一解析日期（Safari 不认 "YYYY-MM-DD HH:mm"，所以自己解析）；返回本地时间 Date 或 null */
function parseDate(s) {
  if (s instanceof Date) return isNaN(s) ? null : s;
  if (s === null || s === undefined || s === '') return null;
  if (typeof s === 'number') { const d = new Date(s); return isNaN(d) ? null : d; }
  const str = String(s).trim();
  let m = str.match(/^(\d{4})[.\-\/年](\d{1,2})[.\-\/月](\d{1,2})日?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    return isNaN(d) ? null : d;
  }
  m = str.match(/^(\d{1,2})[.\-\/](\d{1,2})[.\-\/](\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/); // DD.MM.YYYY
  if (m) {
    const d = new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
    return isNaN(d) ? null : d;
  }
  const d = new Date(str);
  return isNaN(d) ? null : d;
}
/** Date -> "YYYY-MM-DD HH:mm[:ss]" */
function fmtDate(d, withSec = true) {
  if (!d) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}` + (withSec ? `:${pad(d.getSeconds())}` : '');
}
function normDateStr(s) {
  const d = parseDate(s);
  if (!d) return '';
  const hasSec = /\d{1,2}:\d{2}:\d{2}/.test(String(s));
  return fmtDate(d, hasSec);
}
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function normSide(v) {
  const s = String(v || '').trim().toLowerCase();
  if (/^(多|做多|买|买入|buy|long|b)/.test(s)) return '多';
  if (/^(空|做空|卖|卖出|sell|short|s)/.test(s)) return '空';
  return '';
}
function normSymbolKey(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function guessAssetType(symbol) {
  const s = normSymbolKey(symbol);
  if (!s) return '其他';
  if (/^(XAU|XAG|XPT|XPD|GOLD|SILVER)/.test(s)) return '贵金属';
  if (/^(BTC|ETH|LTC|XRP|SOL|DOGE|BNB|ADA)/.test(s)) return '加密货币';
  if (/^(US30|US100|US500|NAS|NDX|SPX|SP500|DJ|DOW|GER|DE30|DE40|UK100|HK50|HSI|JP225|NIKKEI|CHINA50|CN50|AUS200|FRA40|EU50|USTEC)/.test(s)) return '指数';
  if (/^(USOIL|UKOIL|WTI|BRENT|XTI|XBR|NGAS|CL)/.test(s)) return '期货';
  const ccy = 'USD|EUR|JPY|GBP|AUD|NZD|CAD|CHF|CNH|HKD|SGD|SEK|NOK|MXN|ZAR|TRY|PLN';
  if (new RegExp(`^(${ccy})(${ccy})`).test(s)) return '外汇';
  if (/^\d{6}$/.test(s)) return '股票';
  return '其他';
}

const ASSET_MAP = {
  stock: '股票', stocks: '股票', equity: '股票', fund: '基金', funds: '基金', etf: '基金',
  forex: '外汇', fx: '外汇', currency: '外汇', crypto: '加密货币', cryptocurrency: '加密货币', btc: '加密货币',
  futures: '期货', future: '期货', option: '期权', options: '期权', metal: '贵金属', metals: '贵金属', gold: '贵金属',
  index: '指数', indices: '指数', cfd: '指数'
};

// ---------- 交易标准化 ----------
function pick(raw, ...keys) { for (const k of keys) if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') return raw[k]; return undefined; }

function normalizeTrade(raw, opts = {}) {
  raw = raw || {};
  const symbol = String(pick(raw, 'symbol', 'Symbol', '品种', '代码') || '').trim().toUpperCase();
  let assetType = pick(raw, 'assetType', 'asset_type', '资产类型');
  if (assetType && ASSET_MAP[String(assetType).toLowerCase()]) assetType = ASSET_MAP[String(assetType).toLowerCase()];
  if (!assetType || !ASSET_TYPES.includes(assetType)) assetType = assetType && String(assetType).trim() ? String(assetType).trim() : guessAssetType(symbol);
  let leverage = Number(pick(raw, 'leverage', '杠杆'));
  if (!isFinite(leverage) || leverage <= 0) leverage = DEFAULT_LEVERAGE[assetType] || 1;
  const profitRaw = pick(raw, 'profit', 'Profit', '实际盈亏');
  const tags = Array.isArray(raw.tags) ? raw.tags : String(raw.tags || '').split(/[,，;；\s]+/);
  const now = Date.now();
  const closeTime = normDateStr(pick(raw, 'closeTime', 'close_time'));
  const openTime = normDateStr(pick(raw, 'openTime', 'open_time'));
  const date = normDateStr(pick(raw, 'date', '日期')) || closeTime || openTime;
  const t = {
    id: raw.id ? String(raw.id) : uid(),
    date,
    symbol,
    assetType,
    side: normSide(pick(raw, 'side', 'type', '方向')) || '多',
    qty: Number(pick(raw, 'qty', 'lots', 'volume', '数量')) || 0,
    entryPrice: Number(pick(raw, 'entryPrice', 'entry_price', 'openPrice', '开仓价')) || 0,
    exitPrice: Number(pick(raw, 'exitPrice', 'exit_price', 'closePrice', '平仓价')) || 0,
    leverage,
    fee: Number(pick(raw, 'fee', '手续费')) || 0,
    profit: isNum(profitRaw) ? round(Number(profitRaw), 2) : null,
    ticket: String(pick(raw, 'ticket', 'position', '订单号') || '').trim(),
    openTime,
    closeTime,
    strategy: String(raw.strategy || '').trim(),
    emotion: String(raw.emotion || '').trim(),
    tags: [...new Set(tags.map(x => String(x).trim()).filter(Boolean))],
    notes: String(raw.notes || ''),
    source: raw.source || opts.source || 'manual',
    createdAt: Number(raw.createdAt) || opts.createdAt || now,
    updatedAt: Number(raw.updatedAt) || opts.updatedAt || now
  };
  if (raw.commission !== undefined) t.commission = Number(raw.commission) || 0;
  if (raw.swap !== undefined) t.swap = Number(raw.swap) || 0;
  const shots = sanitizeShots(raw.shots);
  if (shots.length) t.shots = shots;
  t.pnl = calcPnL(t);
  return t;
}

/** 默认手续费：每手 6 美元（0.01 手扣 0.06 美元），按每条平仓记录扣一次 */
const COMMISSION_PER_LOT = 6;
/**
 * 实际扣的手续费：
 * 1) 填了 fee 就用填的；
 * 2) MT5 报表导入的佣金已计入 profit（commission 字段存在），不再重复扣；
 * 3) 其余情况（截图 OCR / 手工录入且 fee 为 0）按手数 × 每手 6 美元自动扣。
 */
function effectiveFee(t) {
  const fee = Number(t && t.fee) || 0;
  if (fee) return fee;
  if (t && t.commission !== undefined && t.commission !== null) return 0;
  return round((Number(t && t.qty) || 0) * COMMISSION_PER_LOT, 2);
}

/** 盈亏：若填写了「实际盈亏」（MT5 显示的利润）则直接使用；否则按旧版公式 (价差 × 数量 × 杠杆 − 手续费)；手续费见 effectiveFee */
function calcPnL(t) {
  const fee = effectiveFee(t);
  if (isNum(t.profit)) return round(Number(t.profit) - fee, 2);
  const qty = Number(t.qty) || 0, entry = Number(t.entryPrice) || 0, exit = Number(t.exitPrice) || 0;
  const lev = Number(t.leverage) || 1;
  const dir = normSide(t.side) === '空' ? -1 : 1;
  return round((exit - entry) * dir * qty * lev - fee, 2);
}

function validateTrade(t) {
  const e = [];
  if (!t.date || !parseDate(t.date)) e.push('日期缺失或格式无效');
  if (!t.symbol) e.push('缺少品种代码');
  if (!['多', '空'].includes(t.side)) e.push('方向必须是 多/空');
  if (!(Number(t.qty) > 0)) e.push('数量必须为正数');
  if (!(Number(t.entryPrice) >= 0)) e.push('开仓价无效');
  if (!(Number(t.exitPrice) >= 0)) e.push('平仓价无效');
  if (!(Number(t.leverage) > 0)) e.push('杠杆必须为正数');
  if (!isFinite(Number(t.fee))) e.push('手续费无效');
  if (t.profit !== null && t.profit !== undefined && !isFinite(Number(t.profit))) e.push('实际盈亏无效');
  return e;
}

// ---------- 存储 / 迁移 ----------
/** 从旧 id（Date.now().toString(36)+随机）里解出创建时间 */
function tsFromOldId(id) {
  const n = parseInt(String(id).slice(0, 8), 36);
  return n > 1.4e12 && n < 4.1e12 ? n : 0;
}
function migrateOld(oldArr) {
  if (!Array.isArray(oldArr)) return [];
  return oldArr.filter(x => x && typeof x === 'object').map(o => {
    const ts = tsFromOldId(o.id) || 1;
    return normalizeTrade(o, { createdAt: ts, updatedAt: ts, source: 'manual' });
  });
}
/** 读取数据；若只有旧版数据则自动迁移（旧键保留作备份，不删除） */
function loadStore(storage) {
  let migrated = false;
  let state = null;
  try { state = JSON.parse(storage.getItem(DATA_KEY) || 'null'); } catch (e) { state = null; }
  if (!state || !Array.isArray(state.trades)) {
    let old = [];
    try { old = JSON.parse(storage.getItem(OLD_KEY) || '[]'); } catch (e) { old = []; }
    state = { schema: SCHEMA, trades: migrateOld(old), account: defaultAccount(), migratedFrom: old.length ? OLD_KEY : undefined, migratedAt: old.length ? Date.now() : undefined };
    migrated = old.length > 0;
    storage.setItem(DATA_KEY, JSON.stringify(state));
  } else {
    state.trades = state.trades.map(t => t.deleted ? t : Object.assign(t, { pnl: calcPnL(t) }));
    const hadAccount = state.account != null;
    state.account = normalizeAccount(state.account);
    if (!hadAccount) storage.setItem(DATA_KEY, JSON.stringify(state));
  }
  return { state, migrated };
}
function saveStore(storage, state) { storage.setItem(DATA_KEY, JSON.stringify(state)); }
const live = trades => trades.filter(t => !t.deleted);

// ---------- 资金账户 ----------
/** 从未设置过的账户：updatedAt 为 0，同步时任何真实账户都能覆盖它，避免空账户冲掉已有出入金 */
function defaultAccount() {
  return { currency: 'USD', initialBalance: 0, cashflows: [], updatedAt: 0 };
}
function normalizeCashflow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const amount = Number(raw.amount);
  if (!isFinite(amount)) return null;
  let date = '';
  const rawDate = raw.date == null ? '' : String(raw.date).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(rawDate)) date = rawDate.slice(0, 10);
  else {
    const d = parseDate(rawDate);
    if (!d) return null;
    date = dayKey(d);
  }
  const note = String(raw.note == null ? '' : raw.note).slice(0, 500);
  const rounded = round(amount, 2);
  return {
    id: raw.id != null && String(raw.id) !== '' ? String(raw.id) : uid(),
    date,
    amount: rounded === 0 ? 0 : rounded,
    note
  };
}
function normalizeAccount(raw) {
  if (raw == null) return defaultAccount();
  const currency = String((raw && raw.currency) || 'USD').trim().toUpperCase();
  const initial = Number(raw && raw.initialBalance);
  const updatedAt = Number(raw && raw.updatedAt);
  const cashflows = Array.isArray(raw && raw.cashflows) ? raw.cashflows.map(normalizeCashflow).filter(Boolean) : [];
  return {
    currency: /^[A-Z]{3,8}$/.test(currency) ? currency : 'USD',
    initialBalance: isFinite(initial) ? round(initial, 2) : 0,
    cashflows,
    updatedAt: isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0
  };
}
/** 金额按「分」相加，避免 0.1+0.2 的浮点误差 */
function toCents(n) { return Math.round((Number(n) + Number.EPSILON) * 100); }
/**
 * 平仓日（北京时间）。
 * 账本里的时间是没有时区的钟面时间，按北京时间理解，日历日就是字符串里的日期，
 * 不随手机时区平移（否则同一笔交易在不同时区会被记到不同的一天）。
 * 只有纯时间戳才换算到 Asia/Shanghai。
 */
function formatBeijingDate(d) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23'
  }).formatToParts(d);
  const get = type => parts.find(p => p.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function beijingToday(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  return isNaN(d) ? '' : formatBeijingDate(d);
}
function closeDayKey(t) {
  const src = t && (t.closeTime || t.date);
  if (src === null || src === undefined || src === '') return '';
  if (typeof src === 'number') {
    const d = new Date(src);
    return isNaN(d) ? '' : formatBeijingDate(d);
  }
  const norm = normDateStr(src);
  return norm ? norm.slice(0, 10) : '';
}
/**
 * 余额 = 初始资金 + 净入金 + 已实现净盈亏。
 * 净盈亏用 calcPnL（含手续费；未填手续费的按每手 6 美元默认扣除，MT5 导入时库存费已计入 profit）。
 * daily 按平仓日（北京时间）汇总，升序。
 */
function computeAccountSummary(trades, account, now = Date.now()) {
  const acc = normalizeAccount(account);
  let realizedC = 0;
  const days = new Map();
  for (const t of live(trades || [])) {
    const p = calcPnL(t);
    const c = toCents(p);
    realizedC += c;
    const day = closeDayKey(t);
    if (day) days.set(day, (days.get(day) || 0) + c);
  }
  const netC = acc.cashflows.reduce((s, cf) => s + toCents(cf.amount), 0);
  const initialC = toCents(acc.initialBalance);
  const daily = [...days.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    .map(([date, c]) => ({ date, pnl: c / 100 }));
  return {
    currency: acc.currency,
    initialBalance: acc.initialBalance,
    netDeposits: netC / 100,
    realizedPnl: realizedC / 100,
    balance: (initialC + netC + realizedC) / 100,
    daily,
    cashflows: acc.cashflows.map(cf => ({ id: cf.id, date: cf.date, amount: cf.amount, note: cf.note })),
    updatedAt: now
  };
}
function summaryBody(s) {
  return JSON.stringify({
    currency: s.currency, initialBalance: s.initialBalance, netDeposits: s.netDeposits,
    realizedPnl: s.realizedPnl, balance: s.balance, daily: s.daily, cashflows: s.cashflows
  });
}
/** 内容没变时保留原来的 updatedAt，避免每次打开页面都让资产管家以为数据更新了 */
function writeAccountSummary(storage, state, now = Date.now()) {
  const summary = computeAccountSummary(state && state.trades, state && state.account, now);
  let prev = null;
  try { prev = JSON.parse(storage.getItem(SUMMARY_KEY) || 'null'); } catch (e) { prev = null; }
  if (prev && typeof prev === 'object' && summaryBody(prev) === summaryBody(summary)) return prev;
  storage.setItem(SUMMARY_KEY, JSON.stringify(summary));
  return summary;
}
/** account 整份按 updatedAt 新者胜；一方缺失则保留另一方，避免旧 Gist（没有 account）把本地账户清掉 */
function mergeAccount(local, remote) {
  const l = local == null ? null : normalizeAccount(local);
  const r = remote == null ? null : normalizeAccount(remote);
  if (!l && !r) return defaultAccount();
  if (!r) return l;
  if (!l) return r;
  return (Number(r.updatedAt) || 0) > (Number(l.updatedAt) || 0) ? r : l;
}
function sameAccount(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  const na = normalizeAccount(a), nb = normalizeAccount(b);
  return na.updatedAt === nb.updatedAt && na.currency === nb.currency && na.initialBalance === nb.initialBalance
    && JSON.stringify(na.cashflows) === JSON.stringify(nb.cashflows);
}

// ---------- 统计 ----------
const tradeTime = t => parseDate(t.closeTime || t.date);
function sortByTime(list, desc = false) {
  const k = list.map(t => [t, (tradeTime(t) || new Date(0)).getTime()]);
  k.sort((a, b) => desc ? b[1] - a[1] : a[1] - b[1]);
  return k.map(x => x[0]);
}
function computeStats(list) {
  const sorted = sortByTime(list);
  const s = {
    total: sorted.length, wins: 0, losses: 0, flat: 0, totalPnL: 0, grossProfit: 0, grossLoss: 0,
    maxDD: 0, maxDDPct: 0, best: null, worst: null, maxWinStreak: 0, maxLossStreak: 0, totalLots: 0,
    equity: [], bySymbol: {}, byWeekday: Array(7).fill(0), byWeekdayN: Array(7).fill(0), byHour: Array(24).fill(0), byHourN: Array(24).fill(0),
    byDay: {}, byMonth: {}, byAsset: {}, byStrategy: {}, byEmotion: {}, longPnL: 0, shortPnL: 0, longN: 0, shortN: 0
  };
  let eq = 0, peak = 0, ws = 0, ls = 0;
  const bump = (obj, k, p) => { if (!k) return; const o = obj[k] || (obj[k] = { n: 0, pnl: 0, wins: 0, lots: 0 }); o.n++; o.pnl += p; if (p > 0) o.wins++; };
  for (const t of sorted) {
    const p = Number(t.pnl) || 0;
    s.totalPnL += p; s.totalLots += Number(t.qty) || 0;
    if (p > 0) { s.wins++; s.grossProfit += p; ws++; ls = 0; } else if (p < 0) { s.losses++; s.grossLoss += p; ls++; ws = 0; } else { s.flat++; ws = 0; ls = 0; }
    s.maxWinStreak = Math.max(s.maxWinStreak, ws); s.maxLossStreak = Math.max(s.maxLossStreak, ls);
    if (!s.best || p > s.best.pnl) s.best = t;
    if (!s.worst || p < s.worst.pnl) s.worst = t;
    eq += p; if (eq > peak) peak = eq;
    const dd = peak - eq; if (dd > s.maxDD) { s.maxDD = dd; s.maxDDPct = peak > 0 ? dd / peak * 100 : 0; }
    const d = tradeTime(t);
    s.equity.push({ x: d ? fmtDate(d, false) : '', y: round(eq) });
    bump(s.bySymbol, t.symbol, p); if (s.bySymbol[t.symbol]) s.bySymbol[t.symbol].lots += Number(t.qty) || 0;
    bump(s.byAsset, t.assetType, p);
    bump(s.byStrategy, t.strategy || '未设置', p);
    bump(s.byEmotion, t.emotion || '未设置', p);
    if (t.side === '空') { s.shortPnL += p; s.shortN++; } else { s.longPnL += p; s.longN++; }
    if (d) {
      const wd = (d.getDay() + 6) % 7; // 周一=0
      s.byWeekday[wd] += p; s.byWeekdayN[wd]++;
      s.byHour[d.getHours()] += p; s.byHourN[d.getHours()]++;
      const dk = dayKey(d); const o = s.byDay[dk] || (s.byDay[dk] = { pnl: 0, n: 0 }); o.pnl += p; o.n++;
      const mk = dk.slice(0, 7); s.byMonth[mk] = (s.byMonth[mk] || 0) + p;
    }
  }
  s.winRate = s.total ? s.wins / s.total * 100 : 0;
  s.avgWin = s.wins ? s.grossProfit / s.wins : 0;
  s.avgLoss = s.losses ? s.grossLoss / s.losses : 0;
  s.profitFactor = s.grossLoss ? s.grossProfit / Math.abs(s.grossLoss) : (s.grossProfit > 0 ? Infinity : 0);
  s.payoff = s.avgLoss ? s.avgWin / Math.abs(s.avgLoss) : 0;
  s.expectancy = s.total ? s.totalPnL / s.total : 0;
  s.tradingDays = Object.keys(s.byDay).length;
  return s;
}

function filterTrades(list, f = {}) {
  const kw = (f.keyword || '').trim().toLowerCase();
  const from = f.from ? parseDate(f.from) : null;
  const to = f.to ? parseDate(f.to) : null;
  if (to) to.setHours(23, 59, 59, 999);
  return list.filter(t => {
    if (f.asset && t.assetType !== f.asset) return false;
    if (f.side && t.side !== f.side) return false;
    if (f.symbol && t.symbol !== f.symbol) return false;
    if (f.strategy && t.strategy !== f.strategy) return false;
    if (f.result === 'win' && !(t.pnl > 0)) return false;
    if (f.result === 'loss' && !(t.pnl < 0)) return false;
    if (from || to) {
      const d = tradeTime(t); if (!d) return false;
      if (from && d < from) return false;
      if (to && d > to) return false;
    }
    if (kw) {
      const hay = [t.symbol, t.strategy, t.emotion, t.notes, t.ticket, (t.tags || []).join(' ')].join(' ').toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });
}

function periodRange(key, now = new Date()) {
  const d0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (key) {
    case 'today': return { from: d0, to: now };
    case 'week': { const d = new Date(d0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return { from: d, to: now }; }
    case 'month': return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: now };
    case '30d': { const d = new Date(d0); d.setDate(d.getDate() - 29); return { from: d, to: now }; }
    case 'year': return { from: new Date(now.getFullYear(), 0, 1), to: now };
    default: return null;
  }
}

// ---------- CSV ----------
function parseCSV(text) {
  text = String(text || '').replace(/^\ufeff/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const delim = [',', ';', '\t'].map(d => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}
function toCSV(rows) {
  return rows.map(r => r.map(v => {
    v = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  }).join(',')).join('\r\n');
}
const EXPORT_COLS = ['date', 'symbol', 'assetType', 'side', 'qty', 'entryPrice', 'exitPrice', 'leverage', 'fee', 'profit', 'pnl', 'ticket', 'openTime', 'closeTime', 'strategy', 'emotion', 'tags', 'notes'];
function exportCSV(trades) {
  return '\ufeff' + toCSV([EXPORT_COLS, ...trades.map(t => EXPORT_COLS.map(c => c === 'tags' ? (t.tags || []).join(' ') : t[c]))]);
}

// MT5 表头别名（英文 / 中文）
const MT5_HEAD = {
  time: /^(time|open\s*time|时间|开仓时间)$/i,
  ticket: /^(position|ticket|order|deal|持仓|订单|编号|单号|成交)$/i,
  symbol: /^(symbol|交易品种|品种)$/i,
  type: /^(type|类型|方向)$/i,
  volume: /^(volume|lots|交易量|手数|数量)$/i,
  price: /^(price|open\s*price|价格|开仓价)$/i,
  commission: /^(commission|手续费|佣金)$/i,
  swap: /^(swap|库存费|隔夜利息|过夜费)$/i,
  profit: /^(profit|利润|盈亏|获利)$/i
};
function mapMT5Header(cells) {
  const idx = {}; let timeN = 0, priceN = 0;
  cells.forEach((c, i) => {
    const h = String(c).trim().replace(/\s+/g, ' ');
    if (MT5_HEAD.time.test(h)) { idx[timeN++ ? 'closeTime' : 'openTime'] = i; }
    else if (MT5_HEAD.price.test(h)) { idx[priceN++ ? 'closePrice' : 'openPrice'] = i; }
    else if (/^close\s*time|平仓时间$/i.test(h)) idx.closeTime = i;
    else if (/^close\s*price|平仓价$/i.test(h)) idx.closePrice = i;
    else for (const k of ['ticket', 'symbol', 'type', 'volume', 'commission', 'swap', 'profit']) if (idx[k] === undefined && MT5_HEAD[k].test(h)) { idx[k] = i; break; }
  });
  return (idx.symbol !== undefined && idx.type !== undefined && idx.volume !== undefined && idx.openPrice !== undefined) ? idx : null;
}
const num = v => { const s = String(v ?? '').replace(/[\s\u00a0]/g, '').replace(/,(?=\d{3}\b)/g, ''); return s === '' ? NaN : Number(s.replace(',', '.')); };
function mt5RowToTrade(cells, idx, source) {
  const side = normSide(cells[idx.type]);
  if (!side) return null; // balance / credit 等非交易行
  const profit = num(cells[idx.profit]), commission = num(cells[idx.commission]) || 0, swap = num(cells[idx.swap]) || 0;
  const closeTime = idx.closeTime !== undefined ? cells[idx.closeTime] : '';
  const openTime = idx.openTime !== undefined ? cells[idx.openTime] : '';
  return normalizeTrade({
    symbol: cells[idx.symbol], side, qty: num(cells[idx.volume]), entryPrice: num(cells[idx.openPrice]),
    exitPrice: idx.closePrice !== undefined ? num(cells[idx.closePrice]) : num(cells[idx.openPrice]),
    ticket: idx.ticket !== undefined ? cells[idx.ticket] : '', openTime, closeTime, date: closeTime || openTime,
    profit: isFinite(profit) ? round(profit + commission + swap, 2) : null, commission, swap, source
  }, { source });
}

/** 解析 CSV 文本：自动识别本工具模板 / MT5 历史（Positions 表头）格式 */
function importCSVText(text) {
  const rows = parseCSV(text);
  const out = { trades: [], errors: [], format: '' };
  if (!rows.length) { out.errors.push('文件为空'); return out; }
  // MT5 格式：找到表头行
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const idx = mapMT5Header(rows[r]);
    if (idx) {
      out.format = 'MT5 历史';
      for (let i = r + 1; i < rows.length; i++) {
        if (mapMT5Header(rows[i])) break;
        const t = mt5RowToTrade(rows[i], idx, 'mt5');
        if (!t) continue;
        const e = validateTrade(t);
        e.length ? out.errors.push(`第 ${i + 1} 行：${e.join('，')}`) : out.trades.push(t);
      }
      return out;
    }
  }
  out.format = '通用模板';
  const head = rows[0].map(h => String(h).trim());
  rows.slice(1).forEach((r, i) => {
    const raw = {}; head.forEach((h, j) => { raw[h] = r[j]; });
    delete raw.id; delete raw.pnl;
    const t = normalizeTrade(raw, { source: 'csv' });
    const e = validateTrade(t);
    e.length ? out.errors.push(`第 ${i + 2} 行：${e.join('，')}`) : out.trades.push(t);
  });
  return out;
}

/** 解析 MT5 桌面端「报告 → HTML」导出的历史报告（传入已解码的 HTML 字符串与 DOMParser） */
function importMT5ReportHTML(html, DOMParserImpl) {
  const doc = new DOMParserImpl().parseFromString(html, 'text/html');
  const out = { trades: [], errors: [], format: 'MT5 HTML 报告' };
  const trs = [...doc.querySelectorAll('tr')];
  let idx = null, inPositions = false;
  for (const tr of trs) {
    const cells = [...tr.children].flatMap(td => { const n = Number(td.getAttribute('colspan')) || 1; const v = td.textContent.trim(); return [v, ...Array(n - 1).fill('')]; });
    const visible = cells.filter(c => c !== '');
    if (visible.length === 1 && /^(positions|持仓|仓位)$/i.test(visible[0])) { inPositions = true; idx = null; continue; }
    if (visible.length === 1 && /^(orders|deals|订单|成交|交易|working orders|results|结果)$/i.test(visible[0])) { if (out.trades.length) break; inPositions = false; idx = null; continue; }
    const h = mapMT5Header(cells);
    if (h && h.closeTime !== undefined) { idx = h; continue; }
    if (idx && (inPositions || out.trades.length || true)) {
      const t = mt5RowToTrade(cells, idx, 'mt5');
      if (t && !validateTrade(t).length) out.trades.push(t);
    }
  }
  if (!out.trades.length) out.errors.push('未找到「持仓 / Positions」表，请确认是 MT5 历史报告');
  return out;
}

/** 识别文本编码（MT5 报告常为 UTF-16LE） */
function decodeBytes(buf) {
  const b = new Uint8Array(buf);
  let enc = 'utf-8';
  if (b[0] === 0xff && b[1] === 0xfe) enc = 'utf-16le';
  else if (b[0] === 0xfe && b[1] === 0xff) enc = 'utf-16be';
  else if (b.length > 3 && b[1] === 0 && b[3] === 0) enc = 'utf-16le';
  let text = new TextDecoder(enc).decode(b);
  if (enc === 'utf-8' && text.includes('\ufffd')) { try { text = new TextDecoder('gb18030').decode(b); } catch (e) { /* ignore */ } }
  return text;
}

// ---------- 截图 OCR 解析 ----------
/** Tesseract 单词 -> 按 y 坐标聚成行 */
function groupWordsToLines(words) {
  const ws = words.filter(w => w && String(w.text).trim()).map(w => {
    const b = w.bbox; return { text: String(w.text).trim(), x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, cy: (b.y0 + b.y1) / 2, h: b.y1 - b.y0, conf: w.confidence };
  });
  if (!ws.length) return [];
  const hs = ws.map(w => w.h).sort((a, b) => a - b); const mh = hs[Math.floor(hs.length / 2)] || 10;
  ws.sort((a, b) => a.cy - b.cy);
  const lines = [];
  for (const w of ws) {
    const L = lines[lines.length - 1];
    if (L && Math.abs(w.cy - L.cy) < mh * 0.55) { L.words.push(w); L.cy = (L.cy * (L.words.length - 1) + w.cy) / L.words.length; }
    else lines.push({ cy: w.cy, words: [w] });
  }
  return lines.map(L => { L.words.sort((a, b) => a.x0 - b.x0); return { text: L.words.map(w => w.text).join(' '), y: L.cy, words: L.words }; });
}

// 不用后行断言（旧版 iOS Safari 不支持）：方向词前可以是空白/逗号，或直接紧跟品种字符（OCR 漏掉空格）
const SIDE_RE = /(^|[\s,，:]|[A-Za-z0-9+.#])(buy|sell|买入|卖出|做多|做空|买|卖)(?:\s*(limit|stop|stop\s*limit))?(?=[\s\d.,]|$)/i;
const DT_RE = /(20\d{2})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})\s*(\d{1,2})\s*[:.]\s*(\d{2})(?:\s*[:.]\s*(\d{2}))?/;
const DATE_ONLY_RE = /(20\d{2})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})/;

function cleanOCRText(s) {
  return String(s)
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[，]/g, ',').replace(/[：]/g, ':').replace(/[。]/g, '.')
    .replace(/[−–—―‒﹣－]/g, '-')
    .replace(/(\d)\s*[,](\d{2,})(?!\d*[.,]\d)/g, '$1.$2') // 0,03 -> 0.03（单个逗号小数）
    .replace(/([\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '$1') // 中文识别常在汉字间插空格
    .replace(/\s+/g, ' ').trim();
}
function parseLots(tok) {
  if (!tok) return NaN;
  let s = tok.replace(',', '.').replace(/[^\d.]/g, '');
  if (!s) return NaN;
  if (!s.includes('.') && /^0\d+$/.test(s)) s = '0.' + s.slice(1); // "003" -> 0.03
  const v = Number(s);
  return v > 0 && v < 10000 ? v : NaN;
}
function parseProfitStr(s) {
  // 允许空格千分位："1 234.56"、"-1 234.56"
  const m = String(s).match(/(-\s?)?(?:\d{1,3}(?:[ \u00a0]\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d)/g);
  if (!m) return NaN;
  const last = m[m.length - 1].replace(/[ \u00a0]/g, '').replace(',', '.');
  return Number(last);
}
const PRICE_RE = /\d+(?:[.,]\d+)?/g;

/**
 * 解析 MT5 历史「持仓」列表的 OCR 文本行。
 * 典型（iOS）：行1 "XAUUSD+ sell 0.03        7.62"；行2 "4165.58 → 4163.04   2026.10.15 16:19:33"
 * 也兼容 Android：行1 "XAUUSD, sell 0.03   2026.10.15 16:19:33"；行2 "4165.58 → 4163.04   7.62"
 */
function parseMT5Lines(lines) {
  const L = lines.map(l => typeof l === 'string' ? { text: l } : l).map(l => Object.assign({}, l, { text: cleanOCRText(l.text) })).filter(l => l.text);
  const records = [];
  let cur = null;
  for (const l of L) {
    const m = l.text.match(SIDE_RE);
    const sideIdx = m ? m.index + m[1].length : -1; // m[1]=前缀字符，m[2]=方向词
    const before = m ? l.text.slice(0, sideIdx).trim() : '';
    const symM = before.match(/([A-Za-z][A-Za-z0-9._#+\-]{1,20})[,\s]*$/);
    if (m && symM) {
      cur = { header: l, side: m[2], sym: symM[1], after: l.text.slice(m.index + m[0].length), details: [] };
      records.push(cur);
    } else if (cur && !cur.closed && cur.details.length < 2) {
      cur.details.push(l);
      // 明细已包含时间与两个价格 -> 本条记录完整，后续零散行不再并入
      const dt = cur.details.map(d => d.text).join(' ');
      if (DT_RE.test(dt) && (dt.replace(DT_RE, ' ').match(PRICE_RE) || []).length >= 2) cur.closed = true;
    }
  }
  const rows = [];
  for (const r of records) {
    const flags = [];
    let headerRest = r.after.trim();
    const detailText = r.details.map(d => d.text).join(' | ');
    // 时间：优先在明细行，其次表头行
    let dtm = detailText.match(DT_RE) || headerRest.match(DT_RE);
    let closeTime = '';
    if (dtm) {
      closeTime = `${dtm[1]}-${pad(dtm[2])}-${pad(dtm[3])} ${pad(dtm[4])}:${dtm[5]}` + (dtm[6] ? `:${dtm[6]}` : '');
    } else {
      const dm = detailText.match(DATE_ONLY_RE) || headerRest.match(DATE_ONLY_RE);
      if (dm) closeTime = `${dm[1]}-${pad(dm[2])}-${pad(dm[3])} 00:00`;
    }
    const stripDT = s => s.replace(DT_RE, ' ').replace(DATE_ONLY_RE, ' ');
    headerRest = stripDT(headerRest);
    const lotsM = headerRest.match(/^[^\d\-]{0,14}?([0-9]+(?:[.,][0-9]+)?)/); // 跳过 "入"、"limit" 等残留字符
    const lots = parseLots(lotsM && lotsM[1]);
    const afterLots = lotsM ? headerRest.slice(lotsM[0].length) : headerRest;
    let profit = parseProfitStr(afterLots.replace(/(\d)\s*[:;]\s*(\d{2})(?!\d)/g, '$1.$2'));
    // 价格：明细行中（去掉时间后）的数字
    const detNoDT = stripDT(r.details.map(d => d.text).join(' '));
    const nums = (detNoDT.match(PRICE_RE) || []).map(x => Number(x.replace(',', '.'))).filter(v => isFinite(v));
    let openPrice = NaN, closePrice = NaN;
    if (isFinite(profit)) {
      if (nums.length >= 2) { openPrice = nums[0]; closePrice = nums[nums.length - 1]; }
      else if (nums.length === 1) openPrice = nums[0];
    } else {
      // 利润可能在明细行最后（Android 布局）
      if (nums.length >= 3) { openPrice = nums[0]; closePrice = nums[1]; profit = signedLast(detNoDT); }
      else if (nums.length === 2) { openPrice = nums[0]; closePrice = nums[1]; }
    }
    if (!closeTime) flags.push('未识别到平仓时间');
    if (!isFinite(lots)) flags.push('手数未识别');
    if (!isFinite(openPrice) || !isFinite(closePrice)) flags.push('价格未完整识别');
    rows.push({
      symbol: r.sym.toUpperCase(), side: normSide(r.side), sideRaw: r.side.toLowerCase(), qty: lots,
      entryPrice: openPrice, exitPrice: closePrice, closeTime, profit: isFinite(profit) ? round(profit, 2) : NaN,
      raw: [r.header.text, ...r.details.map(d => d.text)].join(' / '), flags,
      profitBox: r.header.words ? (r.header.words[r.header.words.length - 1] || null) : null
    });
  }
  return rows;
  function signedLast(s) { const m = s.match(/-?\s?\d+(?:[.,]\d+)?/g); return m ? Number(m[m.length - 1].replace(/\s/g, '').replace(',', '.')) : NaN; }
}

/**
 * 用价格校验 / 修正 OCR 利润：同一品种的 合约乘数 k = 利润 / (方向×价差×手数) 应一致。
 * 若某行利润与其它行推算值明显不符（如 7.62 被识别成 71.62），则改用推算值并标记。
 */
function reconcileRows(rows, existing = []) {
  const ks = {};
  const addK = (sym, k) => { if (isFinite(k) && k > 0) (ks[sym] || (ks[sym] = [])).push(k); };
  const impliedK = r => {
    const dir = r.side === '空' ? -1 : 1; const diff = (r.exitPrice - r.entryPrice) * dir;
    if (!isFinite(diff) || Math.abs(diff) < 1e-9 || !(r.qty > 0) || !isFinite(r.profit)) return NaN;
    return r.profit / (diff * r.qty);
  };
  rows.forEach(r => addK(normSymbolKey(r.symbol), impliedK(r)));
  existing.filter(t => !t.deleted && isNum(t.profit)).slice(-300).forEach(t => addK(normSymbolKey(t.symbol), impliedK({ side: t.side, exitPrice: t.exitPrice, entryPrice: t.entryPrice, qty: t.qty, profit: t.profit })));
  const kMed = {};
  for (const [sym, arr] of Object.entries(ks)) {
    // 取「与最多其它值一致（±3%）」的那个 k 作为基准
    let best = null, bestN = 0;
    for (const k of arr) { const n = arr.filter(x => Math.abs(x - k) <= 0.03 * k).length; if (n > bestN) { bestN = n; best = k; } }
    if (best && bestN >= 2) {
      const close = arr.filter(x => Math.abs(x - best) <= 0.03 * best).sort((a, b) => a - b);
      const med = close[Math.floor(close.length / 2)];
      const devs = close.map(x => Math.abs(x - med) / med).sort((a, b) => a - b);
      kMed[sym] = { k: med, mad: devs[Math.floor(devs.length / 2)] };
    }
  }
  for (const r of rows) {
    const km = kMed[normSymbolKey(r.symbol)];
    if (!km) continue;
    const k = km.k;
    const dir = r.side === '空' ? -1 : 1; const diff = (r.exitPrice - r.entryPrice) * dir;
    if (!isFinite(diff) || !(r.qty > 0)) continue;
    const expected = round(diff * r.qty * k, 2);
    if (!isFinite(r.profit)) { r.profit = expected; r.flags.push('盈亏按价格推算'); continue; }
    const tol = 0.011 + Math.abs(expected) * Math.min(0.03, km.mad * 2 + 0.001);
    if (Math.abs(r.profit - expected) > tol) {
      if (Math.abs(-r.profit - expected) <= tol) r.flags.push('已修正盈亏正负号');
      else r.flags.push(`盈亏由 ${r.profit} 校正`);
      r.profit = expected;
    }
  }
  return rows;
}

/** 把 OCR 行转成交易对象 */
function ocrRowToTrade(r) {
  return normalizeTrade({
    symbol: r.symbol, side: r.side, qty: r.qty, entryPrice: r.entryPrice, exitPrice: r.exitPrice,
    closeTime: r.closeTime, date: r.closeTime, profit: isFinite(r.profit) ? r.profit : null, ticket: r.ticket || '', source: 'ocr'
  }, { source: 'ocr' });
}

// ---------- 去重 ----------
const near = (a, b, tol) => isFinite(a) && isFinite(b) && Math.abs(a - b) <= tol;
const priceTol = p => Math.max(1e-9, Math.abs(p) * 1e-7);
/** 比较一条待导入记录与一条已有交易：返回 'dup' | 'maybe' | null */
function compareTrade(row, t) {
  if (row.ticket && t.ticket) return String(row.ticket) === String(t.ticket) ? 'dup' : null;
  if (normSymbolKey(row.symbol) !== normSymbolKey(t.symbol)) return null;
  if (normSide(row.side) !== normSide(t.side)) return null;
  const lotsEq = near(Number(row.qty), Number(t.qty), 1e-6);
  const openEq = near(Number(row.entryPrice), Number(t.entryPrice), priceTol(Number(t.entryPrice)));
  const closeEq = near(Number(row.exitPrice), Number(t.exitPrice), priceTol(Number(t.exitPrice)));
  const rt = parseDate(row.closeTime || row.date), tt = parseDate(t.closeTime || t.date);
  let timeEq = false, sameDay = false;
  if (rt && tt) {
    const precise = /:\d{2}:\d{2}/.test(row.closeTime || row.date || '') && /:\d{2}:\d{2}/.test(t.closeTime || t.date || '');
    const dt = Math.abs(rt - tt);
    timeEq = precise ? dt < 1000 : dt < 60000;
    sameDay = dayKey(rt) === dayKey(tt);
  }
  const bothProfit = isNum(row.profit) && isNum(t.profit);
  const profitEq = bothProfit ? near(Number(row.profit), Number(t.profit), 0.011) : true;
  if (lotsEq && openEq && closeEq && timeEq && profitEq) return 'dup';
  // 疑似：只有一项不一致，或手动录入（时间可能是开仓时间）但价格完全一致且同一天
  const misses = [lotsEq, openEq, closeEq, timeEq, profitEq].filter(x => !x).length;
  if (misses === 1 && timeEq) return 'maybe';
  if (lotsEq && openEq && closeEq && sameDay && t.source === 'manual') return 'maybe';
  return null;
}
/**
 * 为一批待导入交易打标：status = new | dup | maybe。
 * 已有交易按「一对一」消耗，避免同一条已有记录吞掉两条真实存在的相同交易；
 * 同一张图里的行彼此不判重，不同图片之间会互相判重（重叠截图）。
 */
function assessImport(rows, existing) {
  const pool = live(existing).map(t => ({ t, used: false, group: null }));
  for (const r of rows) {
    let hit = null, maybe = null;
    for (const p of pool) {
      if (p.used || (p.group !== null && p.group === r.group)) continue;
      const c = compareTrade(r, p.t);
      if (c === 'dup') { hit = p; break; }
      if (c === 'maybe' && !maybe) maybe = p;
    }
    if (hit) { hit.used = true; r.status = 'dup'; r.dupOf = hit.t.id; r.dupInBatch = hit.group !== null; }
    else if (maybe) { r.status = 'maybe'; r.dupOf = maybe.t.id; }
    else r.status = 'new';
    if (r.status !== 'dup') pool.push({ t: r, used: false, group: r.group === undefined ? null : r.group });
  }
  return rows;
}

// ---------- 同步合并 ----------
/** 按 id 合并，updatedAt 新者胜（删除用墓碑 deleted:true 表示）；再按订单号去重 */
function mergeTrades(local, remote) {
  const map = new Map();
  for (const t of local || []) map.set(String(t.id), t);
  let fromRemote = 0, localWins = 0;
  for (const r of remote || []) {
    const id = String(r.id); const l = map.get(id);
    if (!l) { map.set(id, r); fromRemote++; }
    else if ((Number(r.updatedAt) || 0) > (Number(l.updatedAt) || 0)) { map.set(id, r); fromRemote++; }
    else if ((Number(l.updatedAt) || 0) > (Number(r.updatedAt) || 0)) localWins++;
  }
  // 两台设备分别导入同一订单号 -> 保留较早创建的那条
  const byTicket = new Map();
  for (const t of map.values()) {
    if (t.deleted || !t.ticket) continue;
    const k = normSymbolKey(t.symbol) + '#' + t.ticket;
    const o = byTicket.get(k);
    if (!o) byTicket.set(k, t);
    else {
      const [keep, drop] = (Number(o.createdAt) || 0) <= (Number(t.createdAt) || 0) ? [o, t] : [t, o];
      byTicket.set(k, keep);
      map.set(String(drop.id), { id: drop.id, deleted: true, updatedAt: Math.max(Number(drop.updatedAt) || 0, Number(keep.updatedAt) || 0) + 1 });
    }
  }
  const merged = [...map.values()].map(t => t.deleted ? t : Object.assign({}, t, { pnl: calcPnL(t) }));
  return { merged, fromRemote, localWins };
}
/** 比较两份数据是否等价（用于判断是否需要上传） */
function sameTrades(a, b) {
  if ((a || []).length !== (b || []).length) return false;
  const m = new Map((b || []).map(t => [String(t.id), Number(t.updatedAt) || 0]));
  return (a || []).every(t => m.get(String(t.id)) === (Number(t.updatedAt) || 0));
}
/** 清理 90 天前的删除墓碑 */
function pruneTombstones(trades, now = Date.now(), days = 90) {
  return trades.filter(t => !t.deleted || now - (Number(t.updatedAt) || 0) < days * 864e5);
}
/** Gist / JSON 备份：{ version:2, trades, account }。不再写入旧的 schema 包装，读取仍兼容。 */
function buildPayload(trades, account) {
  return { version: GIST_VERSION, trades: Array.isArray(trades) ? trades : [], account: normalizeAccount(account) };
}
/**
 * 读取同步文件或 JSON 备份。
 * - 旧版纯数组：只含交易，account 为 null（调用方必须保留本地账户）
 * - 旧版对象 { trades }（可带 schema/app）：同样没有 account
 * - 新版 { version:2, trades, account }
 * 删除墓碑原样保留，避免被 normalizeTrade 复活。
 */
function parseEnvelope(obj) {
  if (Array.isArray(obj)) return { trades: migrateOld(obj), account: null };
  if (obj && Array.isArray(obj.trades)) {
    const trades = obj.trades.filter(t => t && typeof t === 'object').map(t => t.deleted ? t : normalizeTrade(t));
    const account = obj.account == null ? null : normalizeAccount(obj.account);
    return { trades, account };
  }
  throw new Error('无法识别的数据格式');
}
function parsePayload(obj) { return parseEnvelope(obj).trades; }


  /* ================= 模块数据 ================= */
  function emptyData() {
    return {
      updatedAt: 0,
      schema: SCHEMA,
      trades: [],
      account: defaultAccount(),
      settings: { ocrLang: 'auto', period: 'all' }
    };
  }
  /** 规范化一条交易：未知字段原样保留，规范字段以 normalizeTrade 为准，pnl 重算 */
  function normalizeTradeKeep(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.deleted) return Object.assign({}, raw);
    return Object.assign({}, raw, normalizeTrade(raw));
  }
  function normalizeAccountKeep(raw) {
    if (raw == null || typeof raw !== 'object') return defaultAccount();
    return Object.assign({}, raw, normalizeAccount(raw));
  }
  function normalizeSettings(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    return {
      ocrLang: ['auto', 'eng', 'chi_sim+eng'].includes(s.ocrLang) ? s.ocrLang : 'auto',
      period: ['all', 'today', 'week', 'month', '30d', 'year'].includes(s.period) ? s.period : 'all'
    };
  }
  function normalizeData(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.trades)) return emptyData();
    const out = Object.assign({}, data);
    out.updatedAt = Number(data.updatedAt) || 0;
    out.schema = Number(data.schema) || SCHEMA;
    out.trades = data.trades.map(normalizeTradeKeep).filter(Boolean);
    out.account = normalizeAccountKeep(data.account);
    out.settings = normalizeSettings(data.settings);
    return out;
  }

  /** 旧 Gist 数据 / 旧 JSON 导出 -> 本模块数据；无法识别返回 null */
  function importLegacy(obj) {
    let o = obj;
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch (e) { return null; } }
    if (Array.isArray(o)) {
      const out = emptyData();
      out.trades = migrateOld(o).map(normalizeTradeKeep).filter(Boolean);
      out.updatedAt = out.trades.reduce((m, t) => Math.max(m, Number(t.updatedAt) || 0), 0);
      return out;
    }
    if (!o || typeof o !== 'object') return null;
    if (!Array.isArray(o.trades) && o.modules && o.modules.trade) return importLegacy(o.modules.trade);
    if (!Array.isArray(o.trades)) return null;
    const out = Object.assign({}, o); /* 顶层未知字段原样保留 */
    delete out.version; /* 旧 Gist 包装字段，模块数据不用 */
    out.schema = Number(o.schema) || SCHEMA;
    out.trades = o.trades.map(normalizeTradeKeep).filter(Boolean);
    out.account = o.account == null ? defaultAccount() : normalizeAccountKeep(o.account);
    out.settings = normalizeSettings(o.settings);
    const freshest = Math.max(
      Number(o.updatedAt) || 0,
      Number(out.account.updatedAt) || 0,
      out.trades.reduce((m, t) => Math.max(m, Number(t.updatedAt) || 0), 0)
    );
    out.updatedAt = freshest;
    return out;
  }

  /** 首页摘要：本月（北京时间平仓日）已平仓净盈亏 / 累计净盈亏 / 交易条数，含手续费口径 */
  function summary(data, now) {
    if (!data || !Array.isArray(data.trades)) return { monthPnl: 0, totalPnl: 0, count: 0 };
    const monthKey = beijingToday(now === undefined ? new Date() : now).slice(0, 7);
    let monthC = 0, totalC = 0, count = 0;
    for (const t of live(data.trades)) {
      const c = toCents(calcPnL(t));
      totalC += c; count++;
      if (closeDayKey(t).slice(0, 7) === monthKey) monthC += c;
    }
    return { monthPnl: monthC / 100, totalPnl: totalC / 100, count };
  }

  /* ================= 界面 ================= */
  const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (v, sign) => {
    const n = Number(v) || 0;
    const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (n < 0 ? '-' : (sign !== false && n > 0 ? '+' : '')) + s;
  };
  const cls = v => v > 0 ? 'pos' : v < 0 ? 'neg' : '';
  const clone = o => JSON.parse(JSON.stringify(o));
  const CURRENCIES = ['USD', 'CNY', 'HKD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'SGD'];
  const STATUS = { new: ['new', '新订单'], dup: ['dup', '重复'], maybe: ['maybe', '疑似重复'] };
  const SOURCE_LABEL = { manual: '手动', csv: 'CSV', mt5: 'MT5 报告', ocr: '截图识别' };

  /* 外部库动态加载（与旧应用相同：多镜像依次尝试，失败不影响其它功能） */
  function loadScriptAny(urls, isReady, timeoutMs) {
    if (isReady()) return Promise.resolve();
    return (async () => {
      for (const u of urls) {
        try {
          await new Promise((res, rej) => {
            const s = document.createElement('script');
            s.src = u; s.async = true;
            const tm = setTimeout(() => { s.remove(); rej(new Error('timeout')); }, timeoutMs || 10000);
            s.onload = () => { clearTimeout(tm); res(); };
            s.onerror = () => { clearTimeout(tm); s.remove(); rej(new Error('load')); };
            document.head.appendChild(s);
          });
          if (isReady()) return;
        } catch (e) { /* 下一个镜像 */ }
      }
      throw new Error('外部库加载失败');
    })();
  }
  const CHART_CDNS = [
    'https://registry.npmmirror.com/chart.js/4.4.1/files/dist/chart.umd.js',
    'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js',
    'https://fastly.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js',
    'https://unpkg.com/chart.js@4.4.1/dist/chart.umd.min.js'
  ];
  let chartPromise = null;
  function loadChart() {
    if (typeof window !== 'undefined' && window.Chart) return Promise.resolve(window.Chart);
    if (!chartPromise) {
      chartPromise = loadScriptAny(CHART_CDNS, () => !!window.Chart, 8000).then(() => window.Chart);
      chartPromise.catch(() => { chartPromise = null; });
    }
    return chartPromise;
  }
  const OCR_CDNS = [
    'https://registry.npmmirror.com/tesseract.js/5.1.1/files/dist/tesseract.min.js',
    'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    'https://fastly.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
    'https://unpkg.com/tesseract.js@5.1.1/dist/tesseract.min.js'
  ];
  let ocrWorker = null, ocrWorkerLang = '';
  async function ocrRecognize(file, lang, log) {
    try {
      await loadScriptAny(OCR_CDNS, () => !!window.Tesseract, 20000);
    } catch (e) {
      throw new Error('识别引擎加载失败（网络问题）。可改用「导入导出」里的 CSV / MT5 报告导入，或手动添加。');
    }
    const statusZh = {
      'loading tesseract core': '加载识别引擎', 'initializing tesseract': '初始化识别引擎',
      'loading language traineddata': '下载识别语言包', 'initializing api': '初始化识别',
      'recognizing text': '识别中'
    };
    try {
      if (!ocrWorker || ocrWorkerLang !== lang) {
        if (ocrWorker) { try { await ocrWorker.terminate(); } catch (e) { /* 忽略 */ } ocrWorker = null; }
        ocrWorker = await window.Tesseract.createWorker(lang, 1, {
          logger: m => { if (log) log(statusZh[m.status] || m.status || '识别中', m.progress); }
        });
        ocrWorkerLang = lang;
      }
      const r = await ocrWorker.recognize(file);
      const d = (r && r.data) || {};
      return { text: d.text || '', words: d.words || [] };
    } catch (e) {
      if (ocrWorker) { try { await ocrWorker.terminate(); } catch (err) { /* 忽略 */ } ocrWorker = null; ocrWorkerLang = ''; }
      throw new Error('识别失败（' + (e && e.message ? e.message : e) + '）。可重试，或改用 CSV / MT5 报告导入、手动添加。');
    }
  }

  async function downloadFile(name, blob) {
    const isStandalone = (typeof navigator !== 'undefined' && navigator.standalone) ||
      (typeof matchMedia !== 'undefined' && matchMedia('(display-mode: standalone)').matches);
    if (isStandalone && navigator.canShare) {
      try {
        const f = new File([blob], name, { type: blob.type });
        if (navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return; }
      } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  function mount(container, ctx) {
    const M = {
      root: null, ctx,
      data: normalizeData(ctx && ctx.getData ? ctx.getData() : null),
      tab: 'dashboard', calMonth: null, listLimit: 60,
      ocrRows: [], ocrBusy: false, importRows: [],
      charts: {}, editId: '', formSide: '多',
      cfDir: 'in', cfEdit: null, uid: uid()
    };
    const toast = msg => { if (ctx && ctx.toast) ctx.toast(msg); };
    const liveTrades = () => live(M.data.trades);
    const $ = s => M.root.querySelector(s);
    const $$ = s => Array.from(M.root.querySelectorAll(s));

    function commit(mut) {
      const next = clone(M.data);
      mut(next);
      M.data = normalizeData(next);
      if (ctx && ctx.setData) ctx.setData(M.data);
    }

    container.innerHTML = '<div class="mod-trade"></div>';
    M.root = container.firstElementChild;
    M.root.innerHTML =
      '<nav class="tabs">' +
      [['dashboard', '概览'], ['trades', '记录'], ['quick', '截图记账'], ['add', '手动添加'], ['account', '资金'], ['more', '导入导出']]
        .map(([k, label]) => '<button type="button" class="tab" data-tab="' + k + '">' + label + '</button>').join('') +
      '</nav>' +
      '<section class="panel" data-panel="dashboard"></section>' +
      '<section class="panel" data-panel="trades"></section>' +
      '<section class="panel" data-panel="quick"></section>' +
      '<section class="panel" data-panel="add"></section>' +
      '<section class="panel" data-panel="account"></section>' +
      '<section class="panel" data-panel="more"></section>' +
      '<div class="sheet-mask" hidden><div class="sheet"></div></div>' +
      '<div class="shot-viewer" hidden><img alt="交易截图"></div>' +
      '<datalist id="mt-sym-' + M.uid + '"></datalist>' +
      '<datalist id="mt-strat-' + M.uid + '"></datalist>';

    function showTab(name) {
      M.tab = name;
      $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === name));
      $$('.panel').forEach(p => { p.hidden = p.dataset.panel !== name; });
      renderCurrent();
    }
    function renderCurrent() {
      refreshLists();
      if (M.tab === 'dashboard') renderDashboard();
      else if (M.tab === 'trades') renderTrades();
      else if (M.tab === 'account') renderAccount();
      else if (M.tab === 'more') renderMore();
    }
    M.root.querySelector('.tabs').addEventListener('click', e => {
      const b = e.target.closest('.tab'); if (b) showTab(b.dataset.tab);
    });
    function refreshLists() {
      const lt = liveTrades();
      const syms = [...new Set(lt.map(t => t.symbol))].sort();
      const strats = [...new Set(lt.map(t => t.strategy).filter(Boolean))].sort();
      const symList = $('#mt-sym-' + M.uid), stratList = $('#mt-strat-' + M.uid);
      if (symList) symList.innerHTML = syms.map(s => '<option value="' + esc(s) + '">').join('');
      if (stratList) stratList.innerHTML = strats.map(s => '<option value="' + esc(s) + '">').join('');
      fillFilterOptions(syms, strats);
    }

    /* ---------- 概览 ---------- */
    function periodTrades() {
      const r = periodRange(M.data.settings.period);
      const lt = liveTrades();
      return r ? filterTrades(lt, { from: r.from, to: r.to }) : lt;
    }
    function accountFiguresHTML(sum) {
      return '<div class="acct-k">账户余额 · ' + esc(sum.currency) + '</div>' +
        '<div class="acct-bal num' + (sum.balance < 0 ? ' neg' : '') + '">' + money(sum.balance, false) + '</div>' +
        '<div class="acct-metrics">' +
        '<div class="m"><span class="k">累计盈亏</span><span class="v num ' + cls(sum.realizedPnl) + '">' + money(sum.realizedPnl) + '</span></div>' +
        '<div class="m"><span class="k">净入金</span><span class="v num ' + cls(sum.netDeposits) + '">' + money(sum.netDeposits) + '</span></div>' +
        '</div>';
    }
    function sparkSVG(equity) {
      const ys = [0].concat((equity || []).map(e => Number(e.y) || 0));
      if (ys.length < 2) return '';
      const w = 156, h = 52, p = 3;
      const min = Math.min.apply(null, ys), max = Math.max.apply(null, ys), span = (max - min) || 1;
      const step = (w - p * 2) / (ys.length - 1);
      const pts = ys.map((y, i) => (p + i * step).toFixed(1) + ',' + (p + (1 - (y - min) / span) * (h - p * 2)).toFixed(1));
      const last = pts[pts.length - 1].split(',');
      return '<div class="spark" aria-hidden="true"><svg viewBox="0 0 ' + w + ' ' + h + '">' +
        '<polygon points="' + p + ',' + (h - p) + ' ' + pts.join(' ') + ' ' + (p + (ys.length - 1) * step).toFixed(1) + ',' + (h - p) + '" fill="rgba(185,138,46,.18)"/>' +
        '<polyline points="' + pts.join(' ') + '" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>' +
        '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="3" fill="currentColor"/></svg>' +
        '<div class="spark-k">权益走势</div></div>';
    }
    function groupTable(obj, title, lots) {
      const rows = Object.entries(obj).sort((a, b) => b[1].pnl - a[1].pnl);
      if (!rows.length) return '<tr><td class="muted">暂无数据</td></tr>';
      return '<tr><th>' + title + '</th><th>笔数</th><th>胜率</th>' + (lots ? '<th>手数</th>' : '') + '<th>盈亏</th></tr>' +
        rows.map(([k, o]) => '<tr><td>' + esc(k) + '</td><td>' + o.n + '</td><td>' + (o.wins / o.n * 100).toFixed(0) + '%</td>' +
          (lots ? '<td>' + round(o.lots, 2) + '</td>' : '') +
          '<td class="' + cls(o.pnl) + '">' + money(o.pnl) + '</td></tr>').join('');
    }
    const shortMoney = v => {
      const a = Math.abs(v);
      const s = a >= 10000 ? (a / 1000).toFixed(0) + 'k' : a >= 1000 ? (a / 1000).toFixed(1) + 'k' : a.toFixed(a >= 100 ? 0 : 1);
      return (v < 0 ? '-' : '+') + s;
    };
    function calendarHTML(list) {
      const s = computeStats(list);
      if (!M.calMonth) {
        const last = sortByTime(liveTrades()).pop();
        const d = last ? tradeTime(last) : new Date();
        M.calMonth = new Date(d.getFullYear(), d.getMonth(), 1);
      }
      const y = M.calMonth.getFullYear(), m = M.calMonth.getMonth();
      const days = new Date(y, m + 1, 0).getDate();
      const lead = (new Date(y, m, 1).getDay() + 6) % 7;
      let maxAbs = 0, sum = 0, n = 0, win = 0;
      for (let d = 1; d <= days; d++) {
        const o = s.byDay[dayKey(new Date(y, m, d))];
        if (o) { maxAbs = Math.max(maxAbs, Math.abs(o.pnl)); sum += o.pnl; n += o.n; if (o.pnl > 0) win++; }
      }
      const todayKey = dayKey(new Date());
      let cells = ['一', '二', '三', '四', '五', '六', '日'].map(w => '<div class="cal-wd">' + w + '</div>').join('');
      for (let i = 0; i < lead; i++) cells += '<div class="cal-cell empty"></div>';
      for (let d = 1; d <= days; d++) {
        const k = dayKey(new Date(y, m, d));
        const o = s.byDay[k];
        let style = '';
        if (o && o.pnl) {
          const a = (0.14 + 0.5 * Math.min(1, Math.abs(o.pnl) / (maxAbs || 1))).toFixed(2);
          style = ' style="background:' + (o.pnl > 0 ? 'rgba(229,72,77,' + a + ')' : 'rgba(18,161,80,' + a + ')') + '"';
        }
        cells += '<div class="cal-cell num' + (k === todayKey ? ' today' : '') + '"' + style + ' data-day="' + k + '"' +
          (o ? ' title="' + k + ' ' + o.n + ' 笔 ' + money(o.pnl) + '"' : '') + '><span class="d">' + d + '</span>' +
          (o ? '<span class="p">' + shortMoney(o.pnl) + '</span>' : '') + '</div>';
      }
      const tradingDays = Object.keys(s.byDay).filter(k => k.startsWith(y + '-' + pad(m + 1))).length;
      return '<div class="card"><div class="card-title"><h2>盈亏日历</h2><div class="cal-head">' +
        '<button type="button" class="icon-btn" data-act="cal-prev" aria-label="上个月">‹</button>' +
        '<span class="num cal-title">' + y + '年' + (m + 1) + '月</span>' +
        '<button type="button" class="icon-btn" data-act="cal-next" aria-label="下个月">›</button></div></div>' +
        '<div class="cal-grid">' + cells + '</div>' +
        '<div class="cal-sum"><span>本月 ' + n + ' 笔 · 盈利天数 ' + win + '/' + tradingDays + '</span>' +
        '<span class="num ' + cls(sum) + '"><b>' + money(sum) + '</b></span></div></div>';
    }
    function destroyCharts() {
      Object.values(M.charts).forEach(c => { try { c.destroy(); } catch (e) { /* 忽略 */ } });
      M.charts = {};
    }
    function drawChart(name, config) {
      const el = M.root.querySelector('canvas[data-chart="' + name + '"]');
      if (!el) return;
      if (!window.Chart) {
        loadChart().then(() => { if (M.tab === 'dashboard' && el.isConnected) renderDashboard(); })
          .catch(() => { if (el.isConnected) el.parentElement.innerHTML = '<div class="empty small">图表库加载失败（网络问题），数据统计不受影响</div>'; });
        return;
      }
      const muted = '#7d90ab', grid = 'rgba(125,144,171,.16)';
      const base = {
        responsive: true, maintainAspectRatio: false, animation: { duration: 250 },
        interaction: { intersect: false, mode: 'index' },
        plugins: {
          legend: { display: config.type === 'doughnut', position: 'bottom', labels: { color: muted, boxWidth: 10, font: { size: 11 } } },
          tooltip: { callbacks: {} }
        },
        scales: config.type === 'doughnut' ? {} : {
          x: { ticks: { color: muted, maxRotation: 0, autoSkip: true, maxTicksLimit: 6, font: { size: 10 } }, grid: { display: false } },
          y: { ticks: { color: muted, font: { size: 10 } }, grid: { color: grid } }
        }
      };
      const options = Object.assign(base, config.options || {});
      if (M.charts[name]) { try { M.charts[name].destroy(); } catch (e) { /* 忽略 */ } }
      M.charts[name] = new window.Chart(el.getContext('2d'), { type: config.type, data: config.data, options });
    }
    const barColors = arr => arr.map(v => v >= 0 ? 'rgba(229,72,77,.78)' : 'rgba(18,161,80,.78)');
    function renderDashboard() {
      const panel = $('[data-panel="dashboard"]');
      destroyCharts();
      const sum = computeAccountSummary(M.data.trades, M.data.account);
      const list = periodTrades();
      const s = computeStats(list);
      const period = M.data.settings.period;
      const periodLabel = { all: '全部', today: '今日', week: '本周', month: '本月', '30d': '近30天', year: '今年' }[period];
      const pf = s.profitFactor === Infinity ? '∞' : s.profitFactor.toFixed(2);
      const stat = (k, v, h, c) => '<div class="stat"><div class="k">' + k + '</div><div class="v num ' + (c || '') + '">' + v + '</div>' +
        (h ? '<div class="h num">' + h + '</div>' : '') + '</div>';
      const chartCard = (title, name, sub, tall) => '<div class="card"><div class="card-title"><h2>' + title + '</h2>' +
        (sub ? '<span class="sub">' + sub + '</span>' : '') + '</div><div class="chart-box' + (tall ? ' tall' : '') + '">' +
        '<canvas data-chart="' + name + '"></canvas></div></div>';
      panel.innerHTML =
        '<div class="card acct-hero">' + accountFiguresHTML(sum) +
        '<button type="button" class="btn btn-ghost btn-block mt12" data-act="goto-account">管理资金账户</button></div>' +
        '<div class="chips">' + [['all', '全部'], ['today', '今日'], ['week', '本周'], ['month', '本月'], ['30d', '近30天'], ['year', '今年']]
          .map(([k, label]) => '<button type="button" class="chip' + (period === k ? ' on' : '') + '" data-period="' + k + '">' + label + '</button>').join('') + '</div>' +
        '<div class="card hero"><div class="hero-top"><div><div class="label">总盈亏 · ' + periodLabel + '</div>' +
        '<div class="big num ' + cls(s.totalPnL) + '">' + money(s.totalPnL) + '</div></div>' + sparkSVG(s.equity) + '</div>' +
        '<div class="row num"><span>胜率 <b>' + s.winRate.toFixed(1) + '%</b></span><span>交易 <b>' + s.total + '</b> 笔</span>' +
        '<span>盈利因子 <b>' + pf + '</b></span><span>期望 <b>' + money(s.expectancy) + '</b>/笔</span></div></div>' +
        '<div class="stats">' +
        stat('盈 / 亏 笔数', '<span class="pos">' + s.wins + '</span> / <span class="neg">' + s.losses + '</span>', s.flat ? '持平 ' + s.flat : '') +
        stat('平均盈利', money(s.avgWin), '', 'pos') +
        stat('平均亏损', money(s.avgLoss), '', 'neg') +
        stat('盈亏比', s.payoff ? s.payoff.toFixed(2) : '-', '平均盈利 ÷ 平均亏损') +
        stat('最大回撤', money(-s.maxDD), s.maxDDPct ? '峰值的 ' + s.maxDDPct.toFixed(1) + '%' : '', s.maxDD ? 'neg' : '') +
        stat('最大连胜 / 连亏', s.maxWinStreak + ' / ' + s.maxLossStreak) +
        stat('最佳单笔', s.best ? money(s.best.pnl) : '-', s.best ? esc(s.best.symbol) : '', 'pos') +
        stat('最差单笔', s.worst ? money(s.worst.pnl) : '-', s.worst ? esc(s.worst.symbol) : '', 'neg') +
        stat('毛利 / 毛损', '<span class="pos">' + money(s.grossProfit, false) + '</span>', '<span class="neg">' + money(s.grossLoss) + '</span>') +
        stat('交易天数', s.tradingDays, s.tradingDays ? '日均 ' + money(s.totalPnL / s.tradingDays) : '') +
        stat('总手数', round(s.totalLots, 2)) +
        stat('多 / 空 笔数', s.longN + ' / ' + s.shortN) +
        '</div>' +
        chartCard('权益曲线', 'equity', s.total ? s.equity[0].x.slice(0, 10) + ' ~ ' + s.equity[s.equity.length - 1].x.slice(0, 10) : '', true) +
        calendarHTML(list) +
        '<div class="grid2">' +
        chartCard('单笔盈亏', 'pnl') + chartCard('月度盈亏', 'month') +
        chartCard('按星期', 'weekday', '平仓时间') + chartCard('按小时', 'hour', '平仓时间') +
        chartCard('按资产类型', 'asset') +
        '<div class="card"><div class="card-title"><h2>多空对比</h2></div>' +
        [['做多 Buy', 'b', s.longN, s.longPnL], ['做空 Sell', 's', s.shortN, s.shortPnL]].map(([label, c, n, p]) =>
          '<div class="list-row"><div><span class="side ' + c + '">' + label + '</span><div class="d">' + n + ' 笔</div></div>' +
          '<div class="num ' + cls(p) + '"><b>' + money(p) + '</b></div></div>').join('') + '</div>' +
        '</div>' +
        '<div class="card"><div class="card-title"><h2>按品种</h2></div><div class="tbl-wrap"><table class="mini num">' + groupTable(s.bySymbol, '品种', true) + '</table></div></div>' +
        '<div class="grid2">' +
        '<div class="card"><div class="card-title"><h2>按策略</h2></div><div class="tbl-wrap"><table class="mini num">' + groupTable(s.byStrategy, '策略') + '</table></div></div>' +
        '<div class="card"><div class="card-title"><h2>按情绪</h2></div><div class="tbl-wrap"><table class="mini num">' + groupTable(s.byEmotion, '情绪') + '</table></div></div>' +
        '</div>';
      panel.querySelector('[data-act="goto-account"]').onclick = () => showTab('account');
      panel.querySelector('.chips').addEventListener('click', e => {
        const b = e.target.closest('[data-period]'); if (!b) return;
        commit(d => { d.settings.period = b.dataset.period; });
        renderDashboard();
      });
      panel.querySelector('[data-act="cal-prev"]').onclick = () => { M.calMonth = new Date(M.calMonth.getFullYear(), M.calMonth.getMonth() - 1, 1); renderDashboard(); };
      panel.querySelector('[data-act="cal-next"]').onclick = () => { M.calMonth = new Date(M.calMonth.getFullYear(), M.calMonth.getMonth() + 1, 1); renderDashboard(); };
      panel.querySelector('.cal-grid').addEventListener('click', e => {
        const c = e.target.closest('[data-day]'); if (!c || !c.querySelector('.p')) return;
        setFilterDates(c.dataset.day, c.dataset.day);
        showTab('trades');
      });
      const blue = '#16457f';
      drawChart('equity', {
        type: 'line',
        data: {
          labels: ['起点'].concat(s.equity.map(e => e.x.slice(5))),
          datasets: [{
            label: '累计盈亏', data: [0].concat(s.equity.map(e => e.y)), borderColor: blue, borderWidth: 2,
            pointRadius: s.total > 40 ? 0 : 2, fill: true, tension: .25,
            backgroundColor: c => {
              const area = c.chart.chartArea; if (!area) return 'transparent';
              const g = c.chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
              g.addColorStop(0, 'rgba(22,69,127,.30)'); g.addColorStop(1, 'rgba(22,69,127,0)');
              return g;
            }
          }]
        }
      });
      const recent = sortByTime(list).slice(-60);
      drawChart('pnl', { type: 'bar', data: { labels: recent.map(t => t.symbol + ' ' + (t.closeTime || t.date).slice(5, 10)), datasets: [{ label: '单笔盈亏', data: recent.map(t => t.pnl), backgroundColor: barColors(recent.map(t => t.pnl)), borderRadius: 3 }] } });
      const months = Object.keys(s.byMonth).sort().slice(-12);
      drawChart('month', { type: 'bar', data: { labels: months, datasets: [{ label: '月度盈亏', data: months.map(mo => round(s.byMonth[mo])), backgroundColor: barColors(months.map(mo => s.byMonth[mo])), borderRadius: 4 }] } });
      drawChart('weekday', { type: 'bar', data: { labels: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'], datasets: [{ label: '盈亏', data: s.byWeekday.map(v => round(v)), backgroundColor: barColors(s.byWeekday), borderRadius: 4 }] } });
      drawChart('hour', { type: 'bar', data: { labels: s.byHour.map((_, i) => i + '时'), datasets: [{ label: '盈亏', data: s.byHour.map(v => round(v)), backgroundColor: barColors(s.byHour), borderRadius: 3 }] } });
      const assets = Object.keys(s.byAsset);
      drawChart('asset', {
        type: 'doughnut',
        data: {
          labels: assets.map(a => a + ' ' + money(s.byAsset[a].pnl)),
          datasets: [{ data: assets.map(a => Math.abs(round(s.byAsset[a].pnl)) || 0.0001), backgroundColor: ['#16457f', '#b98a2e', '#12a150', '#7c5cff', '#e5484d', '#06b6d4', '#84cc16', '#ec4899', '#94a3b8'], borderWidth: 0 }]
        },
        options: { cutout: '62%' }
      });
    }

    /* ---------- 记录 ---------- */
    const tradesPanel = $('[data-panel="trades"]');
    tradesPanel.innerHTML =
      '<div class="toolbar"><div class="search">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>' +
      '<input type="search" data-f="keyword" placeholder="搜索 品种 / 策略 / 标签 / 备注"></div>' +
      '<button type="button" class="icon-btn big" data-act="filter-toggle" aria-label="筛选">⚙︎</button></div>' +
      '<div class="filters" hidden>' +
      '<div><label>品种</label><select data-f="symbol"><option value="">全部</option></select></div>' +
      '<div><label>资产类型</label><select data-f="asset"><option value="">全部</option>' +
      ASSET_TYPES.map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select></div>' +
      '<div><label>方向</label><select data-f="side"><option value="">全部</option><option value="多">多（buy）</option><option value="空">空（sell）</option></select></div>' +
      '<div><label>结果</label><select data-f="result"><option value="">全部</option><option value="win">盈利</option><option value="loss">亏损</option></select></div>' +
      '<div><label>策略</label><select data-f="strategy"><option value="">全部</option></select></div>' +
      '<div><label>开始日期</label><input type="date" data-f="from"></div>' +
      '<div><label>结束日期</label><input type="date" data-f="to"></div>' +
      '<div class="filter-reset-wrap"><button type="button" class="btn btn-ghost btn-block" data-act="filter-reset">重置筛选</button></div>' +
      '</div>' +
      '<div class="summary-bar num"></div><div class="trade-list"></div><div class="mt12 list-more"></div>';
    const fEl = name => tradesPanel.querySelector('[data-f="' + name + '"]');
    function fillFilterOptions(syms, strats) {
      [['symbol', syms], ['strategy', strats]].forEach(([name, values]) => {
        const el = fEl(name); if (!el) return;
        const cur = el.value;
        el.innerHTML = '<option value="">全部</option>' + values.map(v => '<option value="' + esc(v) + '">' + esc(v) + '</option>').join('');
        if (values.includes(cur)) el.value = cur;
      });
    }
    function setFilterDates(from, to) {
      fEl('from').value = from; fEl('to').value = to;
      tradesPanel.querySelector('.filters').hidden = false;
      M.listLimit = 60;
    }
    function currentFilter() {
      return {
        keyword: fEl('keyword').value, symbol: fEl('symbol').value, asset: fEl('asset').value,
        side: fEl('side').value, result: fEl('result').value, strategy: fEl('strategy').value,
        from: fEl('from').value, to: fEl('to').value
      };
    }
    function tradeCard(t) {
      const tags = [t.strategy, t.emotion].concat(t.tags || []).filter(Boolean);
      const hasShots = Array.isArray(t.shots) && t.shots.length > 0;
      return '<div class="trade ' + (t.pnl > 0 ? 'w' : t.pnl < 0 ? 'l' : '') + '" data-id="' + esc(t.id) + '">' +
        '<div class="sym">' + esc(t.symbol) + ' <span class="side ' + (t.side === '空' ? 's' : 'b') + '">' + (t.side === '空' ? 'sell' : 'buy') + ' ' + esc(t.qty) + '</span></div>' +
        '<div class="pnl num ' + cls(t.pnl) + '">' + money(t.pnl) + '</div>' +
        '<div class="meta num">' + esc(t.entryPrice) + ' → ' + esc(t.exitPrice) + '</div>' +
        '<div class="meta r num">' + esc((t.closeTime || t.date || '').slice(0, 16)) + '</div>' +
        (tags.length || t.notes || hasShots
          ? '<div class="tags">' + tags.map(x => '<span class="tag">' + esc(x) + '</span>').join('') +
            (t.notes ? '<span class="tag">📝</span>' : '') + (hasShots ? '<span class="tag">📷×' + t.shots.length + '</span>' : '') + '</div>'
          : '') +
        '</div>';
    }
    function renderTrades() {
      const list = sortByTime(filterTrades(liveTrades(), currentFilter()), true);
      const total = list.reduce((a, t) => a + t.pnl, 0);
      const wins = list.filter(t => t.pnl > 0).length;
      tradesPanel.querySelector('.summary-bar').innerHTML =
        '<span>' + list.length + ' 笔 · 胜率 ' + (list.length ? (wins / list.length * 100).toFixed(1) : 0) + '%</span>' +
        '<span class="' + cls(total) + '"><b>' + money(total) + '</b></span>';
      const listEl = tradesPanel.querySelector('.trade-list');
      const moreEl = tradesPanel.querySelector('.list-more');
      if (!list.length) {
        listEl.innerHTML = '<div class="empty"><div class="em">🗂️</div>' +
          (liveTrades().length ? '没有符合条件的交易' : '还没有交易记录<br>到「截图记账」上传 MT5 截图，或「手动添加」') + '</div>';
        moreEl.innerHTML = '';
        return;
      }
      listEl.innerHTML = list.slice(0, M.listLimit).map(tradeCard).join('');
      moreEl.innerHTML = list.length > M.listLimit
        ? '<button type="button" class="btn btn-ghost btn-block" data-act="more">加载更多（剩余 ' + (list.length - M.listLimit) + ' 笔）</button>' : '';
      const mb = moreEl.querySelector('[data-act="more"]');
      if (mb) mb.onclick = () => { M.listLimit += 100; renderTrades(); };
    }
    let filterTimer = null;
    fEl('keyword').addEventListener('input', () => {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => { M.listLimit = 60; renderTrades(); }, 150);
    });
    ['symbol', 'asset', 'side', 'result', 'strategy', 'from', 'to'].forEach(name =>
      fEl(name).addEventListener('change', () => { M.listLimit = 60; renderTrades(); }));
    tradesPanel.querySelector('[data-act="filter-toggle"]').onclick = () => {
      const f = tradesPanel.querySelector('.filters'); f.hidden = !f.hidden;
    };
    tradesPanel.querySelector('[data-act="filter-reset"]').onclick = () => {
      tradesPanel.querySelectorAll('[data-f]').forEach(e => { e.value = ''; });
      M.listLimit = 60; renderTrades();
    };
    tradesPanel.querySelector('.trade-list').addEventListener('click', e => {
      const c = e.target.closest('.trade'); if (c) openDetail(c.dataset.id);
    });

    /* ---------- 详情 / 订单截图 ---------- */
    const sheetMask = $('.sheet-mask'), sheet = $('.sheet');
    function openSheet(html) { sheet.innerHTML = '<div class="grab"></div>' + html; sheetMask.hidden = false; }
    function closeSheet() { sheetMask.hidden = true; }
    sheetMask.addEventListener('click', e => { if (e.target === sheetMask) closeSheet(); });
    const shotViewer = $('.shot-viewer');
    shotViewer.addEventListener('click', () => { shotViewer.hidden = true; shotViewer.querySelector('img').src = ''; });
    function showShot(src) { shotViewer.querySelector('img').src = src; shotViewer.hidden = false; }

    function openDetail(id) {
      const t = M.data.trades.find(x => x.id === id); if (!t || t.deleted) return;
      const row = (k, v) => (v === '' || v === null || v === undefined) ? '' : '<dt>' + k + '</dt><dd>' + esc(v) + '</dd>';
      const shots = Array.isArray(t.shots) ? t.shots : [];
      openSheet(
        '<div class="card-title"><h2>' + esc(t.symbol) + ' <span class="side ' + (t.side === '空' ? 's' : 'b') + '">' +
        (t.side === '空' ? 'sell' : 'buy') + ' ' + esc(t.qty) + '</span></h2>' +
        '<div class="num ' + cls(t.pnl) + ' detail-pnl">' + money(t.pnl) + '</div></div>' +
        '<dl class="kv num">' +
        row('开仓价 → 平仓价', t.entryPrice + ' → ' + t.exitPrice) +
        row('平仓时间', t.closeTime || t.date) + row('开仓时间', t.openTime) +
        row('订单号', t.ticket) + row('资产类型', t.assetType) + row('杠杆', (t.leverage || 1) + 'x') +
        row('实际盈亏', isNum(t.profit) ? t.profit : '') + row('手续费', effectiveFee(t) || '') +
        row('策略', t.strategy) + row('情绪', t.emotion) + row('标签', (t.tags || []).join(' ')) +
        row('来源', SOURCE_LABEL[t.source] || t.source) +
        '</dl>' +
        (t.notes ? '<div class="card notes mt12">' + esc(t.notes) + '</div>' : '') +
        '<div class="mt12"><div class="shot-head"><h3>交易截图</h3><span class="muted num">' + shots.length + '/' + MAX_SHOTS + '</span></div>' +
        '<div class="shots">' +
        shots.map((s, i) => '<div class="shot-thumb" data-i="' + i + '" role="button" aria-label="查看截图"><img src="' + esc(s) + '" alt="交易截图">' +
          '<button type="button" class="shot-del" data-i="' + i + '" aria-label="删除截图">×</button></div>').join('') +
        (shots.length < MAX_SHOTS ? '<button type="button" class="shot-add" data-act="shot-add">＋<span>添加截图</span></button>' : '') +
        '</div><input type="file" data-act="shot-file" accept="image/*" multiple hidden></div>' +
        '<div class="btn-row mt12"><button type="button" class="btn btn-danger" data-act="del">删除</button>' +
        '<button type="button" class="btn btn-ghost" data-act="dup">复制一笔</button>' +
        '<button type="button" class="btn btn-primary" data-act="edit">编辑 / 复盘</button></div>');
      sheet.querySelector('[data-act="edit"]').onclick = () => { closeSheet(); editTrade(id, false); };
      sheet.querySelector('[data-act="dup"]').onclick = () => { closeSheet(); editTrade(id, true); };
      sheet.querySelector('[data-act="del"]').onclick = () => {
        if (!confirm('确定删除这条交易记录？')) return;
        commit(d => {
          const i = d.trades.findIndex(x => x.id === id);
          if (i >= 0) d.trades[i] = { id, deleted: true, updatedAt: Date.now() };
        });
        closeSheet(); renderCurrent(); toast('已删除');
      };
      const shotFile = sheet.querySelector('[data-act="shot-file"]');
      const shotAdd = sheet.querySelector('[data-act="shot-add"]');
      if (shotAdd && shotFile) {
        shotAdd.onclick = () => shotFile.click();
        shotFile.onchange = async () => {
          const fs = Array.from(shotFile.files); shotFile.value = '';
          if (fs.length) await addShotsToTrade(id, fs);
        };
      }
      sheet.querySelectorAll('.shot-thumb').forEach(el => {
        el.addEventListener('click', () => {
          const tt = M.data.trades.find(x => x.id === id);
          if (tt && tt.shots && tt.shots[+el.dataset.i]) showShot(tt.shots[+el.dataset.i]);
        });
      });
      sheet.querySelectorAll('.shot-del').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          commit(d => {
            const tt = d.trades.find(x => x.id === id); if (!tt || !tt.shots) return;
            tt.shots = tt.shots.filter((_, i) => i !== +btn.dataset.i);
            if (!tt.shots.length) delete tt.shots;
            tt.updatedAt = Date.now();
          });
          renderCurrent(); openDetail(id); toast('截图已删除');
        });
      });
    }
    const SHOT_MAX_EDGE = 1200, SHOT_QUALITY = 0.72, SHOT_STATE_LIMIT = 4000000;
    function drawToShot(img, sw, sh) {
      const scale = Math.min(1, SHOT_MAX_EDGE / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * scale)), h = Math.max(1, Math.round(sh * scale));
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      const c2 = cv.getContext('2d');
      c2.fillStyle = '#fff'; c2.fillRect(0, 0, w, h);
      c2.drawImage(img, 0, 0, w, h);
      return encodeCanvasUnderLimit(cv, SHOT_MAX_BYTES, null, SHOT_QUALITY);
    }
    async function fileToShot(file) {
      if (window.createImageBitmap) {
        try {
          const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
          const url = drawToShot(bmp, bmp.width, bmp.height);
          if (bmp.close) bmp.close();
          return url;
        } catch (e) { /* 走通用路径 */ }
      }
      return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => { try { resolve(drawToShot(img, img.naturalWidth, img.naturalHeight)); } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); } };
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败')); };
        img.src = url;
      });
    }
    async function addShotsToTrade(id, files) {
      const t = M.data.trades.find(x => x.id === id); if (!t) return;
      const cur = Array.isArray(t.shots) ? t.shots.slice() : [];
      const room = MAX_SHOTS - cur.length;
      if (room <= 0) { toast('一笔订单最多存 ' + MAX_SHOTS + ' 张截图'); return; }
      const picked = files.filter(f => f.type.startsWith('image/')).slice(0, room);
      if (!picked.length) { toast('请选择图片'); return; }
      toast('正在处理截图…');
      try { for (const f of picked) cur.push(await fileToShot(f)); }
      catch (e) { toast('截图处理失败：' + (e.message || e)); return; }
      const nextShots = sanitizeShots(cur);
      const probe = clone(M.data);
      const pt = probe.trades.find(x => x.id === id);
      if (pt) pt.shots = nextShots;
      if (JSON.stringify(probe).length > SHOT_STATE_LIMIT) {
        toast('截图太大，存不下了：请换张小一点的图，或先删一张旧截图');
        return;
      }
      commit(d => {
        const tt = d.trades.find(x => x.id === id); if (!tt) return;
        tt.shots = nextShots; tt.updatedAt = Date.now();
      });
      renderCurrent(); openDetail(id); toast('截图已加到这笔订单');
    }

/* ---------- 手动添加 / 编辑 ---------- */
const addPanel = $('[data-panel="add"]');
addPanel.innerHTML =
'<div class="card"><div class="card-title"><h2 data-role="form-title">添加交易</h2>' +
'<button type="button" class="btn btn-ghost small" data-act="form-reset">清空</button></div>' +
'<div data-role="form-alert"></div>' +
'<form data-role="trade-form" autocomplete="off"><div class="form-grid">' +
'<div class="full"><label>方向 *</label><div class="seg" data-role="side-seg">' +
'<button type="button" data-v="多" class="b on">多 / Buy</button><button type="button" data-v="空" class="s">空 / Sell</button></div></div>' +
'<div><label>品种代码 *</label><input data-f="symbol" placeholder="XAUUSD / EURUSD" required list="mt-sym-' + M.uid + '" autocapitalize="characters"></div>' +
'<div><label>资产类型 *</label><select data-f="assetType">' + ASSET_TYPES.map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select></div>' +
'<div><label>手数 / 数量 *</label><input type="number" data-f="qty" step="any" min="0" inputmode="decimal" required></div>' +
'<div><label>杠杆倍数</label><input type="number" data-f="leverage" step="any" min="0.01" value="100" inputmode="decimal"></div>' +
'<div><label>开仓价 *</label><input type="number" data-f="entryPrice" step="any" min="0" inputmode="decimal" required></div>' +
'<div><label>平仓价 *</label><input type="number" data-f="exitPrice" step="any" min="0" inputmode="decimal" required></div>' +
'<div><label>实际盈亏（MT5 显示）</label><input type="number" data-f="profit" step="any" inputmode="decimal" placeholder="留空则按公式计算"></div>' +
'<div><label>手续费</label><input type="number" data-f="fee" step="any" value="0" inputmode="decimal"></div>' +
'<div><label>交易时间 *（平仓）</label><input type="datetime-local" data-f="date" step="1" required></div>' +
'<div><label>开仓时间</label><input type="datetime-local" data-f="openTime" step="1"></div>' +
'<div><label>订单号</label><input data-f="ticket" inputmode="numeric" placeholder="可选，用于去重"></div>' +
'<div><label>策略</label><input data-f="strategy" placeholder="突破 / 均值回归" list="mt-strat-' + M.uid + '"></div>' +
'<div><label>情绪</label><select data-f="emotion"><option value="">无</option>' +
EMOTIONS.map(v => '<option value="' + v + '">' + v + '</option>').join('') + '</select></div>' +
'<div class="full"><label>标签（空格分隔）</label><input data-f="tags" placeholder="如 伦敦盘 顺势 计划内"></div>' +
'<div class="full"><label>备注 / 复盘</label><textarea data-f="notes" placeholder="入场逻辑、出场原因、做对/做错了什么…"></textarea></div>' +
'</div><div class="hint" data-role="pnl-preview"></div>' +
'<button type="submit" class="btn btn-primary btn-block" data-role="submit">保存交易</button>' +
'</form></div>';
const aEl = name => addPanel.querySelector('[data-f="' + name + '"]');
const toInputDT = d => d? d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' +
pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()): '';
function setSide(v) {
M.formSide = v;
addPanel.querySelectorAll('[data-role="side-seg"] button').forEach(b => b.classList.toggle('on', b.dataset.v === v));
updatePreview();
}
addPanel.querySelector('[data-role="side-seg"]').addEventListener('click', e => {
const b = e.target.closest('button'); if (b) setSide(b.dataset.v);
});
aEl('assetType').addEventListener('change', () => {
const lev = aEl('leverage'), cur = Number(lev.value);
if (!lev.value || Object.values(DEFAULT_LEVERAGE).includes(cur)) lev.value = DEFAULT_LEVERAGE[aEl('assetType').value] || 1;
updatePreview();
});
aEl('symbol').addEventListener('change', () => {
if (!M.editId) {
aEl('assetType').value = guessAssetType(aEl('symbol').value);
aEl('assetType').dispatchEvent(new Event('change'));
}
});
function formRaw() {
return {
id: M.editId || undefined, date: aEl('date').value, closeTime: aEl('date').value, openTime: aEl('openTime').value,
symbol: aEl('symbol').value, assetType: aEl('assetType').value, side: M.formSide, qty: aEl('qty').value,
entryPrice: aEl('entryPrice').value, exitPrice: aEl('exitPrice').value, leverage: aEl('leverage').value,
fee: aEl('fee').value, profit: aEl('profit').value, ticket: aEl('ticket').value,
strategy: aEl('strategy').value, emotion: aEl('emotion').value, tags: aEl('tags').value, notes: aEl('notes').value
};
}
function updatePreview() {
const t = normalizeTrade(formRaw());
addPanel.querySelector('[data-role="pnl-preview"]').innerHTML = (t.qty && t.entryPrice)
? '预计盈亏：<b class="' + cls(t.pnl) + '">' + money(t.pnl) + '</b>' + (isNum(t.profit)? '（按实际盈亏）': '（按公式）')
: '';
}
addPanel.querySelector('[data-role="trade-form"]').addEventListener('input', updatePreview);
addPanel.querySelector('[data-role="trade-form"]').addEventListener('submit', e => {
e.preventDefault();
const raw = formRaw();
const old = raw.id? M.data.trades.find(x => x.id === raw.id): null;
const t = normalizeTrade(raw, { source: old? old.source: 'manual', createdAt: old? old.createdAt: undefined});
t.updatedAt = Date.now();
if (old) {
t.createdAt = old.createdAt || t.createdAt;
t.source = old.source || 'manual';
if (Array.isArray(old.shots)) t.shots = old.shots;
if (old.commission!== undefined) t.commission = old.commission;
if (old.swap!== undefined) t.swap = old.swap;
}
const errs = validateTrade(t);
if (errs.length) {
addPanel.querySelector('[data-role="form-alert"]').innerHTML =
'<div class="alert alert-error">请检查：' + esc(errs.join('；')) + '</div>';
return;
}
commit(d => {
if (old) {
const i = d.trades.findIndex(x => x.id === old.id);
if (i >= 0) d.trades[i] = Object.assign({}, d.trades[i], t);
} else d.trades.push(t);
});
resetForm();
toast(old? '已更新': '已保存');
if (old) showTab('trades'); else renderCurrent();
});
function resetForm() {
addPanel.querySelector('[data-role="trade-form"]').reset();
M.editId = '';
addPanel.querySelector('[data-role="form-title"]').textContent = '添加交易';
addPanel.querySelector('[data-role="submit"]').textContent = '保存交易';
aEl('fee').value = 0;
aEl('date').value = toInputDT(new Date());
aEl('assetType').value = '外汇';
aEl('leverage').value = 100;
addPanel.querySelector('[data-role="form-alert"]').innerHTML = '';
addPanel.querySelector('[data-role="pnl-preview"]').innerHTML = '';
setSide('多');
}
addPanel.querySelector('[data-act="form-reset"]').onclick = resetForm;
function editTrade(id, asCopy) {
const t = M.data.trades.find(x => x.id === id); if (!t) return;
M.editId = asCopy? '': t.id;
aEl('date').value = toInputDT(parseDate(t.closeTime || t.date));
aEl('openTime').value = toInputDT(parseDate(t.openTime));
aEl('symbol').value = t.symbol;
aEl('assetType').value = ASSET_TYPES.includes(t.assetType)? t.assetType: '其他';
aEl('qty').value = t.qty; aEl('entryPrice').value = t.entryPrice; aEl('exitPrice').value = t.exitPrice;
aEl('leverage').value = t.leverage || 1; aEl('fee').value = t.fee || 0;
aEl('profit').value = isNum(t.profit)? t.profit: '';
aEl('ticket').value = asCopy? '': (t.ticket || '');
aEl('strategy').value = t.strategy || ''; aEl('emotion').value = t.emotion || '';
aEl('tags').value = (t.tags || []).join(' '); aEl('notes').value = t.notes || '';
addPanel.querySelector('[data-role="form-title"]').textContent = asCopy? '复制交易': '编辑交易';
addPanel.querySelector('[data-role="submit"]').textContent = asCopy? '保存为新交易': '更新交易';
addPanel.querySelector('[data-role="form-alert"]').innerHTML = '';
setSide(t.side);
showTab('add');
updatePreview();
}
resetForm();

/* ---------- 截图记账（OCR） ---------- */
const quickPanel = $('[data-panel="quick"]');
quickPanel.innerHTML =
'<div class="card"><div class="card-title"><h2>截图快速记录</h2><span class="sub">自动识别 · 自动去重</span></div>' +
'<div class="drop" data-act="ocr-drop" tabindex="0"><div class="em">🖼️</div>' +
'<b>点击选择 / 拖入 / 粘贴 MT5 截图</b>' +
'<div class="muted small">支持多张。MT5 App →「历史」→「持仓」列表截图</div>' +
'<input type="file" data-act="ocr-file" accept="image/*" multiple hidden></div>' +
'<div data-role="ocr-status" hidden><div class="progress"><i data-role="ocr-bar"></i></div>' +
'<div class="hint" data-role="ocr-msg"></div></div>' +
'<div class="thumbs" data-role="ocr-thumbs"></div><div data-role="ocr-alert"></div>' +
'<div class="list-row"><div><div class="t">识别语言</div></div>' +
'<select data-act="ocr-lang" class="auto-w"><option value="auto">自动</option>' +
'<option value="eng">仅英文（快）</option><option value="chi_sim+eng">中文+英文</option></select></div></div>' +
'<div class="card" data-role="review-card" hidden>' +
'<div class="card-title"><h2>识别结果确认</h2><span class="sub" data-role="review-sub"></span></div>' +
'<div class="form-grid compact">' +
'<div><label>批量策略（可选）</label><input data-act="batch-strategy" list="mt-strat-' + M.uid + '"></div>' +
'<div><label>批量标签（可选）</label><input data-act="batch-tags" placeholder="空格分隔"></div></div>' +
'<div class="review" data-role="review-list"></div>' +
'<details class="mt8"><summary>查看原始识别文字</summary><pre class="raw" data-role="ocr-raw"></pre></details>' +
'<div class="btn-row mt12"><button type="button" class="btn btn-ghost" data-act="review-cancel">取消</button>' +
'<button type="button" class="btn btn-primary" data-act="review-confirm">添加选中</button></div></div>';
const qEl = sel => quickPanel.querySelector(sel);
const ocrDrop = qEl('[data-act="ocr-drop"]'), ocrFile = qEl('[data-act="ocr-file"]');
qEl('[data-act="ocr-lang"]').value = M.data.settings.ocrLang;
qEl('[data-act="ocr-lang"]').onchange = e => commit(d => { d.settings.ocrLang = e.target.value;});
ocrDrop.onclick = () => ocrFile.click();
ocrFile.onchange = () => { if (ocrFile.files.length) handleImages(Array.from(ocrFile.files)); ocrFile.value = '';};
ocrDrop.addEventListener('dragover', e => { e.preventDefault(); ocrDrop.classList.add('over');});
ocrDrop.addEventListener('dragleave', () => ocrDrop.classList.remove('over'));
ocrDrop.addEventListener('drop', e => {
e.preventDefault(); ocrDrop.classList.remove('over');
const fs = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/'));
if (fs.length) handleImages(fs);
});
function onPaste(e) {
if (!M.root.isConnected) { document.removeEventListener('paste', onPaste); return;}
if (!M.root.getClientRects().length) return;
const fs = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(f => f.type.startsWith('image/'));
const tag = document.activeElement && document.activeElement.tagName;
if (fs.length &&!/INPUT|TEXTAREA/.test(tag || '')) {
e.preventDefault(); showTab('quick'); handleImages(fs);
}
}
document.addEventListener('paste', onPaste);
function setOCRProgress(msg, p) {
qEl('[data-role="ocr-status"]').hidden = false;
qEl('[data-role="ocr-msg"]').textContent = msg;
if (p!== undefined) qEl('[data-role="ocr-bar"]').style.width = Math.round(p * 100) + '%';
}
async function ocrOne(file, log) {
const mode = M.data.settings.ocrLang;
const tryLang = async lang => {
const r = await ocrRecognize(file, lang, log);
let rows = parseMT5Lines(groupWordsToLines(r.words));
if (!rows.length && r.text) rows = parseMT5Lines(r.text.split('\n'));
return { rows, text: r.text};
};
let res = await tryLang(mode === 'auto'? 'eng': mode);
if (!res.rows.length && mode === 'auto') res = await tryLang('chi_sim+eng');
return res;
}
async function handleImages(files) {
if (M.ocrBusy) { toast('正在识别中，请稍候'); return;}
M.ocrBusy = true;
qEl('[data-role="ocr-alert"]').innerHTML = '';
qEl('[data-role="ocr-thumbs"]').innerHTML = files.map(f => '<img src="' + URL.createObjectURL(f) + '" alt="截图">').join('');
const all = [], raws = [];
try {
for (let i = 0; i < files.length; i++) {
const prefix = files.length > 1? '第 ' + (i + 1) + '/' + files.length + ' 张：': '';
const res = await ocrOne(files[i], (m, p) => setOCRProgress(prefix + m, p));
res.rows.forEach(r => { r.group = i; all.push(r);});
raws.push('\n' + res.text.trim());
}
reconcileRows(all, M.data.trades);
assessImport(all, M.data.trades);
all.forEach(r => { r.checked = r.status === 'new' &&!r.flags.some(f => /未识别|未完整/.test(f));});
M.ocrRows = all;
qEl('[data-role="ocr-raw"]').textContent = raws.join('\n\n');
setOCRProgress('识别完成：' + all.length + ' 笔，新订单 ' + all.filter(r => r.status === 'new').length + ' 笔', 1);
if (!all.length) {
qEl('[data-role="ocr-alert"]').innerHTML =
'<div class="alert alert-error">没有识别到订单。请确认是 MT5「历史 → 持仓」列表截图，或切换识别语言后重试。</div>';
}
renderReview();
} catch (e) {
qEl('[data-role="ocr-alert"]').innerHTML = '<div class="alert alert-error">' + esc(e.message || e) + '</div>';
setOCRProgress('识别失败', 0);
} finally { M.ocrBusy = false;}
}
function renderReview() {
const card = qEl('[data-role="review-card"]');
if (!M.ocrRows.length) { card.hidden = true; return;}
card.hidden = false;
const n = M.ocrRows.filter(r => r.checked).length;
qEl('[data-role="review-sub"]').textContent = M.ocrRows.length + ' 笔 · 已选 ' + n;
const confirmBtn = qEl('[data-act="review-confirm"]');
confirmBtn.textContent = '添加选中（' + n + '）';
confirmBtn.disabled =!n;
qEl('[data-role="review-list"]').innerHTML = M.ocrRows.map((r, i) => {
const st = STATUS[r.status] || STATUS.new;
const fixed = r.flags.some(f => /校正|推算|正负/.test(f));
const pnl = Number(r.profit);
if (r.open === undefined) r.open = r.flags.length > 0;
const numV = v => esc(isFinite(v)? v: '');
return '<div class="rv' + (r.status === 'dup'? ' dup': '') + '" data-i="' + i + '">' +
'<div class="rv-top"><input type="checkbox" data-k="checked"' + (r.checked? ' checked': '') + ' aria-label="选择">' +
'<b>' + esc(r.symbol) + '</b><span class="side ' + (r.side === '空'? 's': 'b') + '">' + (r.side === '空'? 'sell': 'buy') + '</span>' +
'<span class="badge ' + st[0] + '">' + st[1] + (r.dupInBatch? '(本批)': '') + '</span>' +
(fixed? '<span class="badge fix">已校正</span>': '') +
'<span class="num ' + cls(pnl) + ' rv-pnl">' + (isFinite(pnl)? money(pnl): '?') + '</span></div>' +
'<div class="rv-meta num"><span>' + numV(r.entryPrice) + ' → ' + numV(r.exitPrice) + ' · ' + numV(r.qty) + ' 手</span>' +
'<span>' + esc(r.closeTime || '时间未识别') + '</span>' +
'<button type="button" class="rv-edit" data-act="edit">' + (r.open? '收起': '修改') + '</button></div>' +
'<div class="rv-grid num"' + (r.open? '': ' hidden') + '>' +
'<div><label>方向</label><select data-k="side"><option value="多"' + (r.side === '多'? ' selected': '') + '>buy</option>' +
'<option value="空"' + (r.side === '空'? ' selected': '') + '>sell</option></select></div>' +
'<div><label>手数</label><input data-k="qty" inputmode="decimal" value="' + numV(r.qty) + '"></div>' +
'<div><label>盈亏</label><input data-k="profit" inputmode="decimal" value="' + numV(r.profit) + '"></div>' +
'<div><label>开仓价</label><input data-k="entryPrice" inputmode="decimal" value="' + numV(r.entryPrice) + '"></div>' +
'<div><label>平仓价</label><input data-k="exitPrice" inputmode="decimal" value="' + numV(r.exitPrice) + '"></div>' +
'<div><label>品种</label><input data-k="symbol" value="' + esc(r.symbol) + '" autocapitalize="characters"></div>' +
'<div class="full"><label>平仓时间</label><input data-k="closeTime" value="' + esc(r.closeTime) + '" placeholder="YYYY-MM-DD HH:mm:ss"></div>' +
'</div>' +
(r.flags.length? '<div class="rv-flags">⚠️ ' + esc(r.flags.join('；')) + '</div>': '') +
'</div>';
}).join('');
}
qEl('[data-role="review-list"]').addEventListener('click', e => {
const b = e.target.closest('[data-act="edit"]'); if (!b) return;
const r = M.ocrRows[+b.closest('.rv').dataset.i];
r.open =!r.open; renderReview();
});
qEl('[data-role="review-list"]').addEventListener('change', e => {
const el = e.target, box = el.closest('.rv'); if (!box) return;
const r = M.ocrRows[+box.dataset.i], k = el.dataset.k;
if (k === 'checked') { r.checked = el.checked; r.userTouched = true; renderReview(); return;}
if (['qty', 'profit', 'entryPrice', 'exitPrice'].includes(k)) r[k] = Number(String(el.value).replace(',', '.'));
else if (k === 'closeTime') r[k] = normDateStr(el.value) || el.value;
else if (k === 'symbol') r[k] = el.value.trim().toUpperCase();
else r[k] = el.value;
M.ocrRows.forEach(x => { x.status = undefined;});
assessImport(M.ocrRows, M.data.trades);
M.ocrRows.forEach(x => { if (!x.userTouched) x.checked = x.status === 'new';});
renderReview();
});
qEl('[data-act="review-cancel"]').onclick = () => {
M.ocrRows = []; renderReview();
qEl('[data-role="ocr-thumbs"]').innerHTML = '';
qEl('[data-role="ocr-status"]').hidden = true;
};
qEl('[data-act="review-confirm"]').onclick = () => {
const strategy = qEl('[data-act="batch-strategy"]').value.trim();
const tags = qEl('[data-act="batch-tags"]').value.trim();
const sel = M.ocrRows.filter(r => r.checked);
const bad = [], failed = new Set(), added = [];
for (const r of sel) {
const t = ocrRowToTrade(r);
if (strategy) t.strategy = strategy;
if (tags) t.tags = tags.split(/\s+/);
const errs = validateTrade(t);
if (errs.length) { bad.push(r.symbol + ' ' + r.closeTime + '：' + errs.join('，')); failed.add(r); continue;}
added.push(t);
}
if (added.length) commit(d => { d.trades.push.apply(d.trades, added);});
if (bad.length) {
qEl('[data-role="ocr-alert"]').innerHTML =
'<div class="alert alert-error">以下订单数据不完整未添加，请修正后再试：<br>' + bad.map(esc).join('<br>') + '</div>';
}
M.ocrRows = M.ocrRows.filter(r => failed.has(r));
renderReview();
if (!M.ocrRows.length) qEl('[data-role="ocr-thumbs"]').innerHTML = '';
toast('已添加 ' + added.length + ' 笔交易');
};

    /* ---------- 资金 ---------- */
    const accountPanel = $('[data-panel="account"]');
    accountPanel.innerHTML =
      '<div class="card acct-hero" data-role="acct-figures"></div>' +
      '<div class="card"><div class="card-title"><h2>初始资金</h2><span class="sub">默认美元</span></div>' +
      '<form data-role="initial-form" autocomplete="off"><div class="form-grid">' +
      '<div><label>币种</label><select data-f="currency"></select></div>' +
      '<div><label>初始资金</label><input data-f="initial" inputmode="decimal" placeholder="0.00"></div></div>' +
      '<button type="submit" class="btn btn-primary btn-block">保存初始资金</button></form></div>' +
      '<div class="card"><div class="card-title"><h2>入金 / 出金</h2></div>' +
      '<form data-role="cf-form" autocomplete="off">' +
      '<div class="full mb12"><label>方向</label><div class="seg" data-role="cf-dir">' +
      '<button type="button" data-v="in" class="on">入金</button><button type="button" data-v="out">出金</button></div></div>' +
      '<div class="form-grid">' +
      '<div><label>日期</label><input type="date" data-f="cf-date" required></div>' +
      '<div><label>金额</label><input data-f="cf-amount" inputmode="decimal" placeholder="只填正数，出金会记为负数"></div>' +
      '<div class="full"><label>备注</label><input data-f="cf-note" maxlength="200" placeholder="可选"></div></div>' +
      '<div class="btn-row"><button type="button" class="btn btn-ghost" data-act="cf-cancel" hidden>取消编辑</button>' +
      '<button type="submit" class="btn btn-primary" data-role="cf-submit">添加记录</button></div></form>' +
      '<div class="mt12" data-role="cf-list"></div></div>';
    const acEl = name => accountPanel.querySelector('[data-f="' + name + '"]');
    function setCfDir(v) {
      M.cfDir = v === 'out' ? 'out' : 'in';
      accountPanel.querySelectorAll('[data-role="cf-dir"] button').forEach(b => b.classList.toggle('on', b.dataset.v === M.cfDir));
    }
    function resetCfForm() {
      M.cfEdit = null;
      setCfDir('in');
      acEl('cf-date').value = beijingToday();
      acEl('cf-amount').value = '';
      acEl('cf-note').value = '';
      accountPanel.querySelector('[data-role="cf-submit"]').textContent = '添加记录';
      accountPanel.querySelector('[data-act="cf-cancel"]').hidden = true;
    }
    function renderAccount() {
      const sum = computeAccountSummary(M.data.trades, M.data.account);
      accountPanel.querySelector('[data-role="acct-figures"]').innerHTML = accountFiguresHTML(sum);
      if (M.cfEdit && !M.data.account.cashflows.some(c => c.id === M.cfEdit)) resetCfForm();
      const cur = acEl('currency'), ini = acEl('initial');
      if (document.activeElement !== cur) {
        const codes = CURRENCIES.includes(M.data.account.currency) ? CURRENCIES : [M.data.account.currency].concat(CURRENCIES);
        cur.innerHTML = codes.map(c => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
        cur.value = M.data.account.currency;
      }
      if (document.activeElement !== ini) ini.value = String(M.data.account.initialBalance);
      const rows = M.data.account.cashflows.map((c, i) => ({ c, i }))
        .sort((a, b) => b.c.date.localeCompare(a.c.date) || b.i - a.i);
      accountPanel.querySelector('[data-role="cf-list"]').innerHTML = rows.length ? rows.map(({ c }) =>
        '<div class="cf"><div class="cf-main"><div class="cf-date num">' + esc(c.date) + '</div>' +
        '<div class="cf-note">' + (c.note ? esc(c.note) : '无备注') + '</div></div>' +
        '<div class="cf-amt num ' + cls(c.amount) + '">' + money(c.amount) + '</div>' +
        '<div class="cf-ops"><button type="button" class="btn btn-ghost small" data-act="cf-edit" data-id="' + esc(c.id) + '">编辑</button>' +
        '<button type="button" class="btn btn-danger small" data-act="cf-del" data-id="' + esc(c.id) + '">删除</button></div></div>'
      ).join('') : '<div class="empty"><div class="em">💰</div>还没有入金或出金</div>';
    }
    accountPanel.querySelector('[data-role="cf-dir"]').addEventListener('click', e => {
      const b = e.target.closest('button'); if (b) setCfDir(b.dataset.v);
    });
    accountPanel.querySelector('[data-role="initial-form"]').addEventListener('submit', e => {
      e.preventDefault();
      const raw = acEl('initial').value.trim().replace(/,/g, '');
      const initial = Number(raw);
      if (raw === '' || !isFinite(initial)) { toast('请输入有效的初始资金'); return; }
      const currency = acEl('currency').value || 'USD';
      const next = round(initial, 2);
      if (next === M.data.account.initialBalance && currency === M.data.account.currency) { toast('没有变化'); return; }
      commit(d => {
        d.account.currency = currency;
        d.account.initialBalance = next;
        d.account.updatedAt = Date.now();
      });
      renderAccount(); toast('已保存初始资金');
    });
    accountPanel.querySelector('[data-role="cf-form"]').addEventListener('submit', e => {
      e.preventDefault();
      const date = acEl('cf-date').value;
      const amt = Number(String(acEl('cf-amount').value).replace(/,/g, '').trim());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { toast('请选择日期'); return; }
      if (!(amt > 0) || !isFinite(amt)) { toast('金额必须大于 0'); return; }
      const note = acEl('cf-note').value.trim().slice(0, 200);
      const amount = M.cfDir === 'out' ? -round(amt, 2) : round(amt, 2);
      const editId = M.cfEdit;
      commit(d => {
        const flows = d.account.cashflows.slice();
        if (editId) {
          const i = flows.findIndex(c => c.id === editId);
          if (i >= 0) flows[i] = { id: editId, date, amount, note };
        } else flows.push({ id: uid(), date, amount, note });
        d.account.cashflows = flows;
        d.account.updatedAt = Date.now();
      });
      resetCfForm(); renderAccount(); toast('已保存');
    });
    accountPanel.querySelector('[data-act="cf-cancel"]').onclick = () => { resetCfForm(); toast('已取消编辑'); };
    accountPanel.querySelector('[data-role="cf-list"]').addEventListener('click', e => {
      const b = e.target.closest('[data-act]'); if (!b) return;
      const id = b.dataset.id;
      if (b.dataset.act === 'cf-edit') {
        const c = M.data.account.cashflows.find(x => x.id === id); if (!c) return;
        M.cfEdit = id;
        acEl('cf-date').value = c.date;
        acEl('cf-amount').value = String(Math.abs(c.amount));
        acEl('cf-note').value = c.note || '';
        setCfDir(c.amount < 0 ? 'out' : 'in');
        accountPanel.querySelector('[data-role="cf-submit"]').textContent = '保存修改';
        accountPanel.querySelector('[data-act="cf-cancel"]').hidden = false;
        accountPanel.querySelector('[data-role="cf-form"]').scrollIntoView({ block: 'center' });
      } else if (b.dataset.act === 'cf-del') {
        if (!confirm('删除这笔资金记录？')) return;
        commit(d => {
          d.account.cashflows = d.account.cashflows.filter(c => c.id !== id);
          d.account.updatedAt = Date.now();
        });
        if (M.cfEdit === id) resetCfForm();
        renderAccount(); toast('已删除');
      }
    });
    resetCfForm();

    /* ---------- 导入导出 ---------- */
    const morePanel = $('[data-panel="more"]');
    morePanel.innerHTML =
      '<div class="card"><div class="card-title"><h2>导入</h2></div>' +
      '<div class="drop compact" data-act="file-drop"><b>选择文件：CSV / MT5 报告(.html) / JSON 备份</b>' +
      '<div class="muted small">MT5 电脑端：工具箱 →「历史」右键 → 报告 → HTML。导入前会预览并自动去重。</div>' +
      '<input type="file" data-act="data-file" accept=".csv,.html,.htm,.json,.txt,text/csv,text/html,application/json" hidden></div>' +
      '<div class="mt8" data-role="import-alert"></div>' +
      '<div data-role="import-preview" hidden><div class="review mt8 scroll" data-role="import-list"></div>' +
      '<div class="btn-row mt8"><button type="button" class="btn btn-ghost" data-act="import-cancel">取消</button>' +
      '<button type="button" class="btn btn-primary" data-act="import-confirm">确认导入</button></div></div>' +
      '<button type="button" class="btn btn-ghost btn-block mt8" data-act="tpl">下载 CSV 模板</button></div>' +
      '<div class="card"><div class="card-title"><h2>导出 / 备份</h2></div>' +
      '<div class="btn-row"><button type="button" class="btn btn-ghost" data-act="export-csv">导出 CSV</button>' +
      '<button type="button" class="btn btn-ghost" data-act="export-json">JSON 完整备份</button></div></div>' +
      '<div class="card"><div class="card-title"><h2>数据</h2></div>' +
      '<div class="list-row"><div class="d" data-role="data-info"></div></div>' +
      '<button type="button" class="btn btn-danger btn-block mt8" data-act="clear">清空所有交易数据</button></div>';
    const mEl = sel => morePanel.querySelector(sel);
    function renderMore() {
      const bytes = JSON.stringify(M.data).length * 2;
      mEl('[data-role="data-info"]').textContent =
        liveTrades().length + ' 笔交易 · 资金流水 ' + M.data.account.cashflows.length + ' 笔 · 约 ' + (bytes / 1024).toFixed(0) + ' KB';
    }
    const fileDrop = mEl('[data-act="file-drop"]'), dataFile = mEl('[data-act="data-file"]');
    fileDrop.onclick = () => dataFile.click();
    fileDrop.addEventListener('dragover', e => { e.preventDefault(); fileDrop.classList.add('over'); });
    fileDrop.addEventListener('dragleave', () => fileDrop.classList.remove('over'));
    fileDrop.addEventListener('drop', e => {
      e.preventDefault(); fileDrop.classList.remove('over');
      if (e.dataTransfer.files[0]) importFile(e.dataTransfer.files[0]);
    });
    dataFile.onchange = () => { if (dataFile.files[0]) importFile(dataFile.files[0]); dataFile.value = ''; };
    async function importFile(file) {
      const box = mEl('[data-role="import-alert"]');
      try {
        const text = decodeBytes(await file.arrayBuffer());
        const name = file.name.toLowerCase();
        if (name.endsWith('.json') || /^\s*[[{]/.test(text)) {
          const legacy = importLegacy(JSON.parse(text));
          if (!legacy) throw new Error('无法识别的数据格式');
          const before = liveTrades().length;
          const merged = mergeTrades(M.data.trades, legacy.trades).merged;
          const acctNote = legacy.account && (legacy.account.updatedAt || legacy.account.cashflows.length || legacy.account.initialBalance)
            ? '备份含资金账户，将按更新时间保留较新的一份。' : '';
          if (!confirm('备份中有 ' + live(legacy.trades).length + ' 笔交易，将与本机 ' + before + ' 笔合并（相同记录保留较新的版本）。' + acctNote + '继续？')) return;
          commit(d => {
            d.trades = merged;
            d.account = mergeAccount(d.account, legacy.account);
          });
          box.innerHTML = '<div class="alert alert-success">恢复完成：现在共有 ' + liveTrades().length +
            ' 笔（新增 ' + (liveTrades().length - before) + '）</div>';
          renderMore();
          return;
        }
        const res = /<html|<table/i.test(text) ? importMT5ReportHTML(text, DOMParser) : importCSVText(text);
        if (!res.trades.length) {
          box.innerHTML = '<div class="alert alert-error">没有可导入的交易：' + esc(res.errors.slice(0, 6).join('；')) + '</div>';
          return;
        }
        M.importRows = assessImport(res.trades.map(t => Object.assign({}, t)), M.data.trades);
        M.importRows.forEach(r => { r.checked = r.status === 'new'; });
        box.innerHTML = '<div class="alert ' + (res.errors.length ? 'alert-info' : 'alert-success') + '">识别为「' + esc(res.format) +
          '」：' + res.trades.length + ' 笔，其中新交易 ' + M.importRows.filter(r => r.status === 'new').length + ' 笔' +
          (res.errors.length ? '，跳过 ' + res.errors.length + ' 行错误' : '') + '</div>';
        renderImport();
      } catch (e) {
        box.innerHTML = '<div class="alert alert-error">导入失败：' + esc(e.message || e) + '</div>';
      }
    }
    function renderImport() {
      mEl('[data-role="import-preview"]').hidden = !M.importRows.length;
      mEl('[data-role="import-list"]').innerHTML = M.importRows.slice(0, 300).map((t, i) => {
        const st = STATUS[t.status] || STATUS.new;
        return '<div class="rv' + (t.status === 'dup' ? ' dup' : '') + '" data-i="' + i + '">' +
          '<div class="rv-top"><input type="checkbox"' + (t.checked ? ' checked' : '') + '>' +
          '<b>' + esc(t.symbol) + '</b><span class="side ' + (t.side === '空' ? 's' : 'b') + '">' +
          (t.side === '空' ? 'sell' : 'buy') + ' ' + esc(t.qty) + '</span>' +
          '<span class="badge ' + st[0] + '">' + st[1] + '</span>' +
          '<span class="num ' + cls(t.pnl) + ' rv-pnl">' + money(t.pnl) + '</span></div>' +
          '<div class="rv-meta num"><span>' + esc(t.entryPrice) + ' → ' + esc(t.exitPrice) + ' · ' +
          esc(t.closeTime || t.date) + (t.ticket ? ' · #' + esc(t.ticket) : '') + '</span></div></div>';
      }).join('') + (M.importRows.length > 300
        ? '<div class="hint">…其余 ' + (M.importRows.length - 300) + ' 笔按默认勾选状态导入</div>' : '');
      mEl('[data-act="import-confirm"]').textContent = '确认导入（' + M.importRows.filter(r => r.checked).length + '）';
    }
    mEl('[data-role="import-list"]').addEventListener('change', e => {
      const b = e.target.closest('.rv');
      if (b) { M.importRows[+b.dataset.i].checked = e.target.checked; renderImport(); }
    });
    mEl('[data-act="import-cancel"]').onclick = () => {
      M.importRows = []; renderImport(); mEl('[data-role="import-alert"]').innerHTML = '';
    };
    mEl('[data-act="import-confirm"]').onclick = () => {
      const sel = M.importRows.filter(r => r.checked).map(r => {
        const t = Object.assign({}, r);
        delete t.status; delete t.checked; delete t.dupOf; delete t.dupInBatch; delete t.group;
        t.updatedAt = Date.now();
        return t;
      });
      M.importRows = []; renderImport();
      if (sel.length) commit(d => { d.trades.push.apply(d.trades, sel); });
      mEl('[data-role="import-alert"]').innerHTML =
        '<div class="alert alert-success">导入完成：新增 ' + sel.length + ' 笔</div>';
      renderMore();
    };
    mEl('[data-act="tpl"]').onclick = () => downloadFile('交易导入模板.csv', new Blob(['\ufeff' + toCSV([
      ['date', 'symbol', 'assetType', 'side', 'qty', 'entryPrice', 'exitPrice', 'leverage', 'fee', 'profit', 'ticket', 'strategy', 'emotion', 'tags', 'notes'],
      ['2026-01-15 09:30:00', 'XAUUSD', '贵金属', 'buy', '0.10', '2650.5', '2662.1', '100', '0', '116', '', '突破', '冷静', '伦敦盘', '示例'],
      ['2026-01-16 14:00', 'EURUSD', '外汇', 'sell', '1', '1.0920', '1.0850', '100', '7', '', '', '趋势跟踪', '冷静', '', '不填 profit 则按公式计算']
    ])], { type: 'text/csv;charset=utf-8' }));
    const todayStr = () => fmtDate(new Date(), false).slice(0, 10);
    mEl('[data-act="export-csv"]').onclick = () => {
      const lt = sortByTime(liveTrades());
      if (!lt.length) { toast('暂无数据'); return; }
      downloadFile('交易记录_' + todayStr() + '.csv', new Blob([exportCSV(lt)], { type: 'text/csv;charset=utf-8' }));
    };
    mEl('[data-act="export-json"]').onclick = () => {
      const acc = M.data.account;
      if (!M.data.trades.length && !acc.cashflows.length && !Number(acc.initialBalance)) { toast('暂无数据'); return; }
      downloadFile('交易复盘备份_' + todayStr() + '.json',
        new Blob([JSON.stringify(buildPayload(M.data.trades, acc), null, 1)], { type: 'application/json' }));
    };
    mEl('[data-act="clear"]').onclick = () => {
      if (!confirm('确定清空所有交易数据？资金账户（初始资金与出入金）会保留。此操作不可恢复！\n建议先导出 JSON 备份。')) return;
      const now = Date.now();
      commit(d => { d.trades = d.trades.map(t => ({ id: t.id, deleted: true, updatedAt: now })); });
      renderMore(); toast('已清空');
    };

    showTab('dashboard');
    return {
      showTab,
      openQuick() { showTab('quick'); }
    };
  }

  function openQuick(container, ctx) {
    const inst = mount(container, ctx);
    inst.openQuick();
    return inst;
  }

  const api = { mount, summary, importLegacy, emptyData, openQuick };
  if (typeof window !== 'undefined') {
    window.WBModules = window.WBModules || {};
    window.WBModules.trade = api;
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = Object.assign({}, api, {
      normalizeData, effectiveFee, calcPnL, normalizeTrade, validateTrade, computeStats,
      filterTrades, periodRange, assessImport, compareTrade, mergeTrades, mergeAccount,
      importCSVText, importMT5ReportHTML, exportCSV, buildPayload, parseEnvelope,
      parseMT5Lines, reconcileRows, ocrRowToTrade, groupWordsToLines, decodeBytes,
      computeAccountSummary, normalizeAccount, defaultAccount, sanitizeShots, live,
      COMMISSION_PER_LOT, MAX_SHOTS, ASSET_TYPES, EMOTIONS,
      SHOT_MAX_BYTES, dataUrlBytes, encodeCanvasUnderLimit
    });
  }
})();
