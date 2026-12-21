/* 个人工作台 · 资产模块
 * 由全能资产管家搬入：账户/持仓/合约/账本/日历/历程/待还/记账/定投/互转/快捷记一笔。
 * 数据形状与旧应用一致（state.modules.asset），旧 Gist/导出经 importLegacy 原样兼容。
 * 投资账户闲钱按旧站口径计入总资产/净资产（idleCash，cashInited 确认后以 balance 为准）；
 * 买入/卖出成交记到投资账户闲钱。同步与持久化由工作台外壳负责。
 */
(function(){
'use strict';
function byId(id){ return rootEl?rootEl.querySelector('[id="'+id+'"]'):null; }
function qsa(sel){ return rootEl?rootEl.querySelectorAll(sel):[]; }
function clone(o){ return o==null?o:JSON.parse(JSON.stringify(o)); }
function emptyData(){
  return {updatedAt:0, accounts:[], ledger:[], positions:[], history:[], transfers:[],
    dca:[], debts:[], rates:{USD:7.15,HKD:0.92,USDT:7.15,updatedAt:null,source:''},
    lastRefresh:null, gateFunding:[]};
}
var KNOWN_KEYS=['accounts','ledger','positions','history','transfers','dca','debts','rates','lastRefresh','gateFunding','goalTarget','mileLog','mileMarks','assetMonths','autoClose','quickAccId'];
function normalizeData(obj){
  var d=clone(obj)||{};
  var base=emptyData();
  ['accounts','ledger','positions','history','transfers','dca','debts','gateFunding'].forEach(function(k){
    if(!Array.isArray(d[k])) d[k]=[];
  });
  d.rates=Object.assign({}, base.rates, (d.rates&&typeof d.rates==='object')?d.rates:{});
  if(d.lastRefresh===undefined) d.lastRefresh=null;
  if(typeof d.updatedAt!=='number'||!isFinite(d.updatedAt)) d.updatedAt=0;
  return d;
}
function looksLikeData(o){
  return !!o && typeof o==='object' && !Array.isArray(o) &&
    KNOWN_KEYS.some(function(k){ return k in o; }) &&
    ['accounts','ledger','positions','history','transfers','dca','debts','gateFunding'].every(function(k){
      return o[k]===undefined || Array.isArray(o[k]);
    });
}
function parseMaybe(v){ if(typeof v==='string'){ try{ return JSON.parse(v); }catch(e){ return null; } } return v; }
function importLegacy(obj){
  var o=parseMaybe(obj);
  if(!o||typeof o!=='object') return null;
  if(o.modules && looksLikeData(o.modules.asset)) return normalizeData(o.modules.asset);
  var payload=null, updatedAt=null;
  if(o.data && typeof o.data==='object' && (o.app==='asset-manager' || 'allin_finance_v1' in o.data || 'invest_pnl_v3' in o.data || 'invest_pnl_v2' in o.data || 'wealth_assets_v2' in o.data || looksLikeData(o.data))){
    payload=o.data; updatedAt=(typeof o.updatedAt==='number')?o.updatedAt:null;
  } else if('allin_finance_v1' in o || 'invest_pnl_v3' in o || 'wealth_assets_v2' in o){
    payload=o; updatedAt=(typeof o.updatedAt==='number')?o.updatedAt:null;
  } else if(looksLikeData(o)){
    return normalizeData(o);
  } else return null;
  var main=parseMaybe(payload.allin_finance_v1);
  var d=looksLikeData(main)?clone(main):(looksLikeData(payload)?clone(payload):{});
  var old=parseMaybe(payload.invest_pnl_v3)||parseMaybe(payload.invest_pnl_v2);
  if(old && !(d.positions||[]).length){
    d.positions=(old.positions||[]).map(function(p){ return Object.assign({},p,{realizedPnl:p.realizedPnl||0}); });
    if(old.history) d.history=old.history;
    if(old.rates) d.rates=Object.assign({}, d.rates||{}, old.rates);
  }
  var w=parseMaybe(payload.wealth_assets_v2);
  if(w && !(d.accounts||[]).length){
    d.accounts=w.accounts||[];
    d.ledger=w.transactions||w.ledger||[];
  }
  if(!looksLikeData(d) && !old && !w) return null;
  var out=normalizeData(d);
  if(updatedAt!=null) out.updatedAt=updatedAt;
  return out;
}
/* 快捷记账纯逻辑（旧 quick.js 口径：分类、默认账户、按 qid 去重合并） */
var Quick=(function(){
  var CATS=['餐饮','交通','购物','日用','娱乐','住房','医疗','通讯','人情','其他'];
  var INCOME_CATS=['工资','奖金','理财','退款','其他收入'];
  function pad(n){ return String(n).padStart(2,'0'); }
  function todayStr(d){ d=d||new Date(); return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()); }
  function newId(){ var d=new Date(); return 'quick_'+d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())+'-'+pad(d.getHours())+pad(d.getMinutes())+pad(d.getSeconds())+'-'+Math.random().toString(36).slice(2,7); }
  function pickAccount(state,name){
    var accs=(state.accounts||[]).filter(function(x){ return !(x&&(x.type==='invest'||x.name==='投资账户'||x.type==='fx')); });
    if(name){
      var a=accs.find(function(x){ return x.name===name; })||accs.find(function(x){ return x.name&&(x.name.indexOf(name)>=0||name.indexOf(x.name)>=0); });
      if(a) return a;
    }
    if(state.quickAccId){ var d=accs.find(function(x){ return x.id===state.quickAccId; }); if(d) return d; }
    return accs[0]||null;
  }
  function merge(state,entries,now){
    state.ledger=state.ledger||[];
    var seen={}; state.ledger.forEach(function(t){ if(t&&t.qid) seen[t.qid]=1; });
    var added=[];
    (entries||[]).forEach(function(e,i){
      if(!e||!e.qid||seen[e.qid]) return;
      seen[e.qid]=1;
      var acc=pickAccount(state,e.account);
      if(acc){
        if(e.type==='expense') acc.balance=(+acc.balance||0)-e.amount;
        else if(e.type==='income') acc.balance=(+acc.balance||0)+e.amount;
      }
      var note=[e.category,e.note].filter(Boolean).join(' · ');
      var rec={id:(now||Date.now()).toString(36)+i+Math.random().toString(36).slice(2,6),type:e.type,amount:e.amount,
        accId:acc?acc.id:'',note:note,date:e.date||todayStr(),createdAt:(now||Date.now())+i,qid:e.qid,src:'quick'};
      state.ledger.unshift(rec); added.push(rec);
    });
    return added;
  }
  return {CATS:CATS,INCOME_CATS:INCOME_CATS,pickAccount:pickAccount,merge:merge,newId:newId,todayStr:todayStr};
})();
let S = emptyData();
let rootEl=null, ctxRef=null, lastSent='', mountedOnce=false;
let calY, calM, calSel = null;
let navChart = null;

const CRYPTO_MAP = {btc:'bitcoin',bitcoin:'bitcoin',eth:'ethereum',ethereum:'ethereum',sol:'solana',solana:'solana',bnb:'binancecoin',xrp:'ripple',doge:'dogecoin'};
const US_MAP = {apple:'AAPL',aapl:'AAPL',tesla:'TSLA',tsla:'TSLA',nvidia:'NVDA',nvda:'NVDA',microsoft:'MSFT',msft:'MSFT',amazon:'AMZN',amzn:'AMZN',google:'GOOGL',googl:'GOOGL',meta:'META',spy:'SPY',qqq:'QQQ',baba:'BABA',nio:'NIO'};
const STOCK_DB = [
  {c:'usAAPL',n:'苹果',t:'stock',cur:'USD'},{c:'usTSLA',n:'特斯拉',t:'stock',cur:'USD'},{c:'usNVDA',n:'英伟达',t:'stock',cur:'USD'},
  {c:'usMSFT',n:'微软',t:'stock',cur:'USD'},{c:'usBABA',n:'阿里巴巴',t:'stock',cur:'USD'},{c:'hk00700',n:'腾讯控股',t:'stock',cur:'HKD'},
  {c:'sh600519',n:'贵州茅台',t:'stock',cur:'CNY'},{c:'sz000858',n:'五粮液',t:'stock',cur:'CNY'},{c:'sh601899',n:'紫金矿业',t:'stock',cur:'CNY'},
  {c:'hk02026',n:'小马智行-W',t:'stock',cur:'HKD'},{c:'bitcoin',n:'比特币',t:'crypto',cur:'USD'},{c:'ethereum',n:'以太坊',t:'crypto',cur:'USD'},
  {c:'005273',n:'华商可转债债券A',t:'fund',cur:'CNY'},{c:'161725',n:'招商中证白酒',t:'fund',cur:'CNY'},{c:'110022',n:'易方达消费行业',t:'fund',cur:'CNY'}
];

function normalizeInPlace(){
  S = normalizeData(S);
  migrateTrades();
  (S.positions||[]).forEach(p=>{ if(p.currencyLock) return; const c=currencyForCode(p.symbol,p.type); if(c && p.currency!==c) p.currency=c; });
  migrateInvestCash();
  if(!Array.isArray(S.gateFunding)) S.gateFunding=[];
  gfMigrate();
}
/* 持仓交易记录：老数据（只有一次买入）自动变成第一条「底仓」记录，不删除任何字段 */
function ensureTrades(p){
  if(Array.isArray(p.trades)&&p.trades.length) return false;
  const d=p.createdAt?new Date(p.createdAt):new Date();
  let ds=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  if(p._tradeDate) ds=p._tradeDate;
  p.trades=[{id:uid(),side:'base',date:ds,qty:+p.qty||0,price:+p.cost||0,fee:0,ts:p.createdAt||Date.now()}];
  if(p.realizedBase==null) p.realizedBase=+p.realizedPnl||0;
  return true;
}
function migrateTrades(){ (S.positions||[]).forEach(p=>ensureTrades(p)); }
/** 按移动加权平均成本重算：数量、均价（含手续费）、已实现盈亏 */
function recalcPos(p){
  ensureTrades(p);
  const r=v=>Math.round(v*1e8)/1e8;
  const tr=p.trades.slice().sort((a,b)=>(a.side==='base'?-1:b.side==='base'?1:0)||String(a.date).localeCompare(String(b.date))||(a.ts||0)-(b.ts||0));
  let qty=0,ct=0,real=+p.realizedBase||0;
  for(const t of tr){
    const q=+t.qty||0, pr=+t.price||0, f=+t.fee||0;
    if(t.side==='sell'){ const avg=qty?ct/qty:0; const sq=Math.min(q,qty); t.pnl=r(sq*(pr-avg)-f); real+=t.pnl; ct-=avg*sq; qty=r(qty-sq); if(qty<=0){qty=0;ct=0;} }
    else { qty=r(qty+q); ct+=q*pr+f; }
  }
  p.trades=tr; p.qty=qty; p.cost=qty?r(ct/qty):(+p.cost||0); p.realizedPnl=r(real);
}
/* save() = 用户真实改动（刷 updatedAt 并上传）；
   save('cache') = 行情/汇率/自动派生，只存本机，绝不冒充改动覆盖另一台。 */
function save(kind,opts){
  if(!ctxRef || typeof ctxRef.setData!=='function') return;
  const payload=JSON.parse(JSON.stringify(S));
  const str=JSON.stringify(payload);
  if(str===lastSent) return;
  lastSent=str;
  ctxRef.setData(payload,{kind:kind==='cache'?'cache':'edit',allowEmpty:!!(opts&&opts.allowEmpty)});
}
function uid(){ return Date.now().toString(36)+Math.random().toString(36).slice(2,6); }
function today(){ const d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
function fmt(n,d=2){ if(n==null||isNaN(n)) return '--'; return Number(n).toLocaleString('zh-CN',{minimumFractionDigits:d,maximumFractionDigits:d}); }
function fmtP(n){ return n==null||isNaN(n)?'--':((n>=0?'+':'')+fmt(n)); }
function cssVar(n){ try{ return getComputedStyle(rootEl||document.documentElement).getPropertyValue(n).trim()||'#888'; }catch(e){ return '#888'; } }
function toast(m){ if(ctxRef && typeof ctxRef.toast==='function') ctxRef.toast(String(m)); }
function toCNY(a,c){ if(a==null||isNaN(a)) return 0; if(!c||c==='CNY') return a; return a*(S.rates[c]||1); }
function fromCNY(a,c){ if(a==null||isNaN(a)) return 0; if(!c||c==='CNY') return a; const r=S.rates[c]||1; return r?a/r:a; }
function convertAmt(amount, from, to){ const f=from||'CNY', t=to||'CNY'; if(f===t) return +amount||0; return fromCNY(toCNY(+amount||0, f), t); }
function roundMoney(n){ return Math.round((+n||0)*100)/100; }
function cents(n){ return Math.round((+n||0)*100); }
function money(n, cur){ const c=cur||'CNY'; const sym={CNY:'¥',USD:'$',HKD:'HK$',USDT:'USDT '}; return (sym[c]||(c+' '))+fmt(n); }
function esc(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
/* 弹窗打开期间后台刷新不得重渲染/关弹窗/丢表单：renderAll 延后到弹窗关闭后执行 */
let pendingRender=false;
function anyModalOpen(){
  return !!(rootEl && rootEl.querySelector && rootEl.querySelector('.modal-ov.show,.q-ov.show'));
}
function closeM(id){
  byId(id).classList.remove('show');
  if(pendingRender && !anyModalOpen()){ pendingRender=false; renderAll(); }
}
function openM(id){ byId(id).classList.add('show'); }

function normSym(raw,type){
  if(!raw) return '';
  let s=String(raw).trim(); const L=s.toLowerCase();
  if(type==='crypto') return CRYPTO_MAP[L]||L;
  if(type==='fund'){ return s.replace(/^(sz|sh)/i,'').replace(/\D/g,'').slice(0,6); }
  if(/^(sh|sz|bj|hk|us)/i.test(s)) return s.replace(/^US/i,'us').replace(/^HK/i,'hk').replace(/^SH/i,'sh').replace(/^SZ/i,'sz');
  if(/^\d{6}$/.test(s)){
    if(s[0]==='8'||s[0]==='4'||s.startsWith('92')) return 'bj'+s;
    return (s[0]==='6'||s[0]==='5'||s[0]==='9')?'sh'+s:'sz'+s;
  }
  if(/^\d{1,5}$/.test(s)) return 'hk'+s.padStart(5,'0');
  if(US_MAP[L]) return 'us'+US_MAP[L];
  if(/^[A-Za-z]{1,5}$/.test(s)) return 'us'+s.toUpperCase();
  return s;
}
/** 币种自动识别：用户不用选，按代码的市场定。基金→人民币；加密→美元；
 *  股票：美股（us 前缀或裸字母代码）→美元，港股（hk 前缀或 4–5 位数字）→港币，
 *  A 股（sh/sz/bj 前缀或 6 位数字）→人民币；“其他”类型无法识别，返回 '' 表示手动选。 */
function currencyForCode(raw,type){
  if(type==='fund') return 'CNY';
  if(type==='crypto') return 'USD';
  if(type==='other') return '';
  const code=normSym(raw,'stock');
  if(/^us/i.test(code)) return 'USD';
  if(/^hk/i.test(code)) return 'HKD';
  return 'CNY';
}
const CRYPTO_ALIAS={
  btc:'bitcoin',bitcoin:'bitcoin','比特币':'bitcoin',
  eth:'ethereum',ethereum:'ethereum','以太坊':'ethereum','以太币':'ethereum',
  sol:'solana',solana:'solana','索拉纳':'solana',
  doge:'dogecoin',dogecoin:'dogecoin','狗狗币':'dogecoin',
  usdt:'usdt',tether:'usdt','泰达币':'usdt',
  usdc:'usdc',
  bnb:'binancecoin',binancecoin:'binancecoin','币安币':'binancecoin',
  xrp:'ripple',ripple:'ripple','瑞波币':'ripple',
  ada:'ada',cardano:'ada',
  dot:'dot',polkadot:'dot',
  avax:'avax',avalanche:'avax',
  link:'link',chainlink:'link',
  ltc:'ltc',litecoin:'ltc','莱特币':'ltc',
  atom:'atom',
  uni:'uni',uniswap:'uni',
  shib:'shib','柴犬币':'shib',
  trx:'trx',tron:'trx',
  ton:'ton',
  near:'near',
  apt:'apt',aptos:'apt',
  arb:'arb',
  op:'op',optimism:'op',
  fil:'fil',filecoin:'fil',
  dai:'dai',
  pepe:'pepe',
  sui:'sui',
  wbtc:'wbtc'
};
const CRYPTO_NAME={bitcoin:'比特币',ethereum:'以太坊',solana:'Solana',dogecoin:'狗狗币',usdt:'USDT',usdc:'USDC',binancecoin:'BNB',ripple:'XRP'};
const TYPE_L={stock:'股票',fund:'基金',crypto:'虚拟货币',other:'其他',fx:'外汇交易',perp:'合约'};
function typeLabel(t){ return TYPE_L[t]||t||''; }
function isCnFundCode(code){ return /^(15|16)\d{4}$/.test(code)||/^(50|51|52|56|58)\d{4}$/.test(code); }
function onlyDigits(s){ return String(s||'').replace(/\D/g,''); }

function classifyLocal(raw){
  const s=String(raw||'').trim();
  if(!s) return null;
  const L=s.toLowerCase();
  const cid=CRYPTO_ALIAS[L]||CRYPTO_ALIAS[s];
  if(cid) return {type:'crypto',currency:'USD',symbol:cid,name:CRYPTO_NAME[cid]||String(cid).toUpperCase(),confidence:'high',locked:true};
  const pref=s.match(/^(us|hk|sh|sz|bj)[\s:_-]?([A-Za-z0-9.]+)$/i);
  if(pref){
    const mkt=pref[1].toLowerCase(), rest=pref[2];
    if(mkt==='us'){
      const base=rest.split('.')[0].replace(/[^a-zA-Z0-9]/g,'').toUpperCase();
      return {type:'stock',currency:'USD',symbol:'us'+base,confidence:'high',locked:true};
    }
    if(mkt==='hk'){
      const d=onlyDigits(rest);
      return {type:'stock',currency:'HKD',symbol:'hk'+d.padStart(5,'0'),confidence:'high',locked:true};
    }
    const d=onlyDigits(rest);
    if(isCnFundCode(d)) return {type:'fund',currency:'CNY',symbol:d,confidence:'high',locked:true};
    return {type:'stock',currency:'CNY',symbol:mkt+d,confidence:'high',locked:true};
  }
  const db=STOCK_DB.find(x=>x.c.toLowerCase()===L||x.n===s);
  if(db){
    const symbol=db.t==='fund'?onlyDigits(db.c).slice(0,6):db.c;
    return {type:db.t,currency:db.cur||currencyForCode(symbol,db.t)||'CNY',symbol:symbol,name:db.n,confidence:'high',locked:true};
  }
  if(US_MAP[L]) return {type:'stock',currency:'USD',symbol:'us'+US_MAP[L],confidence:'high',locked:true};
  if(/^\d{1,5}$/.test(s)) return {type:'stock',currency:'HKD',symbol:'hk'+s.padStart(5,'0'),confidence:'high',locked:true};
  return null;
}
function fallbackGuess(q){
  if(/^\d{6}$/.test(q)){
    if(isCnFundCode(q)) return {type:'fund',currency:'CNY',symbol:q,confidence:'low'};
    return {type:'stock',currency:'CNY',symbol:normSym(q,'stock'),confidence:'low'};
  }
  if(/^\d{1,5}$/.test(q)) return {type:'stock',currency:'HKD',symbol:'hk'+q.padStart(5,'0'),confidence:'low'};
  if(/^[A-Za-z]{1,5}$/.test(q)) return {type:'stock',currency:'USD',symbol:'us'+q.toUpperCase(),confidence:'low'};
  if(q) return {type:'other',currency:'CNY',symbol:q,confidence:'low'};
  return null;
}
function parseHint(raw){
  if(raw==null) return [];
  const s=String(raw).trim();
  if(!s||s==='N'||s.indexOf('~')<0) return [];
  return s.split('^').map(row=>{
    const p=row.split('~');
    if(p.length<5||!p[1]) return null;
    return {mkt:String(p[0]||'').toLowerCase(),code:p[1],name:p[2]||'',py:p[3]||'',kind:String(p[4]||'').toUpperCase()};
  }).filter(Boolean);
}
let sugChain=Promise.resolve();
function fetchSuggest(q){
  const run=()=>new Promise((resolve,reject)=>{
    const s=document.createElement('script');
    let done=false;
    const timer=setTimeout(()=>finish(()=>reject(new Error('超时'))),6000);
    function finish(fn){ if(done) return; done=true; clearTimeout(timer); try{s.remove();}catch(e){} fn(); }
    s.onload=()=>finish(()=>{
      const raw=window.v_hint;
      try{ delete window.v_hint; }catch(e){ window.v_hint=undefined; }
      resolve(parseHint(raw));
    });
    s.onerror=()=>finish(()=>reject(new Error('加载失败')));
    s.src='https://smartbox.gtimg.cn/s3/?v=2&q='+encodeURIComponent(q)+'&t=all&_='+Date.now();
    document.head.appendChild(s);
  });
  const job=sugChain.then(run,run);
  sugChain=job.then(()=>{},()=>{});
  return job;
}
function kindFamily(kind){
  const k=String(kind||'').toUpperCase();
  if(k.indexOf('ZS')>=0) return 'index';
  if(k.indexOf('QZ')>=0) return 'warrant';
  if(/ETF|LOF|KJ|QDII|FOF|REIT|FJ/.test(k)) return 'fund';
  if(k.indexOf('GP')>=0) return 'stock';
  return 'other';
}
function mapHit(h){
  const fam=kindFamily(h.kind);
  if(fam==='index'||fam==='warrant') return null;
  const mkt=h.mkt, code=h.code||'';
  if(mkt==='us'){
    const base=code.split('.')[0].replace(/[^a-z0-9]/gi,'').toUpperCase();
    if(!base) return null;
    return {type:'stock',currency:'USD',symbol:'us'+base,name:h.name,mkt,code,kind:h.kind,fam:'stock'};
  }
  if(mkt==='hk'){
    const d=onlyDigits(code);
    if(!d) return null;
    return {type:'stock',currency:'HKD',symbol:'hk'+d.padStart(5,'0'),name:h.name,mkt,code,kind:h.kind,fam:'stock'};
  }
  const d=onlyDigits(code).slice(0,6);
  if((mkt==='jj'||fam==='fund')&&d.length===6) return {type:'fund',currency:'CNY',symbol:d,name:h.name,mkt,code,kind:h.kind,fam:'fund'};
  if((mkt==='sh'||mkt==='sz'||mkt==='bj')&&d){
    if(fam==='fund'||isCnFundCode(d)) return {type:'fund',currency:'CNY',symbol:d,name:h.name,mkt,code,kind:h.kind,fam:'fund'};
    return {type:'stock',currency:'CNY',symbol:mkt+d,name:h.name,mkt,code,kind:h.kind,fam:'stock'};
  }
  return null;
}
function scoreMapped(m,q){
  const ql=q.trim().toLowerCase();
  const qd=onlyDigits(q);
  let s=0;
  const codeRaw=String(m.code||'').toLowerCase();
  const codeBase=codeRaw.split('.')[0];
  if(codeBase===ql||codeRaw===ql) s+=120;
  if(m.symbol.toLowerCase()===ql) s+=80;
  if(qd && onlyDigits(m.symbol).replace(/^0+/,'')===qd.replace(/^0+/,'')) s+=70;
  if((m.name||'')===q.trim()) s+=110;
  if(ql.length>=2 && String(m.name||'').toLowerCase().indexOf(ql)>=0) s+=36;
  if(/2倍|做空|做多|杠杆|反向/.test(m.name||'')) s-=28;
  if(/adr/i.test(m.name||'')) s-=12;
  if(m.mkt==='hk' && /^8\d{4}$/.test(String(m.code||''))) s-=18;
  return s;
}
function pickSuggest(q,hits){
  const mapped=(hits||[]).map(mapHit).filter(Boolean);
  if(!mapped.length) return null;
  mapped.forEach(m=>{ m.score=scoreMapped(m,q); });
  if(/^\d{6}$/.test(q)){
    const exact=mapped.filter(m=>onlyDigits(m.code)===q||onlyDigits(m.symbol)===q);
    if(!exact.length) return null;
    const stock=exact.find(m=>m.type==='stock');
    const fund=exact.find(m=>m.type==='fund');
    if(stock&&fund&&!isCnFundCode(q)){
      return {type:'stock',currency:'CNY',symbol:stock.symbol,name:stock.name,confidence:'ambiguous',alt:{type:'fund',name:fund.name,symbol:fund.symbol,currency:'CNY'}};
    }
    const top=(fund&&(isCnFundCode(q)||!stock))?fund:(stock||fund||exact[0]);
    return {type:top.type,currency:top.currency,symbol:top.symbol,name:top.name,confidence:'high'};
  }
  mapped.sort((a,b)=>b.score-a.score);
  const top=mapped[0];
  if(!top||top.score<28) return null;
  if(/^[A-Za-z]{1,6}$/.test(q)){
    const tight=mapped.find(m=>String(m.code||'').split('.')[0].replace(/[^a-z0-9]/gi,'').toLowerCase()===q.toLowerCase());
    if(!tight) return null;
    return {type:tight.type,currency:tight.currency,symbol:tight.symbol,name:tight.name,confidence:'high'};
  }
  const alt=mapped.find(m=>m!==top&&m.type!==top.type&&m.score>=Math.max(60,top.score-15));
  return {type:top.type,currency:top.currency,symbol:top.symbol,name:top.name,confidence:alt?'ambiguous':'high',alt:alt?{type:alt.type,name:alt.name,symbol:alt.symbol,currency:alt.currency}:null};
}
async function probeCrypto(sym){
  const ctrl=new AbortController();
  const timer=setTimeout(()=>ctrl.abort(),4000);
  try{
    const res=await fetch('https://api.coinbase.com/v2/prices/'+encodeURIComponent(sym)+'-USD/spot',{cache:'no-store',signal:ctrl.signal});
    if(!res.ok) return false;
    const d=await res.json();
    return parseFloat(d.data&&d.data.amount)>0;
  }catch(e){ return false; }
  finally{ clearTimeout(timer); }
}
async function confirmSix(code){
  const mkts=[];
  if(/^6|^5|^9/.test(code)) mkts.push('sh');
  else if(/^8|^4|^92/.test(code)) mkts.push('bj');
  else mkts.push('sz');
  if(isCnFundCode(code) && mkts.indexOf(code[0]==='5'?'sh':'sz')<0) mkts.push(code[0]==='5'?'sh':'sz');
  const stockTry=(async()=>{
    for(const m of mkts){
      try{ const q=await fetchTencent(m+code); if(q&&q.price>0&&q.name) return {mkt:m,name:q.name}; }catch(e){}
    }
    return null;
  })();
  const fundTry=fetchFund(code).catch(()=>null);
  const [stock,fund]=await Promise.all([stockTry,fundTry]);
  const fundOk=fund&&fund.name;
  if(fundOk&&!stock) return {type:'fund',currency:'CNY',symbol:code,name:fund.name,confidence:'high'};
  if(stock&&!fundOk) return {type:'stock',currency:'CNY',symbol:stock.mkt+code,name:stock.name,confidence:'high'};
  if(fundOk&&stock){
    if(isCnFundCode(code)||/ETF|LOF|基金/.test(stock.name)) return {type:'fund',currency:'CNY',symbol:code,name:fund.name||stock.name,confidence:'high'};
    return {type:'stock',currency:'CNY',symbol:stock.mkt+code,name:stock.name,confidence:'ambiguous',alt:{type:'fund',name:fund.name,symbol:code,currency:'CNY'}};
  }
  return null;
}
async function confirmAsset(raw){
  const local=classifyLocal(raw);
  const q=String(raw||'').trim();
  if(!q) return null;
  if(local&&local.locked&&local.type==='crypto') return local;
  if(local&&local.locked&&local.currency==='HKD'){
    try{
      const hits=await fetchSuggest(q);
      const want=local.symbol.replace(/^hk/i,'');
      const hk=hits.find(h=>h.mkt==='hk'&&onlyDigits(h.code).padStart(5,'0')===want);
      if(hk&&hk.name) return Object.assign({},local,{name:hk.name});
    }catch(e){}
    return local;
  }
  if(local&&local.locked){
    if(local.name) return local;
    try{
      const hits=await fetchSuggest(q);
      const picked=pickSuggest(q,hits);
      if(picked&&picked.name&&picked.type===local.type) return Object.assign({},local,{name:picked.name});
    }catch(e){}
    return local;
  }
  let hits=[];
  try{ hits=await fetchSuggest(q); }catch(e){}
  const picked=pickSuggest(q,hits);
  if(picked) return picked;
  if(/^\d{6}$/.test(q)){
    const six=await confirmSix(q);
    if(six) return six;
  }
  if(/^[A-Za-z]{2,10}$/.test(q)){
    const sym=q.toUpperCase();
    if(await probeCrypto(sym)){
      const id=CRYPTO_ALIAS[sym.toLowerCase()]||sym.toLowerCase();
      return {type:'crypto',currency:'USD',symbol:id,name:CRYPTO_NAME[id]||sym,confidence:'high'};
    }
  }
  return fallbackGuess(q);
}

let detTimer=null, detSeq=0, detManual=false, curManual=false, nameAuto=true, currentDet=null, posOrigSymbol='';
function symSearch(q){
  const box=byId('symSug'); if(!box) return;
  const k=(q||'').toLowerCase();
  const list=!k?[]:STOCK_DB.filter(x=>x.n.includes(q)||x.c.toLowerCase().includes(k)).slice(0,8);
  if(!list.length){ box.style.display='none'; return; }
  box.innerHTML=list.map(x=>`<button type="button" class="sug" onmousedown="WBAssetAct.pickSym('${x.c}','${esc(x.n)}','${x.t}','${x.cur}')">${esc(x.n)} <em>${esc(x.c)}</em></button>`).join('');
  box.style.display='block';
}
function pickSym(c,n,t,cur){
  detManual=true; nameAuto=false; curManual=false;
  byId('pSymbol').value=c;
  byId('pName').value=n;
  byId('pType').value=t;
  const currency=cur||currencyForCode(c,t)||'CNY';
  const curEl=byId('pCur'); if(curEl) curEl.value=currency;
  currentDet={type:t,currency:currency,symbol:c,name:n,confidence:'high'};
  const sug=byId('symSug'); if(sug) sug.style.display='none';
  paintChip(currentDet);
  syncCutoffUI();
}
function onSymbolInput(v){
  symSearch(v);
  const id=byId('posId').value;
  if(id && v===posOrigSymbol){
    const p=S.positions.find(x=>x.id===id);
    detManual=true; curManual=!!(p&&p.currencyLock); currentDet=null;
    if(p){
      byId('pType').value=p.type||'stock';
      ensureCurOption(p.currency||currencyForCode(p.symbol,p.type)||'CNY');
      paintChip({type:p.type,currency:p.currency,name:byId('pName').value||p.name,confidence:'saved'});
      syncCutoffUI();
    }
    return;
  }
  detManual=false; curManual=false;
  clearTimeout(detTimer);
  detTimer=setTimeout(()=>runDetect(v),360);
}
function runDetect(v){
  const seq=++detSeq;
  const local=classifyLocal(v);
  if(!String(v||'').trim()){ currentDet=null; paintChip(null); return; }
  if(local&&local.locked&&local.name) applyDetect(local); else paintChip({pending:true});
  confirmAsset(v).then(d=>{ if(seq!==detSeq||detManual) return; if(d) applyDetect(d); }).catch(()=>{});
}
function applyDetect(d){
  currentDet=d;
  if(d.type){ const t=byId('pType'); if(t) t.value=d.type; }
  if(d.currency&&!curManual){ const c=byId('pCur'); if(c) c.value=d.currency; }
  if(d.name&&nameAuto){ const n=byId('pName'); if(n) n.value=d.name; }
  const sug=byId('symSug'); if(sug) sug.style.display='none';
  paintChip(d);
  syncCutoffUI();
}
function paintChip(d){
  const text=byId('pDetectText'), dot=byId('pDetDot');
  if(!text||!dot) return;
  dot.className='det-dot';
  if(!d){ text.textContent='输入代码或名称后自动识别类型和币种'; return; }
  if(d.pending){ dot.classList.add('wait'); text.textContent='正在识别类型和币种…'; return; }
  const lab=typeLabel(d.type), cur=d.currency||'';
  let msg=(d.confidence==='saved'?'已保存 · ':'识别为 ')+lab+(cur?' · '+cur:'');
  if(d.name) msg+=' · '+d.name;
  if(d.confidence==='low'){ msg='未能确认，暂按 '+lab+(cur?' · '+cur:'')+'，可点修改'; dot.classList.add('warn'); }
  else if(d.confidence==='ambiguous'&&d.alt){ msg+='。也可能是'+typeLabel(d.alt.type)+'「'+(d.alt.name||d.alt.symbol)+'」'; dot.classList.add('warn'); }
  else dot.classList.add('ok');
  text.textContent=msg;
}
function toggleManual(){
  const box=byId('pManual'); if(!box) return;
  box.style.display=box.style.display==='none'?'block':'none';
}
function onManualType(){
  detManual=true;
  const type=byId('pType').value;
  if(!curManual){
    const c=currencyForCode(byId('pSymbol').value,type);
    if(c) byId('pCur').value=c;
  }
  currentDet=null;
  paintChip({type:type,currency:byId('pCur').value,confidence:'saved'});
  syncCutoffUI();
}
function onManualCur(){
  detManual=true; curManual=true;
  paintChip({type:byId('pType').value,currency:byId('pCur').value,confidence:'saved'});
}
function resetDetect(){
  detManual=false; curManual=false; nameAuto=true; currentDet=null; posOrigSymbol='';
  detSeq++;
  const box=byId('pManual'); if(box) box.style.display='none';
  const sug=byId('symSug'); if(sug) sug.style.display='none';
  paintChip(null);
}

const MILESTONES=[
  {v:100,l:'100'},{v:500,l:'500'},{v:1000,l:'1k'},{v:5000,l:'5k'},
  {v:10000,l:'1w'},{v:100000,l:'10w'},{v:1000000,l:'100w'},
  {v:10000000,l:'1000w'},{v:100000000,l:'1亿'}
];
function ymdParts(ds){ const p=String(ds||'').split('-'); return {y:+p[0]||0,m:+p[1]||1,d:+p[2]||1}; }
function weekDayName(ds){ const x=ymdParts(ds); return ['周日','周一','周二','周三','周四','周五','周六'][new Date(x.y,x.m-1,x.d).getDay()]||''; }
function shortMD(ds){ const x=ymdParts(ds); return x.m+'-'+x.d; }
function weekBounds(ds){
  const x=ymdParts(ds), dt=new Date(x.y,x.m-1,x.d);
  const mon=new Date(dt); mon.setDate(dt.getDate()-((dt.getDay()+6)%7));
  const sun=new Date(mon); sun.setDate(mon.getDate()+6);
  const f=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  return {start:f(mon),end:f(sun),label:shortMD(f(mon))+' ~ '+shortMD(f(sun))};
}
function fmtSignedYuan(n){ const sign=n<0?'-':'+'; return sign+'¥'+fmt(Math.abs(+n||0)); }
function goalTargetOf(cum){
  if(S.goalTarget!=null && +S.goalTarget>0) return {value:+S.goalTarget,auto:false};
  const n=MILESTONES.find(m=>m.v>cum);
  return {value:n?n.v:MILESTONES[MILESTONES.length-1].v,auto:true};
}
/** 历程：每天记一次目标口径累计收益（持仓浮动+已实现+合约已平仓，不含外汇），当日随行情更新、次日冻结。 */
function captureMileLog(cum){
  if(!isFinite(+cum)) return;
  if(!Array.isArray(S.mileLog)) S.mileLog=[];
  if(!Array.isArray(S.mileMarks)) S.mileMarks=[{tier:500,first:'2026-10-10',source:'user'}];
  const d=today(), v=roundMoney(+cum);
  const last=S.mileLog[S.mileLog.length-1];
  if(last&&last.date===d){ if(Math.abs((+last.cum||0)-v)>0.005){ last.cum=v; save('cache'); } return; }
  if(last&&last.date>d) return;
  S.mileLog.push({date:d,cum:v});
  if(S.mileLog.length>1200) S.mileLog=S.mileLog.slice(-1200);
  save('cache');
}
function mileStats(){
  const log=(Array.isArray(S.mileLog)?S.mileLog.slice():[]).sort((a,b)=>String(a.date).localeCompare(String(b.date)));
  const marks={}; (Array.isArray(S.mileMarks)?S.mileMarks:[]).forEach(m=>{ if(m&&isFinite(+m.tier)&&m.first) marks[+m.tier]=String(m.first); });
  const cur=log.length?+log[log.length-1].cum||0:null;
  return MILESTONES.map(m=>{
    let first=marks[m.v]||null, last=null, dips=0, above=false;
    for(const e of log){
      const ok=(+e.cum||0)>=m.v;
      if(ok){ if(!first||String(e.date)<first) first=String(e.date); last=String(e.date); }
      if(above&&!ok) dips++;
      above=ok;
    }
    return {v:m.v,l:m.l,first,last,dips,reached:!!first,current:cur!=null&&cur>=m.v};
  });
}
function firstTradeDate(){
  let d=null;
  const take=s=>{ if(s&&(!d||String(s)<d)) d=String(s); };
  (S.positions||[]).forEach(p=>{(p.trades||[]).forEach(t=>take(t&&t.date));});
  (S.gateFunding||[]).forEach(x=>{
    if(!x) return;
    if(x.kind==='close') take(x.date);
    if(x.kind==='leg') (x.changes||[]).forEach(c=>{ if(c&&c.t) take(gfShDate(c.t)); });
  });
  return d;
}
function renderMile(cum){
  const box=byId('mileBox'); if(!box) return;
  const d0=firstTradeDate();
  const top=byId('mileTop');
  if(top){
    if(!d0) top.innerHTML='<div class="goal-sub">暂无交易记录</div>';
    else{
      const days=Math.max(1,Math.round((Date.parse(today()+'T00:00:00')-Date.parse(d0+'T00:00:00'))/86400000)+1);
      top.innerHTML=`<div class="item"><div class="item-top"><div class="item-name">入市天数</div><div class="item-pnl">第 ${days} 天</div></div><div class="hint">首笔交易 ${d0}</div></div>`;
    }
  }
  box.innerHTML=mileStats().map(r=>{
    let st, cls, hint;
    if(!r.reached){ st='未达成'; cls=''; hint='还没到 · 当前累计 '+fmtSignedYuan(cum); }
    else if(r.current){ st='已达成'; cls='up'; hint='首次 '+r.first+(r.last?' · 最近 '+r.last:'')+(r.dips?' · 回撤 '+r.dips+' 次':''); }
    else{ st='回撤中'; cls='down'; hint='首次 '+r.first+(r.last?' · 上次达到 '+r.last:' · 尚未在记录中再次达到')+(r.dips?' · 回撤 '+r.dips+' 次':''); }
    return `<div class="item"><div class="item-top"><div class="item-name">¥${r.l}</div><div class="item-pnl ${cls}">${st}</div></div><div class="hint">${hint}</div></div>`;
  }).join('');
  const foot=byId('mileFoot');
  if(foot){
    const log=Array.isArray(S.mileLog)?S.mileLog:[];
    foot.textContent='';
  }
}
function renderGoal(){
  const ring=byId('goalRing'); if(!ring) return;
  const cum=investValue().cum+gfCumCNY();
  captureMileLog(cum);
  const tgt=goalTargetOf(cum);
  const pct=tgt.value>0?Math.max(0,Math.min(100,cum<=0?0:cum/tgt.value*100)):0;
  const shown=Math.round(pct);
  const gap=tgt.value-cum;
  const r=46, circ=2*Math.PI*r, off=circ*(1-pct/100);
  ring.innerHTML=`<svg class="ring" viewBox="0 0 120 120" aria-hidden="true">
    <circle class="track" cx="60" cy="60" r="${r}" fill="none" stroke-width="10"></circle>
    <circle class="val" cx="60" cy="60" r="${r}" fill="none" stroke-width="10" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}" transform="rotate(-90 60 60)"></circle>
    <text class="b" x="60" y="58" text-anchor="middle" font-size="22">${shown}%</text>
    <text class="s" x="60" y="76" text-anchor="middle" font-size="11">${shown>=100?'已达成':'进行中'}</text>
  </svg>`;
  const amtEl=byId('goalAmt');
  if(amtEl) amtEl.textContent='¥'+(Math.abs(tgt.value-Math.round(tgt.value))<1e-6?fmt(tgt.value,0):fmt(tgt.value));
  const achieved=MILESTONES.filter(m=>cum>=m.v).length;
  const sub=byId('goalSub');
  if(sub) sub.textContent='当前 '+fmtSignedYuan(cum)+' · '+(gap<=0?'已达成目标':'还差 ¥'+fmt(Math.max(0,gap)))+' · 里程碑已达成 '+achieved+' 档';
  const tier=byId('goalTier'); if(tier) tier.textContent=MILESTONES.length+' 档里程碑';
  const ms=byId('goalMs');
  if(ms) ms.innerHTML=MILESTONES.map(m=>{
    const ok=cum>=m.v, isTgt=Math.abs(m.v-tgt.value)<1e-6;
    return `<button type="button" class="${ok?'ok':''}${isTgt?' tgt':''}" onclick="WBAssetAct.setGoalAmount(${m.v})">${m.l}${ok?' ✓':''}</button>`;
  }).join('');
  const autoBtn=byId('goalAuto'); if(autoBtn) autoBtn.classList.toggle('on',tgt.auto);
  renderWeek(cum);
  renderMile(cum);
}
function setGoalAmount(v){ S.goalTarget=+v; save(); renderGoal(); }
function setGoalAuto(){ S.goalTarget=null; const input=byId('goalInput'); if(input) input.value=''; save(); renderGoal(); }
function setGoalCustom(){
  const v=+byId('goalInput').value;
  if(!(v>0)) return toast('请填写大于 0 的目标金额');
  S.goalTarget=v; save(); renderGoal(); toast('收益目标已更新');
}
function renderWeek(){
  const box=byId('weekBox'); if(!box) return;
  const range=weekBounds(today());
  const lab=byId('weekRange'); if(lab) lab.textContent=range.label;
  const days=(S.history||[]).filter(h=>h&&h.date>=range.start&&h.date<=range.end);
  let pnl=0; const by={};
  days.forEach(h=>{
    pnl+=+h.totalPnl||0;
    (h.details||[]).forEach(d=>{ const k=d.name||d.symbol||'—'; by[k]=(by[k]||0)+(+d.dayPnl||0); });
  });
  if(!days.some(h=>h.date===today())){
    (S.positions||[]).forEach(p=>{
      const c=calcPos(p);
      if(c.dayPnlCNY==null) return;
      pnl+=c.dayPnlCNY;
      const k=p.name||p.symbol||'—';
      by[k]=(by[k]||0)+c.dayPnlCNY;
    });
  }
  let best='—', bestV=-Infinity, any=false;
  Object.keys(by).forEach(k=>{ any=true; if(by[k]>bestV){ bestV=by[k]; best=k; } });
  const fxm=fxDayMap();
  Object.keys(fxm).forEach(d=>{ if(d>=range.start&&d<=range.end){ pnl+=fxm[d]; any=true; if(fxm[d]>bestV){ bestV=fxm[d]; best='外汇'; } } });
  gfCloses().forEach(c=>{
    if(!c||c.pnlCNY==null||c.date<range.start||c.date>range.end) return;
    pnl+=+c.pnlCNY; any=true;
    const k=(c.contract||'合约')+' 平仓';
    by[k]=(by[k]||0)+(+c.pnlCNY);
    if(+c.pnlCNY>bestV){ bestV=+c.pnlCNY; best=k; }
  });
  if(!any) best='—';
  let n=0;
  (S.positions||[]).forEach(p=>{(p.trades||[]).forEach(t=>{ if(t.date>=range.start&&t.date<=range.end) n++; });});
  const cls=pnl>0?'up':(pnl<0?'down':'');
  box.innerHTML=moneyCard({
    k:'本周盈亏', main:fmtSignedYuan(pnl), mainCls:cls, bar:'',
    pair:[{l:'最佳标的',v:esc(best),cls:'name'},{l:'交易笔数',v:n+' 笔'}]
  });
}
function renderAlloc(){
  const bar=byId('allocBar'), rows=byId('allocRows');
  if(!bar||!rows) return;
  const hasFx=fxAccounts().length>0;
  const spec=[['stock','股票','var(--c-stock)'],['fund','基金','var(--c-fund)'],['crypto','虚拟货币','var(--c-crypto)'],['cash','现金','var(--c-cash)']].concat(hasFx?[['fx','外汇交易','var(--c-fx)']]:[]).concat([['other','其他','var(--c-other)']]);
  const sums={stock:0,fund:0,crypto:0,cash:0,fx:0,other:0};
  const counts={stock:0,fund:0,crypto:0,other:0}, pnl={stock:0,fund:0,crypto:0,other:0};
  (S.positions||[]).forEach(p=>{
    if((+p.qty||0)<=1e-10) return;
    const c=calcPos(p);
    const v=c.valueCNY!=null?c.valueCNY:(+c.costCNY||0);
    const k=sums[p.type]!=null?p.type:'other';
    sums[k]+=v;
    if(counts[k]!=null){ counts[k]++; pnl[k]+=c.cumulativeCNY||0; }
  });
  sums.cash=investAccounts().reduce((s,a)=>s+idleCNY(a),0);
  sums.fx=assetTotals().fx;
  const total=spec.reduce((s,x)=>s+sums[x[0]],0);
  bar.innerHTML=total>0?spec.map(x=>{ const w=sums[x[0]]/total*100; return w>0?`<i style="width:${w}%;background:${x[2]}"></i>`:''; }).join(''):'';
  rows.innerHTML=spec.map(x=>{
    const v=sums[x[0]], pct=total>0?v/total*100:0;
    const sub=x[0]==='cash'?investAccounts().length+' 个投资账户':(x[0]==='fx'?fxAccounts().length+' 个外汇账户':counts[x[0]]+' 只 · 持仓收益 <span class="'+(pnl[x[0]]>=0?'up':'down')+'">'+fmtP(pnl[x[0]])+'</span>');
    return `<div class="alloc-row"><span class="chip" style="background:${x[2]}">${x[1].charAt(0)}</span><div class="alloc-main"><div class="alloc-top"><div class="alloc-l"><div class="nm">${x[1]}</div><div class="alloc-sub">${sub}</div></div><div class="alloc-r"><span class="amt">¥${fmt(v)}</span><span class="chev">›</span></div></div><div class="alloc-track"><span class="track-lab">占总持仓</span><span class="track"><i style="width:${pct}%"></i></span><span class="pct">${fmt(pct,1)}%</span></div></div></div>`;
  }).join('');
}

let bookFilter='all', bookExpanded=false;
function setBookFilter(f){ bookFilter=f; bookExpanded=false; renderBook(); }
function toggleBookExpand(){ bookExpanded=!bookExpanded; renderBook(); }
function accNameById(id){ const a=(S.accounts||[]).find(x=>x.id===id); return a?a.name:'已删除账户'; }
function fmtQtyShort(n){ const x=+n||0; if(!isFinite(x)) return '--'; if(Math.abs(x-Math.round(x))<1e-8) return fmt(x,0); return String(Math.round(x*10000)/10000); }
function unitOf(p){ return p&&p.type==='fund'?'份':(p&&p.type==='crypto'?'个':'股'); }
function buildBookEvents(){
  const ev=[];
  const trail=assetTrail();
  (S.positions||[]).forEach(p=>{
    ensureTrades(p);
    const tr=p.trades.slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))||((a.ts||0)-(b.ts||0)));
    let qty=0;
    tr.forEach(t=>{
      const q=+t.qty||0, price=+t.price||0, fee=+t.fee||0, date=t.date||'';
      if(!date) return;
      if(t.side==='sell'){
        const clears=q>=qty-1e-8;
        qty=Math.max(0,qty-q);
        ev.push({date,sort:t.ts||0,filter:'sell',tag:clears?'清仓':'减仓',tagCls:'sell',dot:'sell',
          title:(clears?'清仓 ':'减仓 ')+(p.name||p.symbol||'')+' '+fmtQtyShort(q)+unitOf(p),
          sub:'@ '+fmt(price,4)+(fee?(' · 费 '+fmt(fee)):'')+(t.note?(' · '+t.note):''),
          amount:toCNY(q*price-fee,p.currency),tone:'cash',asset:trail['tr:'+p.id+':'+t.id]});
      }else{
        qty+=q;
        const isDca=String(t.note||'').indexOf('定投')>=0, isBase=t.side==='base';
        ev.push({date,sort:t.ts||(isBase?1:0),filter:isDca?'dca':'buy',tag:isDca?'定投':(isBase?'建仓':'加仓'),tagCls:isDca?'dca':'buy',dot:isDca?'dca':'buy',
          title:(isDca?'定投 ':(isBase?'建仓 ':'加仓 '))+(p.name||p.symbol||'')+' '+fmtQtyShort(q)+unitOf(p),
          sub:'@ '+fmt(price,4)+(fee?(' · 费 '+fmt(fee)):'')+(t.note&&!isDca?(' · '+t.note):''),
          amount:-toCNY(q*price+fee,p.currency),tone:'cash',asset:trail['tr:'+p.id+':'+t.id]});
      }
    });
  });
  (S.ledger||[]).forEach(t=>{
    if(!t||!t.date||(t.type!=='income'&&t.type!=='expense')) return;
    const acc=S.accounts.find(a=>a.id===t.accId);
    ev.push({date:t.date,sort:t.createdAt||0,filter:t.type==='income'?'income':'expense',
      tag:t.type==='income'?'收入':'支出',tagCls:t.type==='income'?'buy':'sell',dot:t.type==='income'?'buy':'sell',
      title:t.note||(t.type==='income'?'收入':'支出'),sub:acc?acc.name:'',
      amount:t.type==='income'?(+t.amount||0):-(+t.amount||0),tone:'pnl',asset:trail['led:'+t.id]});
  });
  (S.history||[]).forEach(h=>{
    if(!h||!h.date) return;
    const n=(h.details||[]).length;
    ev.push({date:h.date,sort:9e15,filter:'close',tag:'每日',tagCls:'close',dot:'close',title:'收盘快照',
      sub:(n?n+' 只持仓 · ':'')+(h.auto?'自动结算':'手动记录'),amount:+h.totalPnl||0,tone:'pnl'});
  });
  (S.transfers||[]).forEach(t=>{
    if(!t||!t.date) return;
    let title='', sub=t.note||'账户互转', amount=0;
    if(t.fromId&&t.toId){
      title=accNameById(t.fromId)+' → '+accNameById(t.toId);
      amount=toCNY(+t.amount||0, t.fromCur||'CNY');
      if(t.fromCur&&t.toCur&&t.fromCur!==t.toCur) sub=(t.note?t.note+' · ':'')+'到账 '+money(t.amountIn!=null?t.amountIn:convertAmt(t.amount,t.fromCur,t.toCur), t.toCur);
    }else if(t.dir&&t.otherId){
      const other=accNameById(t.otherId);
      title=t.dir==='in'?(other+' → 投资账户'):('投资账户 → '+other);
      amount=+t.amount||0;
    }else return;
    ev.push({date:t.date,sort:t.ts||0,filter:'xfer',tag:'转账',tagCls:'xfer',dot:'xfer',title,sub,amount,tone:'mute',
      asset:trail['xfer:'+t.id]});
  });
  fxAccounts().forEach(a=>{
    const fx=a.fx||{};
    (fx.days||[]).forEach(d=>{
      if(!d||!d.date) return;
      ev.push({date:d.date, sort:8e15, filter:'fx', tag:'外汇', tagCls:'fx', dot:'fx', title:'外汇盈亏',
        sub:'$'+fmt(d.pnlUSD)+' · 汇率 '+fmtRate(d.rate), amount:+d.pnlCNY||0, tone:'pnl', asset:trail['fxd:'+a.id+':'+d.date]});
    });
    (fx.flows||[]).forEach(f=>{
      if(!f||!f.date) return;
      const usd=+f.amountUSD||0, cny=Math.abs(usd)*(+f.rate||0);
      const other=f.otherId?accNameById(f.otherId):'';
      const title=usd>=0?(other?other+' → '+a.name:a.name+' 入金'):(other?a.name+' → '+other:a.name+' 出金');
      ev.push({date:f.date, sort:f.id?1:0, filter:'xfer', tag:'转账', tagCls:'xfer', dot:'xfer', title,
        sub:(f.note||'外汇资金')+' · $'+fmt(Math.abs(usd)), amount:cny, tone:'mute', asset:trail['fxf:'+f.id]});
    });
  });
  gfCloses().forEach(c=>{
    if(!c||!c.date||c.pnlCNY==null) return;
    ev.push({date:c.date, sort:c.t||0, filter:'perp', tag:'合约', tagCls:'close', dot:'close',
      title:(c.contract||'合约')+' 记录平仓',
      sub:'价差 '+gfFmtU(c.grossUSDT)+' · 资金费 '+gfFmtU(c.fundingUSDT)+' · 手续费 '+gfFmtU(c.feesUSDT)+' · 净额只记这一笔',
      amount:+c.pnlCNY||0, tone:'pnl'});
  });
  return ev;
}
function renderBook(){
  const el=byId('bookList'); if(!el) return;
  qsa('#bookPills .pill').forEach(b=>b.classList.toggle('on',b.dataset.f===bookFilter));
  let list=buildBookEvents().filter(e=>bookFilter==='all'||e.filter===bookFilter);
  list.sort((a,b)=>String(b.date).localeCompare(String(a.date))||(a.sort-b.sort));
  const dates=[];
  list.forEach(e=>{ if(dates.indexOf(e.date)<0) dates.push(e.date); });
  const shown=bookExpanded?dates:dates.slice(0,7);
  const more=byId('bookMore');
  if(more){
    if(dates.length>7){ more.style.display='block'; more.textContent=bookExpanded?'收起更早记录':'展开更早记录'; }
    else more.style.display='none';
  }
  const keep={}; shown.forEach(d=>{ keep[d]=1; });
  list=list.filter(e=>keep[e.date]);
  if(!list.length){ el.innerHTML='<div class="empty">暂无记录。</div>'; return; }
  let html='', prev='';
  list.forEach(e=>{
    if(e.date!==prev){ html+=`<div class="dayh">${shortMD(e.date)} · ${weekDayName(e.date)}</div>`; prev=e.date; }
    const amt=(e.filter==='income'||e.filter==='expense')
      ? `<div class="ev-amt" style="color:${e.filter==='income'?'var(--success)':'var(--danger)'}">${fmtSignedYuan(e.amount)}</div>`
      : (e.tone==='mute'
        ? `<div class="ev-amt mute">¥${fmt(Math.abs(e.amount))}</div>`
        : `<div class="ev-amt ${e.amount>=0?'up':'down'}">${fmtSignedYuan(e.amount)}</div>`);
    html+=`<div class="ev"><span class="ev-dot ${e.dot}"></span><div class="ev-bd"><div class="ev-tt"><span>${esc(e.title)}</span><span class="tag ${e.tagCls}">${esc(e.tag)}</span></div><div class="item-meta">${esc(e.sub||'')}</div>${balNoteHtml(e.asset)}</div>${amt}</div>`;
  });
  el.innerHTML=html;
}

// ===== Quotes =====
function parseTx(text){
  const m=text.match(/="([^"]+)"/); if(!m) throw new Error('解析失败');
  const p=m[1].split('~');
  const price=parseFloat(p[3]), prev=parseFloat(p[4]), name=p[1]||'';
  if(!price||isNaN(price)) throw new Error('价格无效');
  // 行情日期：美股 2026-11-10 11:05:19，港股 2026/11/10 16:08:41，A股 20261110161453
  const quoteDate=normQuoteDate(p.find(x=>normQuoteDate(x)));
  return {price,prevClose:prev,name,quoteDate};
}
function fetchTencentScript(code){
  return new Promise((resolve,reject)=>{
    const vn='v_'+code;
    try{delete window[vn];}catch(e){window[vn]=undefined;}
    const s=document.createElement('script'); let done=false;
    const t=setTimeout(()=>{if(done)return;done=true;try{document.head.removeChild(s);}catch(e){}reject(new Error('超时'));},8000);
    s.onload=()=>{if(done)return;done=true;clearTimeout(t);try{document.head.removeChild(s);}catch(e){}
      const raw=window[vn]; try{delete window[vn];}catch(e){}
      if(raw){try{resolve(parseTx('="'+raw+'"'));}catch(e){reject(e);}} else reject(new Error('无返回'));
    };
    s.onerror=()=>{if(done)return;done=true;clearTimeout(t);try{document.head.removeChild(s);}catch(e){}reject(new Error('加载失败'));};
    s.src='https://qt.gtimg.cn/utf8/q='+encodeURIComponent(code)+'&_='+Date.now();
    document.head.appendChild(s);
  });
}
async function fetchTencent(code){
  try{ return await fetchTencentScript(code); }catch(e1){
    try{
      const res=await fetch('https://qt.gtimg.cn/utf8/q='+encodeURIComponent(code),{cache:'no-store',mode:'cors'});
      if(!res.ok) throw new Error('HTTP '+res.status);
      return parseTx(await res.text());
    }catch(e2){ throw new Error(e1.message+' / '+e2.message); }
  }
}
async function fetchFund(code){
  const pure=String(code).replace(/^(sz|sh)/i,'').replace(/\D/g,'').slice(0,6);
  const url='https://fundcomapi.tiantianfunds.com/mm/newCore/FundValuationLast?FCODES='+pure+'&FIELDS=FCODE,SHORTNAME,GSZZL,GZTIME,GSZ,NAV,PDATE';
  const res=await fetch(url,{cache:'no-store',headers:{'Referer':'https://h5.1234567.com.cn/'}});
  if(!res.ok) throw new Error('基金接口 '+res.status);
  const data=await res.json();
  const item=(data.data||[])[0];
  if(!item) throw new Error('基金不存在');
  const price=parseFloat(item.GSZ||item.NAV);
  const prev=parseFloat(item.NAV);
  if(!price||isNaN(price)) throw new Error('无净值');
  const quoteDate=normQuoteDate(item.GZTIME)||normQuoteDate(item.PDATE);
  return {price, prevClose: prev, name: item.SHORTNAME||'', quoteDate};
}
function cryptoMeta(id){
  const L=String(id||'').toLowerCase().trim();
  const table={
    bitcoin:{cg:'bitcoin',sym:'BTC',paprika:'btc-bitcoin',lore:'90'},
    btc:{cg:'bitcoin',sym:'BTC',paprika:'btc-bitcoin',lore:'90'},
    ethereum:{cg:'ethereum',sym:'ETH',paprika:'eth-ethereum',lore:'80'},
    eth:{cg:'ethereum',sym:'ETH',paprika:'eth-ethereum',lore:'80'},
    solana:{cg:'solana',sym:'SOL',paprika:'sol-solana',lore:'48543'},
    sol:{cg:'solana',sym:'SOL',paprika:'sol-solana',lore:'48543'},
    binancecoin:{cg:'binancecoin',sym:'BNB',paprika:'bnb-binance-coin',lore:'2710'},
    bnb:{cg:'binancecoin',sym:'BNB',paprika:'bnb-binance-coin',lore:'2710'},
    ripple:{cg:'ripple',sym:'XRP',paprika:'xrp-xrp',lore:'58'},
    xrp:{cg:'ripple',sym:'XRP',paprika:'xrp-xrp',lore:'58'},
    dogecoin:{cg:'dogecoin',sym:'DOGE',paprika:'doge-dogecoin',lore:'2'},
    doge:{cg:'dogecoin',sym:'DOGE',paprika:'doge-dogecoin',lore:'2'},
    usdt:{cg:'tether',sym:'USDT',paprika:null,lore:null},
    tether:{cg:'tether',sym:'USDT',paprika:null,lore:null},
    usdc:{cg:'usd-coin',sym:'USDC',paprika:null,lore:null}
  };
  if(table[L]) return table[L];
  // 裸代码如 ETH / BTC
  if(/^[a-z]{2,10}$/.test(L)) return {cg:L,sym:L.toUpperCase(),paprika:null,lore:null};
  return {cg:L,sym:L.toUpperCase().slice(0,8),paprika:null,lore:null};
}
async function fetchCrypto(id){
  const rate=S.rates.USD||7.15;
  const m=cryptoMeta(id);
  const ok=usd=>{ if(usd&&!isNaN(usd)&&usd>0) return {usd:+usd, cny:+usd*rate}; return null; };
  // 7 个源全部保留，同时发起，先成功返回，单个 6 秒封顶。
  // 顺序试才是慢的根子：被墙的源在后台自己超时、根本不拖时间（它输掉比赛而已），
  // 留着等于多 4 条备用链路——哪天 CoinPaprika 挂了，其他源还有可能兜底。
  // 错误统一由抢答包装按源打标签（CB/BV/PP/CL/MP/CG/KC），拼在持仓的行情失败行里。
  const task=(label,fn)=>{ fn.label=label; return fn; };
  const tasks=[];

  // 1 Coinbase
  if(m.sym) tasks.push(task('CB',async()=>{
    const res=await fetch('https://api.coinbase.com/v2/prices/'+m.sym+'-USD/spot',{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(parseFloat(d.data&&d.data.amount));
    if(!r) throw new Error('空');
    return r;
  }));

  // 2 Binance Vision
  if(m.sym) tasks.push(task('BV',async()=>{
    const res=await fetch('https://data-api.binance.vision/api/v3/ticker/price?symbol='+m.sym+'USDT',{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(parseFloat(d.price));
    if(!r) throw new Error('空');
    return r;
  }));

  // 3 CoinPaprika
  if(m.paprika) tasks.push(task('PP',async()=>{
    const res=await fetch('https://api.coinpaprika.com/v1/tickers/'+m.paprika,{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(d.quotes&&d.quotes.USD&&d.quotes.USD.price);
    if(!r) throw new Error('空');
    return r;
  }));

  // 4 CoinLore
  if(m.lore) tasks.push(task('CL',async()=>{
    const res=await fetch('https://api.coinlore.net/api/ticker/?id='+m.lore,{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(d[0]&&d[0].price_usd);
    if(!r) throw new Error('空');
    return r;
  }));

  // 5 MarginPad
  if(m.sym) tasks.push(task('MP',async()=>{
    const res=await fetch('https://marginpad.io/api/v1/price?symbol='+m.sym,{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(d.data&&d.data.price);
    if(!r) throw new Error('空');
    return r;
  }));

  // 6 CoinGecko
  tasks.push(task('CG',async()=>{
    const res=await fetch('https://api.coingecko.com/api/v3/simple/price?ids='+encodeURIComponent(m.cg)+'&vs_currencies=usd,cny',{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    if(d[m.cg]&&d[m.cg].usd) return {usd:d[m.cg].usd, cny:d[m.cg].cny||d[m.cg].usd*rate};
    throw new Error('空');
  }));

  // 7 KuCoin
  if(m.sym) tasks.push(task('KC',async()=>{
    const res=await fetch('https://api.kucoin.com/api/v1/market/orderbook/level1?symbol='+m.sym+'-USDT',{cache:'no-store',mode:'cors'});
    if(!res.ok) throw new Error(res.status);
    const d=await res.json();
    const r=ok(d.data&&d.data.price);
    if(!r) throw new Error('空');
    return r;
  }));

  if(!tasks.length) throw new Error('加密行情失败');
  // 并行抢答：同时发起，先成功返回；全部失败才抛错
  return new Promise((resolve,reject)=>{
    let pending=tasks.length; const errs=[];
    const fail=t=>e=>{ errs.push((t.label||'')+((e&&e.message)||'err')); if(--pending===0) reject(new Error(errs.slice(0,4).join('|')||'加密行情失败')); };
    tasks.forEach(t=>{
      Promise.race([t(),new Promise((_,rej)=>setTimeout(()=>rej(new Error('超时')),6000))]).then(resolve,fail(t));
    });
  });
}
// ===== 实时汇率：与小程序「持仓记」同款三源链 =====
// 按顺序尝试三个源，第一个成功的就用；全部失败返回 {ok:false}，保留上次汇率。
// 注意：这三个源都是每天更新一次的参考价（不是外汇盘中逐笔价），
// 但比写死的 7.15/0.92 实时得多；每次刷新行情、打开页面时都会重新拉。
const RATE_SOURCES=[
  {id:'er-api',name:'exchangerate-api',url:'https://open.er-api.com/v6/latest/USD'},
  {id:'frankfurter',name:'Frankfurter（欧洲央行参考价）',url:'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY,HKD'},
  {id:'currency-api',name:'currency-api',url:'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json'}
];
const RATE_PARSERS={
  'er-api':d=>{ const r=d&&d.rates; if(!r||!r.CNY||!r.HKD) throw new Error('汇率数据为空'); return {USD:+r.CNY,HKD:+r.CNY/+r.HKD}; },
  'frankfurter':d=>{ const r=d&&d.rates; if(!r||!r.CNY||!r.HKD) throw new Error('汇率数据为空'); return {USD:+r.CNY,HKD:+r.CNY/+r.HKD}; },
  'currency-api':d=>{ const u=d&&d.usd; if(!u||!u.cny) throw new Error('汇率数据为空'); return {USD:+u.cny,HKD:u.hkd?+u.cny/+u.hkd:0.92}; }
};
/** 把一次拉到的汇率写进 S.rates（连同更新时间和来源）；USDT 与 USD 同价 */
function applyRates(fresh,sourceName){
  const changed=S.rates.USD!==fresh.USD||S.rates.HKD!==fresh.HKD;
  S.rates.USD=fresh.USD; S.rates.USDT=fresh.USD; S.rates.HKD=fresh.HKD;
  if(changed){ S.rates.updatedAt=Date.now(); S.rates.source=sourceName; }
  return S.rates;
}
function rateTimeStr(ts){
  if(!ts) return '未更新';
  const d=new Date(ts), p=n=>String(n).padStart(2,'0');
  return p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());
}
function fmtRate(n){ return n==null||isNaN(n)?'--':Number(n).toFixed(4); }
async function fetchRates(){
  const errs=[];
  for(const src of RATE_SOURCES){
    try{
      const res=await fetch(src.url,{cache:'no-store'});
      const d=await res.json();
      const fresh=RATE_PARSERS[src.id](d);
      if(!fresh.USD||fresh.USD<=0||!fresh.HKD||fresh.HKD<=0) throw new Error('汇率无效');
      applyRates(fresh,src.name);
      return {ok:true,source:src.name};
    }catch(e){ errs.push(src.name+'：'+((e&&e.message)||'失败')); }
  }
  return {ok:false,error:errs.join('；')||'汇率拉取失败'};
}

async function updateOne(p){
  const type=p.type;
  let code=normSym(p.symbol,type);
  p.symbolNorm=code;
  if(!code) return {ok:false,msg:'无代码'};
  try{
    if(type==='crypto'){
      const q=await fetchCrypto(code);
      p.price=p.currency==='CNY'?q.cny:q.usd;
      p.quoteDate=today(); // 加密 24 小时交易，每天都算
      p.lastPriceUpdate=Date.now(); p.priceError=null; return {ok:true};
    }
    if(type==='fund'){
      const q=await fetchFund(code);
      p.price=q.price; p.prevClose=q.prevClose;
      if(q.quoteDate) p.quoteDate=q.quoteDate;
      if(q.name) p.name=q.name;
      p.lastPriceUpdate=Date.now(); p.priceError=null; return {ok:true};
    }
    // stock
    const q=await fetchTencent(code);
    p.price=q.price; p.prevClose=q.prevClose;
    if(q.quoteDate) p.quoteDate=q.quoteDate;
    if(q.name) p.name=q.name;
    p.lastPriceUpdate=Date.now(); p.priceError=null; return {ok:true};
  }catch(e){
    p.priceError=e.message||String(e);
    return {ok:false,msg:p.priceError};
  }
}

let quoteRefreshAt=0;
async function refreshQuotes(manual){
  const isManual=manual!==false;
  const nowMs=Date.now();
  /* 自动刷新与旧站一致：仅进入模块/切回前台/手动触发，非手动 30 秒节流；
     弹窗打开时不刷，避免重渲染打断填写（关闭后下次触发再刷）。 */
  if(!isManual && anyModalOpen()) return;
  if(!isManual && nowMs-quoteRefreshAt<30000) return;
  quoteRefreshAt=nowMs;
  const beforeQuote=JSON.stringify(S.positions.map(p=>[p.price,p.prevClose,p.quoteDate,p.priceError]))+'|'+JSON.stringify([S.rates.USD,S.rates.HKD]);
  const btn=byId('btnRef');
  if(isManual&&btn){ btn.disabled=true; const sp=btn.querySelector('span'); if(sp) sp.textContent='刷新中…'; }
  try{
  const fr=await fetchRates(); // 汇率失败不阻塞行情：用上次拉到的值继续算，只提示
  let ok=0,fail=0; const fails=[];
  /* 只刷新持仓中（qty>0）的标的；已清仓的历史标的不再请求行情。
     同一标的多笔持仓只请求一次，结果回填到每一笔。 */
  const openPos=S.positions.filter(p=>(+p.qty||0)>1e-10);
  const quoteSeen={};
  for(const p of openPos){
    const key=p.type+'|'+normSym(p.symbol,p.type)+'|'+(p.type==='crypto'?(p.currency||'USD'):'');
    if(quoteSeen[key]){
      const s=quoteSeen[key];
      p.symbolNorm=s.symbolNorm; p.price=s.price; p.prevClose=s.prevClose;
      p.quoteDate=s.quoteDate; p.lastPriceUpdate=s.lastPriceUpdate; p.priceError=s.priceError;
      if(s.ok) ok++; else { fail++; fails.push((p.name||p.symbol)+': '+s.msg); }
      continue;
    }
    const r=await updateOne(p);
    quoteSeen[key]={ok:r.ok,msg:r.msg,symbolNorm:p.symbolNorm,price:p.price,prevClose:p.prevClose,quoteDate:p.quoteDate,lastPriceUpdate:p.lastPriceUpdate,priceError:p.priceError};
    if(r.ok) ok++; else { fail++; fails.push((p.name||p.symbol)+': '+r.msg); }
  }
  const afterQuote=JSON.stringify(S.positions.map(p=>[p.price,p.prevClose,p.quoteDate,p.priceError]))+'|'+JSON.stringify([S.rates.USD,S.rates.HKD]);
  /* 价格/汇率没变就不写 lastRefresh、不保存不同步，避免秒级保存→同步→重渲染循环；
     手动刷新或距上次超过 5 分钟才更新刷新时间。 */
  if(isManual || afterQuote!==beforeQuote || nowMs-(S.lastRefresh||0)>5*60e3){
    S.lastRefresh=Date.now();
    save('cache');
  }
  renderAll();
  await syncFx();
  if(isManual){
    const rateNote=fr.ok?'':'\n汇率拉取失败，用上次汇率';
    toast((fail?`成功 ${ok}，失败 ${fail}\n`+fails.slice(0,2).join('\n'):`刷新成功 ${ok} 个`)+rateNote, (fail||!fr.ok)?5000:2500);
  }
  return {ok,fail};
  } finally {
    if(isManual&&btn){ btn.disabled=false; const sp=btn.querySelector('span'); if(sp) sp.textContent='刷新'; }
  }
}

// ===== 中国场外基金 15:00 规则（证监会口径）=====
// 交易日 15:00 前提交的基金申购/赎回按当天净值成交；15:00（含）之后或非交易日提交的，
// 按下一个交易日净值成交；份额一般 T+1 确认，确认日起开始算盈亏。
// 只跳过周六日；法定节假日未接交易日历，节假日的生效日以基金公司确认为准。
// 股票/加密/其他不适用这条规则（股票按交易日收盘价，当天买入当天不算盈亏即可）。
function isTradingDay(ds){ const d=new Date(ds+'T00:00:00'); if(isNaN(d.getTime())) return false; const w=d.getDay(); return w>=1&&w<=5; }
function nextTradingDay(ds){ let d=addDays(ds,1); while(!isTradingDay(d)) d=addDays(d,1); return d; }
function weekdayStr(ds){ const d=new Date(ds+'T00:00:00'); return ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()]||''; }
/** 成交净值日（生效日）：基金在交易日 15:00 前提交 → 当天；15:00 后或非交易日 → 下一个交易日。
 *  股票等直接返回交易日期；老数据没有 afterCutoff 时按 15:00 前算，与旧行为一致。 */
function effDateOf(t,type){ const date=String((t&&t.date)||''); if(!date) return ''; if(type!=='fund') return date; if(isTradingDay(date)&&!(t&&t.afterCutoff)) return date; return nextTradingDay(date); }
/** 份额确认日：生效日的下一个交易日（T+1 确认） */
function confirmDateOf(t,type){ const e=effDateOf(t,type); return e?nextTradingDay(e):''; }
/** 当前时间是否已过 15:00（含 15:00 整） */
function isAfterCutoffNow(){ return new Date().getHours()>=15; }
/** 待确认份额（仅基金）：已买入但确认日还没到的净份额；返回 {qty, confirmDate} */
function pendingInfo(p,ds){ const d=ds||today(); if(!p||p.type!=='fund'||!Array.isArray(p.trades)||!p.trades.length) return {qty:0,confirmDate:''}; let confirmed=0,confirmDate=''; for(const t of p.trades){ const q=+t.qty||0; const c=confirmDateOf(t,'fund'); if(c&&c<=d) confirmed+=t.side==='sell'?-q:q; else if(t.side!=='sell'&&c){ if(!confirmDate||c<confirmDate) confirmDate=c; } } const qty=Math.max(0,Math.round(((+p.qty||0)-confirmed)*1e8)/1e8); return {qty,confirmDate:qty>0?confirmDate:''}; }
/** 按生效日算的当日收盘后数量：生效日不晚于当天的买卖轧差。
 *  今日盈亏公式里要用它而不用 p.qty：15:00 后卖出的份额当天收盘时还在账上，
 *  直接用 p.qty 会把卖出部分当天涨跌算丢（周一 15 点后卖出，周一今日盈亏应为 50）。 */
function qtyEOD(p,ds){ ensureTrades(p); let q=0; for(const t of p.trades){ if(String(effDateOf(t,p.type))>ds) continue; q+=t.side==='sell'?-(+t.qty||0):(+t.qty||0); } return Math.max(0,Math.round(q*1e8)/1e8); }

function qtyStart(p,ds){
  ensureTrades(p); let q=0;
  for(const t of p.trades.slice().sort((a,b)=>String(effDateOf(a,p.type)).localeCompare(String(effDateOf(b,p.type)))||(a.ts||0)-(b.ts||0))){
    if(String(effDateOf(t,p.type))>=ds) continue;
    q+=t.side==='sell'?-(+t.qty||0):(+t.qty||0);
  }
  return Math.max(0, Math.round(q*1e8)/1e8);
}
function dayFlow(p,ds){
  ensureTrades(p); let buyCost=0, sellProceeds=0, buyQ=0, sellQ=0;
  for(const t of p.trades){
    if(String(effDateOf(t,p.type))!==ds) continue;
    const q=+t.qty||0, pr=+t.price||0, f=+t.fee||0;
    if(t.side==='sell'){ sellQ+=q; sellProceeds+=q*pr-f; }
    else { buyQ+=q; buyCost+=q*pr+f; }
  }
  return {buyCost,sellProceeds,buyQ,sellQ};
}
/** 行情日期归一成 YYYY-MM-DD。腾讯美股带横线，港股用斜线，A股是 14 位紧凑数字。 */
function normQuoteDate(s){
  if(s==null||s==='') return null;
  const t=String(s).trim();
  let m=t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if(m) return m[1]+'-'+m[2]+'-'+m[3];
  m=t.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if(m) return m[1]+'-'+String(+m[2]).padStart(2,'0')+'-'+String(+m[3]).padStart(2,'0');
  m=t.match(/^(\d{4})(\d{2})(\d{2})\d{6}$/);
  if(m) return m[1]+'-'+m[2]+'-'+m[3];
  return null;
}
/** 美股：北京时间次日 06:00 前仍算前一个美股交易日（与收盘记录 06:00 结算同一口径）。A股/港股/基金按北京日历日。 */
function marketKind(p){
  if(!p) return 'cn';
  if(p.type==='crypto') return 'crypto';
  if(p.type==='fund') return 'cn';
  const s=String(p.symbolNorm||p.symbol||'');
  if(/^us/i.test(s)) return 'us';
  return 'cn';
}
function bjClock(now){
  const d=new Date((now==null?Date.now():+now)+8*3600e3);
  return {date:d.toISOString().slice(0,10), h:d.getUTCHours()};
}
function sessionDateOf(p, now){
  const c=bjClock(now);
  if(marketKind(p)==='us' && c.h<6){
    const t=new Date(Date.parse(c.date+'T00:00:00Z')-864e5);
    return t.toISOString().slice(0,10);
  }
  return c.date;
}
/** 今日盈亏 = 数量 × (现价 − 前收盘价)，今天买卖再加减本笔现金流。
 *  行情日期对不上该市场的「今日」就记 0（休市，不把上一交易日涨跌算进来）。
 *  美股的今日是当前美股交易日：北京时间 0:00–6:00 仍属前一晚开盘的那个交易日，06:00 才结算。
 *  基金按 15:00 规则算生效日；公式用 qtyEOD，避免 15:00 后卖出的份额把当天涨跌算丢。 */
function calcPos(p){
  const qty=+p.qty||0, cost=+p.cost||0;
  const has=p.price!=null&&!isNaN(p.price);
  const price=has?+p.price:null;
  const value=has?qty*price:null;
  const costTotal=qty*cost;
  const floating=has?value-costTotal:null;
  const realized=+p.realizedPnl||0;
  const cumulative=floating!=null?floating+realized:realized;
  let dayPnl=null;
  if(has){
    const ds=sessionDateOf(p);
    const qs=qtyStart(p,ds);
    const fl=dayFlow(p,ds);
    const qe=qtyEOD(p,ds);
    // 基金当天生效的买入还是待确认的：执行价就是当天净值，当天没有价差——
    // 期末数量去掉这部分，买入成本也不扣；股票/加密没有待确认概念，按买入价起算不变。
    const qc=qe - (p.type==='fund' ? fl.buyQ : 0);
    const buyCostEff=(p.type==='fund' ? 0 : fl.buyCost);
    const prev=(p.prevClose!=null&&!isNaN(p.prevClose))?+p.prevClose:(p.closePrice!=null&&!isNaN(p.closePrice)?+p.closePrice:null);
    if(p.quoteDate && p.quoteDate!==ds){
      dayPnl=0; // 该市场这根行情不是当前交易日
    } else if(qs===0 && !fl.buyQ && !fl.sellQ){
      dayPnl=null; // 今天之前没持仓、今天也没买卖，没法算
    } else if(qs>0 && prev==null){
      if(fl.buyQ||fl.sellQ) dayPnl=qc*price - buyCostEff + fl.sellProceeds;
    } else {
      dayPnl=qc*price - qs*(prev||0) - buyCostEff + fl.sellProceeds;
    }
  }
  const pend=pendingInfo(p);
  return {
    has,value,costTotal,floating,realized,cumulative,dayPnl,
    pendingQty:pend.qty,pendingConfirmDate:pend.confirmDate,
    valueCNY:value!=null?toCNY(value,p.currency):null,
    costCNY:toCNY(costTotal,p.currency),
    floatingCNY:floating!=null?toCNY(floating,p.currency):null,
    realizedCNY:toCNY(realized,p.currency),
    cumulativeCNY:toCNY(cumulative,p.currency),
    dayPnlCNY:dayPnl!=null?toCNY(dayPnl,p.currency):null
  };
}

function investValue(){
  let v=0, day=0, cum=0, hasD=false;
  for(const p of S.positions){
    if((+p.qty||0)<=1e-10){ cum+=toCNY(+p.realizedPnl||0,p.currency); continue; }
    const c=calcPos(p);
    v+=c.valueCNY!=null?c.valueCNY:c.costCNY;
    cum+=c.cumulativeCNY;
    if(c.dayPnlCNY!=null){ day+=c.dayPnlCNY; hasD=true; }
  }
  return {value:v, day:hasD?day:null, cum};
}

function debtValue(){
  return S.debts.reduce((s,d)=>s+(+d.amount||0),0);
}

function isInvestAcc(a){ return !!a && (a.type==='invest'||a.name==='投资账户'); }
function accCurrency(a){ return (a&&a.currency)||'CNY'; }
function investAccounts(){ return (S.accounts||[]).filter(isInvestAcc); }
function primaryInvestAcc(){ const list=investAccounts(); return list.find(a=>a.name==='投资账户')||list[0]||null; }
/** 持仓归到哪个投资账户：有 accId 用它，否则归到主投资账户。没有投资账户时返回 null，持仓市值仍单独计入总资产。 */
function resolvedInvestAcc(p){
  if(p&&p.accId){ const a=(S.accounts||[]).find(x=>x.id===p.accId&&isInvestAcc(x)); if(a) return a; }
  return primaryInvestAcc();
}
function positionsOf(acc){
  if(!acc) return [];
  return (S.positions||[]).filter(p=>resolvedInvestAcc(p)===acc);
}
/** 闲钱。旧投资账户没有闲钱字段、或余额其实是市值镜像时，不当成闲钱（默认 0），避免总资产把市值算两遍。 */
function idleCash(a){
  if(!a) return 0;
  if(!isInvestAcc(a)) return +a.balance||0;
  if(a.cashInited) return +a.balance||0;
  if(a.cash!=null&&a.cash!==''&&isFinite(+a.cash)) return +a.cash;
  if(a.idleCash!=null&&a.idleCash!==''&&isFinite(+a.idleCash)) return +a.idleCash;
  if(a.available!=null&&a.available!==''&&isFinite(+a.available)) return +a.available;
  return 0;
}
function idleCNY(a){ return toCNY(idleCash(a), accCurrency(a)); }
function availOf(a){ return isInvestAcc(a)?idleCash(a):(+a.balance||0); }
function accountMvCNY(acc){
  return positionsOf(acc).reduce((s,p)=>{
    if((+p.qty||0)<=1e-10) return s;
    const c=calcPos(p);
    return s+(c.valueCNY!=null?c.valueCNY:(c.costCNY||0));
  },0);
}
function assetTotals(){
  const inv=investValue();
  const idle=investAccounts().reduce((s,a)=>s+idleCNY(a),0);
  const fx=fxAccounts().reduce((s,a)=>s+toCNY(+a.balance||0, accCurrency(a)),0);
  const other=(S.accounts||[]).filter(a=>!isInvestAcc(a)&&!isFxAcc(a)).reduce((s,a)=>s+toCNY(+a.balance||0, accCurrency(a)),0);
  return {assets:other+idle+inv.value+fx, idle, mv:inv.value, other, fx, inv};
}
/** 买入为负、卖出为正，单位是持仓币种（含手续费） */
function tradeCashNative(t){
  const q=+t.qty||0, pr=+t.price||0, f=+t.fee||0;
  return t.side==='sell' ? (q*pr-f) : -(q*pr+f);
}
function applyIdle(acc, delta){
  if(!acc) return 0;
  acc.balance=roundMoney(idleCash(acc)+delta);
  acc.cashInited=true;
  return acc.balance;
}
function applyBal(acc, delta){
  if(!acc) return 0;
  if(isInvestAcc(acc)) return applyIdle(acc, delta);
  acc.balance=roundMoney((+acc.balance||0)+delta);
  return acc.balance;
}
/** 把一笔成交记到投资账户闲钱。没有投资账户时不动钱（持仓照常记）。已记过的不重复扣。 */
function settleTradeCash(p, t){
  if(!p||!t||t.settled) return null;
  const acc=resolvedInvestAcc(p);
  if(!acc) return null;
  if(!p.accId) p.accId=acc.id;
  const delta=roundMoney(convertAmt(tradeCashNative(t), p.currency||'CNY', accCurrency(acc)));
  t.cashDelta=delta; t.cashAccId=acc.id; t.settled=true;
  return applyIdle(acc, delta);
}
function reverseTradeCash(p, t){
  if(!p||!t||!t.settled) return null;
  const id=t.cashAccId||p.accId;
  const acc=(S.accounts||[]).find(a=>a.id===id&&isInvestAcc(a))||resolvedInvestAcc(p);
  const delta=t.cashDelta!=null?+t.cashDelta:roundMoney(convertAmt(tradeCashNative(t), p.currency||'CNY', acc?accCurrency(acc):'CNY'));
  t.settled=false;
  if(!acc) return null;
  return applyIdle(acc, -delta);
}
function migrateInvestCash(){
  let ch=false;
  if(!Array.isArray(S.transfers)){ S.transfers=[]; ch=true; }
  (S.accounts||[]).forEach(a=>{
    if(!a||typeof a!=='object') return;
    if(!a.currency){ a.currency='CNY'; ch=true; }
    if(!isInvestAcc(a)) return;
    if(a.cashInited===true) return;
    let explicit=null;
    if(a.cash!=null&&a.cash!==''&&isFinite(+a.cash)) explicit=+a.cash;
    else if(a.idleCash!=null&&a.idleCash!==''&&isFinite(+a.idleCash)) explicit=+a.idleCash;
    else if(a.available!=null&&a.available!==''&&isFinite(+a.available)) explicit=+a.available;
    if(explicit!=null){ a.balance=roundMoney(explicit); a.cashInited=true; ch=true; return; }
    if((+a.balance||0)!==0||a.cashInited!==false){ a.balance=0; a.cashInited=false; ch=true; }
  });
  return ch;
}
function fxNormSide(v){
  const s=String(v||'').trim().toLowerCase();
  if(/^(多|做多|买|买入|buy|long|b)/.test(s)) return '多';
  if(/^(空|做空|卖|卖出|sell|short|s)/.test(s)) return '空';
  return '';
}
function fxCalcPnL(t){
  t=t||{};
  const fee=Number(t.fee)||0;
  const profit=t.profit;
  if(profit!==null&&profit!==''&&profit!==undefined&&isFinite(Number(profit))) return Math.round((Number(profit)-fee)*100)/100;
  const qty=Number(t.qty)||0, entry=Number(t.entryPrice)||0, exit=Number(t.exitPrice)||0, lev=Number(t.leverage)||1;
  const dir=fxNormSide(t.side)==='空'?-1:1;
  return Math.round(((exit-entry)*dir*qty*lev-fee)*100)/100;
}
function fxDayOfTrade(t){ const m=String((t&&(t.closeTime||t.date))||'').match(/^(\d{4}-\d{2}-\d{2})/); return m?m[1]:''; }
function fxSummaryFromPayload(obj){
  let trades=[], account=null, updatedAt=0;
  if(Array.isArray(obj)) trades=obj;
  else if(obj&&typeof obj==='object'){
    trades=Array.isArray(obj.trades)?obj.trades:[];
    account=obj.account||null;
    updatedAt=Number(obj.updatedAt)||Number(account&&account.updatedAt)||0;
  } else return null;
  const by={}; let realized=0;
  trades.filter(t=>t&&!t.deleted).forEach(t=>{
    const p=fxCalcPnL(t); realized+=p;
    const d=fxDayOfTrade(t); if(d) by[d]=(by[d]||0)+p;
  });
  realized=Math.round(realized*100)/100;
  const flows=(account&&Array.isArray(account.cashflows)?account.cashflows:[]).filter(x=>x&&x.id).map(x=>({id:String(x.id), date:String(x.date||'').slice(0,10), amount:+x.amount||0, note:String(x.note||'')}));
  const net=Math.round(flows.reduce((s,x)=>s+(+x.amount||0),0)*100)/100;
  const initial=account?+(account.initialBalance||0):0;
  return {currency:(account&&account.currency)||'USD', initialBalance:initial, netDeposits:net, realizedPnl:realized,
    balance:Math.round((initial+net+realized)*100)/100,
    daily:Object.keys(by).sort().map(date=>({date, pnl:Math.round(by[date]*100)/100})),
    cashflows:flows, updatedAt:updatedAt||Date.now()};
}
function fxReadLocalSummary(){
  try{
    const o=JSON.parse(localStorage.getItem('mt5_journal_account_summary')||'null');
    if(!o||typeof o!=='object'||!isFinite(+o.balance)) return null;
    return {currency:o.currency||'USD', initialBalance:+o.initialBalance||0, netDeposits:+o.netDeposits||0, realizedPnl:+o.realizedPnl||0, balance:+o.balance,
      daily:Array.isArray(o.daily)?o.daily.filter(d=>d&&d.date).map(d=>({date:String(d.date).slice(0,10), pnl:+d.pnl||0})):[],
      cashflows:Array.isArray(o.cashflows)?o.cashflows.filter(x=>x&&x.id).map(x=>({id:String(x.id), date:String(x.date||'').slice(0,10), amount:+x.amount||0, note:String(x.note||'')})): [],
      updatedAt:Number(o.updatedAt)||0};
  }catch(e){ return null; }
}
async function fxFetchGistSummary(){
  let token='', gistId='';
  try{ const st=JSON.parse(localStorage.getItem('mt5_journal_settings')||'{}'); token=(st.sync&&st.sync.token)||''; gistId=(st.sync&&st.sync.gistId)||''; }catch(e){}
  if(!token) token=localStorage.getItem('am_sync_token')||'';
  token=String(token||'').trim(); gistId=String(gistId||'').trim();
  if(!token) return null;
  const headers={Accept:'application/vnd.github+json', Authorization:'Bearer '+token};
  const FILE='mt5-journal-data.json';
  if(!gistId){
    const list=await (await fetch('https://api.github.com/gists?per_page=100',{headers,cache:'no-store'})).json();
    if(!Array.isArray(list)) throw new Error('GitHub');
    const g=list.find(x=>x&&x.files&&x.files[FILE]);
    if(!g) return null; gistId=g.id;
  }
  const res=await fetch('https://api.github.com/gists/'+encodeURIComponent(gistId),{headers,cache:'no-store'});
  if(!res.ok) throw new Error('GitHub '+res.status);
  const g=await res.json();
  const f=g.files&&g.files[FILE]; if(!f) return null;
  let text=f.content;
  if(!text&&f.raw_url) text=await (await fetch(f.raw_url,{cache:'no-store'})).text();
  if(!text) return null;
  return fxSummaryFromPayload(JSON.parse(text));
}
function isFxAcc(a){ return !!a && a.type==='fx'; }
function fxAccounts(){ return (S.accounts||[]).filter(isFxAcc); }
function fxEnsure(a){ if(!a.fx||typeof a.fx!=='object') a.fx={bound:true,days:[],flows:[]}; a.fx.days=a.fx.days||[]; a.fx.flows=a.fx.flows||[]; return a.fx; }
function fxCurrentRate(){ const r=+(S.rates&&S.rates.USD); return r>0?r:7.15; }
function fxDayMap(){ const m={}; fxAccounts().forEach(a=>{ ((a.fx&&a.fx.days)||[]).forEach(d=>{ if(d&&d.date) m[d.date]=(m[d.date]||0)+(+d.pnlCNY||0); }); }); return m; }
function fxTodayCNY(){ const m=fxDayMap(); return Object.prototype.hasOwnProperty.call(m,today())?m[today()]:null; }
function fxCumCNY(){ const m=fxDayMap(); return Object.keys(m).reduce((s,k)=>s+(+m[k]||0),0); }
function fxReverseFlow(flow){
  if(!flow||!flow.applied) return;
  const other=flow.otherId&&S.accounts.find(x=>x.id===flow.otherId);
  if(other&&!isFxAcc(other)) other.balance=roundMoney((+other.balance||0)-(+flow.appliedDelta||0));
  flow.applied=false; flow.appliedDelta=0;
}
function fxApplyFlow(acc, flow){
  if(!flow||flow.applied) return;
  const fx=fxEnsure(acc);
  if(!flow.rate) flow.rate=fxCurrentRate();
  const otherId=fx.flowAccId||'';
  if(!otherId){ flow.otherId=''; flow.appliedDelta=0; flow.applied=true; return; }
  const other=S.accounts.find(x=>x.id===otherId&&!isFxAcc(x)&&!isInvestAcc(x));
  if(!other){ flow.otherId=''; flow.appliedDelta=0; flow.applied=true; return; }
  const delta=-convertAmt((+flow.amountUSD||0)*flow.rate,'CNY',accCurrency(other));
  other.balance=roundMoney((+other.balance||0)+delta);
  flow.otherId=other.id; flow.appliedDelta=delta; flow.applied=true;
}
function fxSetFlowAcc(accId, otherId){
  const a=S.accounts.find(x=>x.id===accId); if(!a||!isFxAcc(a)) return;
  const fx=fxEnsure(a);
  fx.flows.forEach(fxReverseFlow);
  fx.flowAccId=otherId||'';
  fx.flows.forEach(f=>{ f.applied=false; fxApplyFlow(a,f); });
  save(); renderAll();
}
function applyFxSnapshot(acc, snap){
  const fx=fxEnsure(acc);
  acc.currency='USD'; acc.type='fx';
  acc.balance=roundMoney(+snap.balance||0);
  fx.bound=true; fx.error=''; fx.syncedAt=Date.now(); fx.summaryAt=Number(snap.updatedAt)||fx.syncedAt; fx.source=snap.source||'';
  fx.initialBalance=+snap.initialBalance||0; fx.netDeposits=+snap.netDeposits||0; fx.realizedPnl=+snap.realizedPnl||0;
  const old={}; fx.days.forEach(d=>{ if(d&&d.date) old[d.date]=d; });
  const rateNow=fxCurrentRate();
  fx.days=(snap.daily||[]).filter(d=>d&&d.date).map(d=>{
    const date=String(d.date).slice(0,10), prev=old[date], rate=prev&&prev.rate?+prev.rate:rateNow;
    const pnlUSD=Math.round((+d.pnl||0)*100)/100;
    return {date, pnlUSD, rate, pnlCNY:roundMoney(pnlUSD*rate)};
  });
  const incoming=new Map((snap.cashflows||[]).filter(c=>c&&c.id).map(c=>[String(c.id), c]));
  const keep=[];
  fx.flows.forEach(f=>{
    const c=incoming.get(String(f.id));
    if(!c){ fxReverseFlow(f); return; }
    const amt=+c.amount||0;
    if(Math.abs((+f.amountUSD||0)-amt)>0.001){ fxReverseFlow(f); f.amountUSD=amt; f.date=String(c.date||'').slice(0,10); f.note=c.note||''; f.applied=false; fxApplyFlow(acc,f); }
    else { f.date=String(c.date||f.date||'').slice(0,10); f.note=c.note||''; if(!f.applied) fxApplyFlow(acc,f); }
    keep.push(f); incoming.delete(String(f.id));
  });
  incoming.forEach(c=>{
    const f={id:String(c.id), date:String(c.date||'').slice(0,10), amountUSD:+c.amount||0, note:c.note||'', rate:rateNow, applied:false};
    fxApplyFlow(acc,f); keep.push(f);
  });
  fx.flows=keep;
}
let fxSyncing=false;
async function syncFx(opts){
  opts=opts||{};
  if(!opts.manual && anyModalOpen()) return {ok:false, deferred:true};
  const accs=fxAccounts().filter(a=>!a.fx||a.fx.bound!==false);
  if(!accs.length) return {ok:false, empty:true};
  if(fxSyncing) return {ok:false, busy:true};
  fxSyncing=true;
  try{
    let local=null, remote=null, err='';
    try{ local=fxReadLocalSummary(); }catch(e){ local=null; }
    try{ remote=await fxFetchGistSummary(); }catch(e){ err=(e&&e.message)||'同步失败'; remote=null; }
    let snap=null, source='';
    if(local&&remote){ if((Number(remote.updatedAt)||0)>(Number(local.updatedAt)||0)){ snap=remote; source='gist'; } else { snap=local; source='local'; } }
    else if(local){ snap=local; source='local'; }
    else if(remote){ snap=remote; source='gist'; }
    if(!snap){
      const msg=err||'没有读到交易复盘数据，余额保持不变';
      accs.forEach(a=>{ const fx=fxEnsure(a); fx.error=msg; });
      save('cache'); renderAll();
      if(opts.manual) toast(msg);
      return {ok:false, error:msg};
    }
    snap.source=source;
    accs.forEach(a=>applyFxSnapshot(a, snap));
    save('cache'); renderAll();
    if(opts.manual) toast('外汇账户已同步');
    return {ok:true, source, balance:accs[0].balance};
  }finally{ fxSyncing=false; }
}
function bindFx(){
  let a=fxAccounts()[0];
  if(!a){
    a={id:uid(), name:'外汇交易账户', type:'fx', currency:'USD', balance:0, createdAt:Date.now(), fx:{bound:true, days:[], flows:[], error:''}};
    S.accounts.push(a);
  } else { a.type='fx'; a.currency='USD'; fxEnsure(a).bound=true; }
  save();
  return syncFx({manual:true});
}
function moneyBar(parts){
  const sum=parts.reduce((s,p)=>s+(p.v>0?p.v:0),0);
  const segs=sum>0?parts.filter(p=>p.v>0).map(p=>`<i class="${p.cls}" style="width:${(p.v/sum*100).toFixed(2)}%"></i>`).join(''):'';
  return `<div class="money-bar">${segs}</div>`;
}
function moneyCard(o){
  const pair=(o.pair||[]).map(x=>`<div><div class="l">${x.l}</div><div class="v${x.cls?' '+x.cls:''}">${x.v}</div></div>`).join('');
  return `<div class="money${o.compact?' compact':''}">
    ${o.k?`<div class="money-k">${o.k}</div>`:''}
    <div class="money-main${o.mainCls?' '+o.mainCls:''}">${o.main}</div>
    ${o.bar||''}
    ${pair?`<div class="money-pair">${pair}</div>`:''}
    ${o.extra||''}
  </div>`;
}
/** 投资页顶部累计：持仓（股票/基金/加密货币，浮动+已实现）与合约（只计已平仓净额），均为人民币。 */
function investCumSplit(){
  let spot=0;
  for(const p of S.positions){
    if(p.type!=='stock'&&p.type!=='fund'&&p.type!=='crypto') continue;
    if((+p.qty||0)<=1e-10){ spot+=toCNY(+p.realizedPnl||0,p.currency); continue; }
    spot+=calcPos(p).cumulativeCNY;
  }
  let gfUnreal=null;
  try{
    const specs=(gfMeta().specs)||{}; const rate=+(S.rates&&S.rates.USDT)||0; let sum=0, any=false;
    gfLegs().forEach(l=>{
      const held=gfHeldSize(l); const mark=specs[l.contract]&&+specs[l.contract].mark;
      if(held>0 && !gfCloseByLeg(l.id) && +l.entryPrice>0 && mark>0){
        const u=gfPricePnl(l.side, +l.entryPrice, mark, held*gfOpenQuanto(l));
        if(u!=null && rate>0){ sum+=u*rate; any=true; }
      }
    });
    if(any) gfUnreal=sum;
  }catch(e){}
  return {spot, gf:gfCumCNY(), gfUnreal};
}
function renderCumPnl(){
  const box=byId('cumPnlBox'); if(!box) return;
  const {spot, gf, gfUnreal}=investCumSplit();
  const cell=(l,v,sub)=>`<div><div class="l">${l}</div><div class="v ${v>=0?'up':'down'}">${v>=0?'+¥':'-¥'}${fmt(Math.abs(v))}</div>${sub?`<div class="l">${sub}</div>`:''}</div>`;
  const gfSub=gfUnreal==null?'':'含未实现 '+(gfUnreal>=0?'+¥':'-¥')+fmt(Math.abs(gfUnreal))+' · 合计 '+(gf+gfUnreal>=0?'+¥':'-¥')+fmt(Math.abs(gf+gfUnreal));
  box.innerHTML=`<div class="money-pair">${cell('股票 · 基金 · 加密货币',spot)}${cell('合约（已平仓）',gf,gfSub)}</div>`;
}
function renderInvestCash(){
  const box=byId('investCashBox'); if(!box) return;
  const accs=investAccounts();
  const inv=investValue();
  const tot=assetTotals().assets||1;
  const card=(name,mv,idle,idleTxt,cur,cnt)=>{
    const total=mv+idle, pct=total/tot*100;
    const fx=cur&&cur!=='CNY'?`<p class="hint" style="margin-top:6px">闲钱折合 ¥${fmt(idle)}</p>`:'';
    const ch=esc(String(name||'投资账户').trim().charAt(0)||'投');
    return `<div class="item"><div class="mix-row"><span class="chip" style="background:var(--c-cash)">${ch}</span><div class="mix-main"><div class="mix-top"><div class="mix-l"><div class="mix-nm">${name||'投资账户'}</div><div class="mix-sub">${cnt} 只持仓</div></div><div class="mix-r"><span class="mix-amt">¥${fmt(total)}</span><span class="chev">›</span></div></div><div class="mix-track"><span class="track-lab">占总资产</span><span class="track"><i style="width:${pct}%"></i></span><span class="pct">${fmt(pct,1)}%</span></div></div></div><div class="mix-foot" style="padding-top:2px"><div><span class="mix-foot-l">持仓市值</span><span class="mix-foot-v">¥${fmt(mv)}</span></div><div><span class="mix-foot-l">闲钱</span><span class="mix-foot-v">${idleTxt}</span></div></div>${fx}</div>`;
  };
  if(!accs.length){
    box.innerHTML=card('', inv.value, 0, '¥'+fmt(0), 'CNY', S.positions.filter(p=>(+p.qty||0)>1e-10).length);
    return;
  }
  box.innerHTML=accs.map(a=>{
    const mv=accountMvCNY(a), idle=idleCNY(a), cur=accCurrency(a);
    const idleTxt=cur==='CNY'?('¥'+fmt(idleCash(a))):money(idleCash(a),cur);
    return card(esc(a.name), mv, idle, idleTxt, cur, positionsOf(a).filter(p=>(+p.qty||0)>1e-10).length);
  }).join('');
}
function renderAssetMix(id, withDebt){
  const el=byId(id); if(!el) return;
  const t=assetTotals();
  const n=S.positions.filter(p=>(+p.qty||0)>1e-10).length;
  const debt=debtValue();
  const tot=t.assets||1;
  const row=(ch,bg,name,sub,v)=>{
    const pct=v/tot*100;
    return `<div class="mix-row"><span class="chip" style="background:${bg}">${ch}</span><div class="mix-main"><div class="mix-top"><div class="mix-l"><div class="mix-nm">${name}</div>${sub?`<div class="mix-sub">${sub}</div>`:''}</div><div class="mix-r"><span class="mix-amt">¥${fmt(v)}</span><span class="chev">›</span></div></div><div class="mix-track"><span class="track-lab">占总资产</span><span class="track"><i style="width:${pct}%"></i></span><span class="pct">${fmt(pct,1)}%</span></div></div></div>`;
  };
  el.innerHTML=`<div class="mix-total"><span>总资产</span><b>¥${fmt(t.assets)}</b></div>`
    +row('投','var(--c-stock)','投资持仓',n+' 只 · 持仓收益 <span class="'+(t.inv.cum>=0?'up':'down')+'">'+fmtP(t.inv.cum)+'</span>',t.mv)
    +row('闲','var(--c-cash)','投资闲钱',investAccounts().length+' 个投资账户',t.idle)
    +(fxAccounts().length?row('外','var(--c-fx)','外汇交易',fxAccounts().length+' 个外汇账户',t.fx):'')
    +row('其','var(--c-other)','其他账户','',t.other)
    +(withDebt?`<div class="mix-foot"><div><span class="mix-foot-l">待还</span><span class="mix-foot-v down">¥${fmt(debt)}</span></div><div><span class="mix-foot-l">持仓数</span><span class="mix-foot-v">${n}</span></div></div>`:'');
}

// ===== 每日收盘自动记录（替代手动「标记收盘」）=====
// 记录按「交易日」存：例如 30 号 6:00 后打开，会写入 29 号的记录 = 29 号 A股/港股收盘 + 29 号基金净值 + 29 号美股（北京 30 号凌晨收盘）。
// 每只持仓用自己市场的日K/净值历史判断是否开市：没有当天K线/净值 = 休市，不计入；所有市场都休市的日子不写记录。
const BJ=8*3600e3;
function bjDate(ms){ return new Date(ms+BJ).toISOString().slice(0,10); }
function addDays(ds,n){ return new Date(Date.parse(ds+'T00:00:00Z')+n*864e5).toISOString().slice(0,10); }
function qtyAt(p,ds){ ensureTrades(p); let q=0; // 收盘后数量：按生效日算，与 qtyEOD 一致（每日收盘记录与今日盈亏同口径）
  for(const t of p.trades){ if(String(effDateOf(t,p.type))>ds) continue; q+=t.side==='sell'?-(+t.qty||0):(+t.qty||0); }
  return Math.max(0,q); }
async function fetchBars(p){ // 返回 {日期: 收盘价/净值}
  const code=p.symbolNorm||normSym(p.symbol,p.type); if(!code) return null;
  const pick=(o,k)=>{ const d=o&&o.data&&o.data[k]; return d&&(d.qfqday||d.day)||[]; };
  if(p.type==='fund'){
    const r=await fetch('https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList?FCODE='+code+'&pageIndex=1&pagesize=40&deviceid=1&plat=Iphone&product=EFund&version=6.5.5',{cache:'no-store'});
    const d=await r.json(); const m={}; (d.Datas||[]).forEach(x=>{ const v=parseFloat(x.DWJZ); if(v) m[x.FSRQ]=v; }); return m;
  }
  if(p.type!=='stock'&&p.type!=='other') return null;
  const u=k=>'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='+k+',day,,,40,qfq';
  let k=code, j=await (await fetch(u(k),{cache:'no-store'})).json(), bars=pick(j,k);
  if(/^us/.test(code)&&bars.length<5){ // 美股需带交易所后缀（如 usAAPL.OQ）才有完整日K
    const full=j&&j.data&&j.data[k]&&j.data[k].qt&&(j.data[k].qt[k]||[])[2];
    if(full&&full.includes('.')){ k='us'+full; j=await (await fetch(u(k),{cache:'no-store'})).json(); bars=pick(j,k); }
  }
  const m={}; bars.forEach(b=>{ const v=parseFloat(b[2]); if(v) m[b[0]]=v; }); return m;
}
/** 单只持仓某日的日盈亏（收盘记录用，与 calcPos 同口径）：
 *  期末市值 − 期初市值 − 当天买入成本 + 当天卖出所得。
 *  休市日（hasBar 为假）买入成本不计：当天没行情，买入不能算成一笔 −buyCost 的亏损。
 *  休市日且有昨收时只计卖出的实现部分（卖出所得 − 卖出份数×昨收），买入不贡献；
 *  否则旧仓整个市值会被当成亏损扣掉（周六买 10 股会算出 −6560 的假亏损）。无昨收时保持原行为。
 *  基金当天生效的买入还是待确认的：期末数量去掉这部分，买入成本也不扣（执行价就是当天净值）。 */
function closeDay(qe, qs, prevPx, hasBar, px, fl, type){
  const qc=qe - (type==='fund' ? fl.buyQ : 0);
  const buyCostEff=(type==='fund' ? 0 : fl.buyCost);
  if(!hasBar && prevPx!=null) return fl.sellProceeds - fl.sellQ*prevPx;
  return (qc*(hasBar?px:0)) - qs*(prevPx!=null?prevPx:0) - (hasBar?buyCostEff:0) + fl.sellProceeds;
}
let autoBusy=false;
async function autoDailyClose(force){
  if(autoBusy||!S.positions.length) return; const now=Date.now();
  const bjH=new Date(now+BJ).getUTCHours();
  const end=addDays(bjDate(now), bjH>=23?0:bjH>=6?-1:-2); // 基金净值最迟当天 23:00 前出：23:00 后打开，当天就能记
  if(!force && S.autoClose && S.autoClose.end===end && S.autoClose.v===2 && now-S.autoClose.at<30*60e3) return;
  if(needsHistoryRepair()) force=true;
  autoBusy=true;
  try{
    const autos=S.history.filter(h=>h.auto).map(h=>h.date).sort();
    let start=autos.length?addDays(autos[autos.length-1],-4):addDays(end,-7); // 近 5 天自动记录会重算（基金净值晚到也能补上）
    if(start<addDays(end,-30)) start=addDays(end,-30);
    await fetchRates();
    const bars={};
    /* 只给持仓中、或在重算窗口内持有/成交过的标的拉日K；
       早已清仓的历史标的不再请求。同一标的只拉一次。 */
    const needBars=p=>{
      if((+p.qty||0)>1e-10) return true;
      ensureTrades(p);
      if(qtyStart(p,start)>0) return true;
      return (p.trades||[]).some(t=>{ const d=String(effDateOf(t,p.type)); return d>=start&&d<=end; });
    };
    const barsCache={};
    await Promise.all(S.positions.map(async p=>{
      if(!needBars(p)){ bars[p.id]=null; return; }
      const key=p.type+'|'+(p.symbolNorm||normSym(p.symbol,p.type));
      try{
        if(!barsCache[key]) barsCache[key]=fetchBars(p);
        bars[p.id]=await barsCache[key];
      }catch(e){ bars[p.id]=undefined; }
    }));
    const failed=S.positions.filter(p=>bars[p.id]===undefined).length;
    let wrote=0;
    for(let T=start; T<=end; T=addDays(T,1)){
      const old=S.history.find(h=>h.date===T);
      if(old&&!old.auto) continue; // 保留以前手动标记的记录
      const details=[]; let total=0, value=0, open=false;
      for(const p of S.positions){
        const m=bars[p.id];
        if(m===undefined){ const od=old&&old.details&&old.details.find(d=>d.id===p.id); if(od){ details.push(od); total+=od.dayPnl||0; value+=od.value||0; open=true; } continue; }
        if(!m) continue;
        const qs=qtyStart(p,T), qe=qtyAt(p,T), fl=dayFlow(p,T);
        const ds=Object.keys(m).sort();
        const hasBar=ds.includes(T);
        if(!hasBar && !fl.buyQ && !fl.sellQ) continue; // 该市场休市且无成交
        open=true;
        const prevD=ds.filter(d=>d<T).pop();
        const px=hasBar?m[T]:(prevD!=null?m[prevD]:null);
        if(px!=null && qe>0) value+=toCNY(qe*px,p.currency);
        if(qs>0 && prevD==null && !fl.buyQ && !fl.sellQ) continue;
        const day=toCNY(closeDay(qe, qs, prevD!=null?m[prevD]:null, hasBar, hasBar?m[T]:null, fl, p.type), p.currency);
        total+=day;
        details.push({id:p.id,name:p.name||p.symbol,type:p.type,symbol:p.symbolNorm||p.symbol,dayPnl:day,value:px!=null&&qe?toCNY(qe*px,p.currency):0,price:hasBar?m[T]:null,prev:prevD!=null?m[prevD]:null,qty:qe,qtyStart:qs});
      }
      if(!open) continue;
      details.sort((a,b)=>Math.abs(b.dayPnl||0)-Math.abs(a.dayPnl||0));
      const rec={date:T,totalPnl:total,totalValue:value,details,auto:true,updatedAt:now};
      const i=S.history.findIndex(h=>h.date===T);
      if(i>=0) S.history[i]=rec; else S.history.push(rec);
      wrote++;
    }
    S.history.sort((a,b)=>a.date.localeCompare(b.date));
    if(S.history.length>400) S.history=S.history.slice(-400);
    S.autoClose={end,at:now,failed,v:2};
    save('cache'); renderAll();
  }finally{ autoBusy=false; renderAutoU(); }
}
function needsHistoryRepair(){ return !S.autoClose || S.autoClose.v!==2; }
function renderAutoU(){ const e=byId('autoU'); if(!e) return; const a=S.autoClose;
  e.textContent=a?`收盘盈亏已自动记录到 ${a.end}${a.failed?`（${a.failed} 只行情获取失败，下次打开重试）`:''}`:'每天 6:00 后打开自动记录收盘盈亏；23:00 后打开可记当天'; }
// 汇率显示：值 + 更新时间 + 来源；从未拉到过时只显示初始值并注明未记录更新时间
function renderRates(){
  const e=byId('rateU'); if(!e) return;
  const r=S.rates||{};
  e.textContent=`汇率 USD ${fmtRate(r.USD)} · HKD ${fmtRate(r.HKD)}（${r.updatedAt?rateTimeStr(r.updatedAt)+(r.source?' · '+r.source:''):'未记录更新时间'}）`;
}

function lastDayOf(ym){
  const p=String(ym||'').split('-');
  const y=+p[0]||0, m=+p[1]||1;
  return ym+'-'+String(new Date(y,m,0).getDate()).padStart(2,'0');
}
function accountDeltaList(){
  const ev=[];
  (S.ledger||[]).forEach(t=>{
    if(!t||!t.accId||!t.date) return;
    const acc=S.accounts.find(a=>a.id===t.accId);
    if(!acc||isInvestAcc(acc)||isFxAcc(acc)) return;
    if(t.type==='expense') ev.push({key:'led:'+t.id, accId:t.accId, date:t.date, ts:t.createdAt||0, delta:-(+t.amount||0)});
    else if(t.type==='income') ev.push({key:'led:'+t.id, accId:t.accId, date:t.date, ts:t.createdAt||0, delta:+(+t.amount||0)});
  });
  (S.transfers||[]).forEach(t=>{
    if(!t||!t.date||!t.fromId||!t.toId) return;
    ev.push({key:'xfer:'+t.id+':from', accId:t.fromId, date:t.date, ts:t.ts||0, delta:-(+t.amount||0)});
    ev.push({key:'xfer:'+t.id+':to', accId:t.toId, date:t.date, ts:t.ts||0, delta:+(t.amountIn!=null?+t.amountIn:+t.amount||0)});
  });
  (S.accounts||[]).forEach(a=>{
    ((a.fx&&a.fx.flows)||[]).forEach(f=>{
      if(!f||!f.applied||!f.otherId||!f.date) return;
      ev.push({key:'fxf:'+f.id, accId:f.otherId, date:f.date, ts:0, delta:+f.appliedDelta||0});
    });
  });
  ev.sort((a,b)=>String(a.date).localeCompare(String(b.date))||(a.ts||0)-(b.ts||0));
  return ev;
}
function balanceTrail(){
  const events=accountDeltaList();
  const sum={};
  events.forEach(e=>{ sum[e.accId]=(sum[e.accId]||0)+e.delta; });
  const run={};
  (S.accounts||[]).forEach(a=>{
    const cur=isInvestAcc(a)?0:(+a.balance||0);
    run[a.id]=cur-(sum[a.id]||0);
  });
  const map={};
  events.forEach(e=>{
    const before=run[e.accId]||0;
    const after=before+e.delta;
    run[e.accId]=after;
    (map[e.key]=map[e.key]||[]).push({accId:e.accId, before, after});
  });
  return map;
}
function balNoteHtml(row){
  if(!row||!isFinite(+row.before)||!isFinite(+row.after)) return '';
  return `<div class="balnote">原总资产 ¥${fmt(row.before)}</div><div class="balnote">总资产 ¥${fmt(row.after)}</div>`;
}
function balToastText(row){
  if(!row||!isFinite(+row.before)||!isFinite(+row.after)) return '';
  return '原总资产 ¥'+fmt(row.before)+' 总资产 ¥'+fmt(row.after);
}
/** 一笔记录对总资产的净影响（人民币）。转账和按成本买卖只动自己的钱，差额只剩手续费或实现盈亏。 */
function assetEffectList(){
  const ev=[];
  (S.ledger||[]).forEach(t=>{
    if(!t||!t.id||!t.date) return;
    let effect=0;
    if(t.type==='income'||t.type==='expense'){
      const acc=S.accounts.find(a=>a.id===t.accId);
      if(acc&&!isInvestAcc(acc)&&!isFxAcc(acc)){
        const cny=toCNY(+t.amount||0, accCurrency(acc));
        effect=t.type==='income'?cny:-cny;
      }
    }
    ev.push({key:'led:'+t.id, date:t.date, ts:t.createdAt||0, effect});
  });
  (S.transfers||[]).forEach(t=>{
    if(!t||!t.id||!t.date) return;
    ev.push({key:'xfer:'+t.id, date:t.date, ts:t.ts||0, effect:0});
  });
  (S.positions||[]).forEach(p=>{
    ensureTrades(p);
    const cur=p.currency||'CNY';
    const tr=p.trades.slice().sort((a,b)=>(a.side==='base'?-1:b.side==='base'?1:0)||String(a.date).localeCompare(String(b.date))||((a.ts||0)-(b.ts||0)));
    let qty=0, gross=0;
    tr.forEach(t=>{
      if(!t||!t.id||!t.date) return;
      const q=+t.qty||0, pr=+t.price||0, f=+t.fee||0;
      let effect=0;
      if(t.side==='sell'){
        const avg=qty?gross/qty:0;
        const sq=Math.min(q, qty);
        effect=toCNY(sq*(pr-avg)-f, cur);
        gross-=avg*sq; qty=Math.max(0, qty-sq);
      }else{
        effect=toCNY(q*pr-f, cur);
        qty+=q; gross+=q*pr;
      }
      ev.push({key:'tr:'+p.id+':'+t.id, date:t.date, ts:t.ts||(t.side==='base'?1:0), effect});
    });
  });
  fxAccounts().forEach(a=>{
    const fx=a.fx||{};
    (fx.days||[]).forEach(d=>{
      if(!d||!d.date) return;
      ev.push({key:'fxd:'+a.id+':'+d.date, date:d.date, ts:8e15, effect:+d.pnlCNY||0});
    });
    (fx.flows||[]).forEach(f=>{
      if(!f||!f.id||!f.date) return;
      const effect=f.otherId?0:toCNY(+f.amountUSD||0, 'USD');
      ev.push({key:'fxf:'+f.id, date:f.date, ts:1, effect});
    });
  });
  return ev;
}
function fxCnyAsOf(date){
  let s=0;
  fxAccounts().forEach(a=>{
    let usd=+a.balance||0;
    const fx=a.fx||{};
    (fx.days||[]).forEach(d=>{ if(d&&d.date>date) usd-=(+d.pnlUSD||0); });
    (fx.flows||[]).forEach(f=>{ if(f&&f.date>date) usd-=(+f.amountUSD||0); });
    s+=toCNY(usd, 'USD');
  });
  return s;
}
/** 那天收盘时的总资产。优先用已冻结的月末快照，否则用当日持仓市值加回推的账户余额。 */
function closingAssets(date){
  if(!date||date>=today()) return null;
  const months=S.assetMonths||[];
  const saved=months.find(m=>m&&m.frozen&&m.asOf===date&&m.source!=='history'&&isFinite(+m.assets));
  if(saved) return roundMoney(+saved.assets);
  const h=(S.history||[]).find(x=>x&&x.date===date);
  if(h) return roundMoney(cnyBalances(balancesAsOf(date))+(+h.totalValue||0)+fxCnyAsOf(date));
  const back=months.find(m=>m&&m.frozen&&m.asOf===date&&isFinite(+m.assets));
  return back?roundMoney(+back.assets):null;
}
/** 从当前总资产按每笔净影响往回推。有当天收盘总资产时，以它为准，避免行情涨跌把前几天带偏。 */
function assetTrail(){
  const by={};
  assetEffectList().forEach(e=>{ (by[e.date]||(by[e.date]=[])).push(e); });
  const map={};
  let carried=roundMoney(assetTotals().assets);
  const todayStr=today();
  Object.keys(by).sort().reverse().forEach(date=>{
    let cursor;
    if(date>=todayStr) cursor=carried;
    else { const anchor=closingAssets(date); cursor=anchor==null?carried:anchor; }
    by[date].slice().sort((a,b)=>(b.ts||0)-(a.ts||0)||String(b.key).localeCompare(String(a.key))).forEach(e=>{
      const after=cursor, before=after-e.effect;
      cursor=before;
      map[e.key]={before:roundMoney(before), after:roundMoney(after)};
    });
    carried=roundMoney(cursor);
  });
  return map;
}
function balancesAsOf(date){
  const later={};
  accountDeltaList().forEach(e=>{ if(e.date>date) later[e.accId]=(later[e.accId]||0)+e.delta; });
  const m={};
  (S.accounts||[]).forEach(a=>{
    if(isFxAcc(a)||isInvestAcc(a)) return;
    const cur=+a.balance||0;
    m[a.id]=cur-(later[a.id]||0);
  });
  return m;
}
function cnyBalances(map){
  let s=0;
  (S.accounts||[]).forEach(a=>{ if(map[a.id]==null) return; s+=toCNY(map[a.id], accCurrency(a)); });
  return s;
}
function captureAssetMonths(){
  S.assetMonths=Array.isArray(S.assetMonths)?S.assetMonths:[];
  const ym=today().slice(0,7);
  let changed=false;
  S.assetMonths.forEach(m=>{ if(m&&m.ym<ym&&!m.frozen){ m.frozen=true; m.label=''; changed=true; } });
  const have={}; S.assetMonths.forEach(m=>{ if(m&&m.ym) have[m.ym]=1; });
  const lastHist={};
  (S.history||[]).forEach(h=>{
    if(!h||!h.date) return;
    const k=h.date.slice(0,7);
    if(!lastHist[k]||h.date>lastHist[k].date) lastHist[k]={date:h.date, value:+h.totalValue||0};
  });
  Object.keys(lastHist).sort().forEach(k=>{
    if(k>=ym||have[k]) return;
    const asOf=lastHist[k].date;
    const assets=roundMoney(cnyBalances(balancesAsOf(asOf))+lastHist[k].value);
    S.assetMonths.push({ym:k, asOf, assets, frozen:true, source:'history'});
    changed=true;
  });
  const live=roundMoney(assetTotals().assets);
  const cur=S.assetMonths.find(m=>m&&m.ym===ym);
  if(!cur){ S.assetMonths.push({ym, asOf:today(), assets:live, frozen:false, source:'live'}); changed=true; }
  else if(cur.asOf!==today()||Math.abs((+cur.assets||0)-live)>0.009||cur.frozen){
    cur.asOf=today(); cur.assets=live; cur.frozen=false; cur.source='live'; changed=true;
  }
  S.assetMonths.sort((a,b)=>String(a.ym).localeCompare(String(b.ym)));
  if(changed) save('cache');
}
function renderMonthAssets(){
  const sc=byId('monthScroll'); if(!sc) return;
  captureAssetMonths();
  const rows=(S.assetMonths||[]).slice();
  const sub=byId('monthAssetSub');
  if(sub) sub.textContent=rows.length?rows.length+' 个月':'总资产';
  if(!rows.length){ sc.innerHTML='<div class="empty">还没有月末资产</div>'; return; }
  const max=Math.max.apply(null, rows.map(r=>Math.abs(+r.assets||0)).concat([1]));
  sc.innerHTML=rows.map((r,i)=>{
    const prev=i?rows[i-1]:null;
    const h=Math.max(4, Math.round((Math.abs(+r.assets||0)/max)*96));
    let chg='<div class="chg" style="color:var(--muted)">—</div>';
    if(prev&&isFinite(+prev.assets)){
      const d=(+r.assets||0)-(+prev.assets||0);
      const pct=Math.abs(+prev.assets)>0.009?d/Math.abs(+prev.assets)*100:null;
      const cls=d>0?'up':(d<0?'down':'');
      const sign=d>0?'+':(d<0?'-':'');
      chg=`<div class="chg ${cls}">${sign}¥${fmt(Math.abs(d))}</div>`+(pct==null?'':`<div class="chg ${cls}">${sign}${fmt(Math.abs(pct),1)}%</div>`);
    }
    const label=r.frozen?r.ym:'本月至今';
    const asOf=r.frozen?(r.asOf||lastDayOf(r.ym)):r.asOf;
    return `<div class="mcol"><div class="mbar" style="height:${h}px"></div><div class="ym">${esc(label)}</div><div class="tagline">${esc(asOf||'')}</div><div class="v">¥${fmt(r.assets)}</div>${chg}</div>`;
  }).join('');
  requestAnimationFrame(()=>{ sc.scrollLeft=sc.scrollWidth; });
}

// ===== Render =====
function figHTML(text){
  const s=String(text), k=s.lastIndexOf('.');
  if(k<0) return esc(s);
  return esc(s.slice(0,k))+'<span class="fig-dec">'+esc(s.slice(k))+'</span>';
}
function tweenFig(el, n, text, yuan){
  if(!el) return;
  const reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const from=el._n;
  if(reduce||n==null||!isFinite(n)||(from!=null&&Math.abs(from-n)<0.005)){ el._n=isFinite(n)?n:null; el.innerHTML=figHTML(text); return; }
  cancelAnimationFrame(el._raf);
  const start=from==null?0:from, t0=performance.now();
  const step=now=>{
    const k=Math.min(1,(now-t0)/520), e=1-Math.pow(1-k,3), v=start+(n-start)*e;
    el.innerHTML=figHTML(yuan?('¥'+fmt(v)):((v>=0?'+':'')+fmt(v)));
    if(k<1) el._raf=requestAnimationFrame(step); else { el._n=n; el.innerHTML=figHTML(text); }
  };
  el._raf=requestAnimationFrame(step);
}
// ===== 投资 → 合约（公开行情。平仓净盈亏记一次。不进持仓市值 / 账本收支 / 外汇）=====
// 只请求 Gate 公开行情：contracts、funding_rate、mark_ 的 1 分钟 K 线。
// 不读账户、持仓、委托、成交、资金流水，也不保存密钥。
const GF_API = 'https://api.gateio.ws/api/v4';
const GF_EST_LABEL = '估计（公开费率 × 标记价近似 × 手工仓位）';
const GF_NEAR_SEC = 5;
const GF_SHOW = 6;
let gfBusy = false, gfStatusText = '', gfNameList = null, gfNameP = null, gfMore = {};
let gfJob = null, gfAutoStop = false, gfAutoErr = '', gfAutoN = 0;

function gfEnsure(){ if(!Array.isArray(S.gateFunding)) S.gateFunding=[]; return S.gateFunding; }
function gfLegs(){ return gfEnsure().filter(x=>x&&x.kind==='leg'); }
function gfFees(){ return gfEnsure().filter(x=>x&&x.kind==='fee'); }
function gfRows(){ return gfEnsure().filter(x=>x&&x.kind==='row'); }
function gfMeta(){ return gfEnsure().find(x=>x&&x.kind==='meta')||{kind:'meta',at:null,error:'',gaps:[],specs:{}}; }
function gfNormContract(raw){
  let s=String(raw||'').trim().toUpperCase().replace(/[\s-]+/g,'_').replace(/_+/g,'_');
  if(!s) return '';
  if(s.indexOf('_')<0) s+='_USDT';
  if(!/_USDT$/.test(s)) return '';
  const base=s.slice(0,-5);
  if(!base || !/^[\u4e00-\u9fffA-Z0-9]+$/.test(base)) return '';
  return s;
}
function gfAllowed(path){
  try{
    const u=new URL(GF_API+path);
    if(u.origin!=='https://api.gateio.ws') return false;
    const prefix='/api/v4/futures/usdt/';
    if(u.pathname.indexOf(prefix)!==0) return false;
    const rest=decodeURIComponent(u.pathname.slice(prefix.length));
    const keys=Array.from(u.searchParams.keys());
    const digit=k=>{ const v=u.searchParams.get(k); return v==null||/^\d+$/.test(v); };
    if(rest==='contracts') return u.search==='';
    if(rest.indexOf('contracts/')===0){
      const name=rest.slice('contracts/'.length);
      return gfNormContract(name)===name && u.search==='';
    }
    if(rest==='funding_rate'){
      const c=u.searchParams.get('contract');
      if(gfNormContract(c)!==c || u.searchParams.get('limit')!=='1000') return false;
      if(!digit('to')||!digit('from')) return false;
      return keys.every(k=>k==='contract'||k==='limit'||k==='to'||k==='from');
    }
    if(rest==='candlesticks'){
      const c=u.searchParams.get('contract')||'';
      if(c.indexOf('mark_')!==0 || gfNormContract(c.slice(5))!==c.slice(5)) return false;
      if(u.searchParams.get('interval')!=='1m') return false;
      if(!/^\d+$/.test(u.searchParams.get('from')||'')||!/^\d+$/.test(u.searchParams.get('to')||'')) return false;
      return keys.every(k=>k==='contract'||k==='interval'||k==='from'||k==='to');
    }
    return false;
  }catch(e){ return false; }
}
function gfHitErr(session, path, msg){
  if(!session) return;
  const key=String(path).split('?')[0]+'|'+msg;
  session.errs=session.errs||{};
  session.errs[key]=(session.errs[key]||0)+1;
  if(session.errs[key]>=2){ const err=new Error(msg); err.stop=true; throw err; }
}
async function gfGet(path, session){
  if(!gfAllowed(path)) throw new Error('接口不在允许范围内');
  let res;
  try{ res=await fetch(GF_API+path,{cache:'no-store',mode:'cors'}); }
  catch(e){ const msg=(e&&e.message)||'网络失败'; gfHitErr(session,path,msg); throw new Error(msg); }
  if(!res.ok){
    let detail='';
    try{ const j=await res.json(); detail=(j&&(j.message||j.label))||''; }catch(e2){}
    const msg='HTTP '+res.status+(detail?' '+detail:'');
    gfHitErr(session,path,msg); throw new Error(msg);
  }
  try{ return await res.json(); }
  catch(e){ gfHitErr(session,path,'返回不是 JSON'); throw new Error('返回不是 JSON'); }
}
function gfChanges(leg){
  return ((leg&&leg.changes)||[]).filter(c=>c&&isFinite(+c.t)).slice().sort((a,b)=>(+a.t)-(+b.t)||String(a.id).localeCompare(String(b.id)));
}
function gfSizeAt(leg, t){
  let size=0;
  for(const c of gfChanges(leg)){ if(+c.t>+t) break; size=+c.size||0; }
  return size>0?size:0;
}
function gfNearSec(leg, t){
  let best=null;
  gfChanges(leg).forEach(c=>{ const dt=Math.abs(+c.t-+t); if(dt<=GF_NEAR_SEC && (best==null||dt<best)) best=dt; });
  return best;
}
function gfPositionValue(mark, size, quanto){
  if(mark==null || !isFinite(+mark) || !(+mark>0) || !(+size>0) || !(+quanto>0)) return null;
  return +mark * +size * +quanto;
}
function gfEstimate(side, mark, size, quanto, rate){
  const value=gfPositionValue(mark, size, quanto);
  if(value==null || !isFinite(+rate)) return null;
  const sign=side==='short'?1:-1;
  return sign * value * (+rate);
}
function gfContractsFromInput(input, unit, quanto){
  const n=+input;
  if(!isFinite(n) || n<0) return null;
  if(unit==='coin'){ if(!(+quanto>0)) return null; return n/+quanto; }
  return n;
}
function gfHasActual(row){ return !!(row && row.actual!=null && row.actual!=='' && isFinite(+row.actual)); }
function gfRecalcCny(row){
  const basis=gfHasActual(row)?+row.actual:(row.estimated!=null && isFinite(+row.estimated)?+row.estimated:null);
  row.pnlCNY=(basis==null || !(+row.rateUSDT>0))?null:roundMoney(basis*+row.rateUSDT);
}
function gfGap(leg, history){
  const ch=gfChanges(leg);
  if(!ch.length || !history || !history.length) return null;
  const openAt=+ch[0].t;
  let oldest=null;
  history.forEach(h=>{ const t=+h.t; if(isFinite(t)&&(oldest==null||t<oldest)) oldest=t; });
  if(oldest==null || !(openAt<oldest)) return null;
  return {contract:leg.contract, openAt, oldest};
}
function gfBuildLegRows(leg, history, markOpens, quantoNow, rateNow, prevById){
  const rows=[], seen={};
  (history||[]).forEach(h=>{
    const t=+h.t, r=+h.r;
    if(!isFinite(t) || !isFinite(r) || seen[t]) return;
    seen[t]=1;
    const size=gfSizeAt(leg, t);
    if(!(size>0)) return;
    const id=leg.id+':'+t;
    const prev=prevById&&prevById[id];
    const minute=Math.floor(t/60)*60;
    let mark=null, markSrc='', quanto=(+quantoNow>0?+quantoNow:null), rateUSDT=(+rateNow>0?+rateNow:null), actual=null, excluded=false;
    if(prev){
      if(+prev.quanto>0) quanto=+prev.quanto;
      if(+prev.rateUSDT>0) rateUSDT=+prev.rateUSDT;
      if(gfHasActual(prev)) actual=+prev.actual;
      excluded=!!prev.excluded;
      if(prev.mark!=null && isFinite(+prev.mark) && +prev.mark>0){ mark=+prev.mark; markSrc=prev.markSrc||'candle'; }
    }
    if(mark==null && markOpens && markOpens[minute]!=null && isFinite(+markOpens[minute]) && +markOpens[minute]>0){
      mark=+markOpens[minute]; markSrc='candle';
    }
    const estimated=gfEstimate(leg.side, mark, size, quanto, r);
    const basis=actual!=null?actual:estimated;
    let pnlCNY=(basis==null || !(+rateUSDT>0))?null:roundMoney(basis*rateUSDT);
    if(prev && prev.pnlCNY!=null && basis!=null && +prev.rateUSDT>0 && Math.abs(+prev.rateUSDT-+rateUSDT)<1e-12){
      const prevBasis=gfHasActual(prev)?+prev.actual:(prev.estimated!=null && isFinite(+prev.estimated)?+prev.estimated:null);
      if(prevBasis!=null && Math.abs(prevBasis-basis)<1e-8) pnlCNY=+prev.pnlCNY;
    }
    const near=gfNearSec(leg, t);
    rows.push({kind:'row',id,legId:leg.id,contract:leg.contract,t,r,size,quanto,mark,markSrc,estimated,actual,rateUSDT,pnlCNY,excluded,near:near!=null,nearSec:near});
  });
  return rows;
}
function gfRetouchRow(prev, leg){
  if(!prev || !leg) return null;
  const size=gfSizeAt(leg, prev.t);
  if(!(size>0)) return null;
  const estimated=gfEstimate(leg.side, prev.mark, size, prev.quanto, prev.r);
  const actual=gfHasActual(prev)?+prev.actual:null;
  const basis=actual!=null?actual:estimated;
  let pnlCNY=(basis==null || !(+prev.rateUSDT>0))?null:roundMoney(basis*+prev.rateUSDT);
  const prevBasis=gfHasActual(prev)?+prev.actual:(prev.estimated!=null && isFinite(+prev.estimated)?+prev.estimated:null);
  if(prev.pnlCNY!=null && prevBasis!=null && basis!=null && Math.abs(prevBasis-basis)<1e-8) pnlCNY=+prev.pnlCNY;
  const near=gfNearSec(leg, prev.t);
  return {kind:'row',id:prev.id,legId:leg.id,contract:leg.contract,t:+prev.t,r:+prev.r,size,quanto:+prev.quanto,mark:prev.mark,markSrc:prev.markSrc||'',estimated,actual,rateUSDT:+prev.rateUSDT,pnlCNY,excluded:!!prev.excluded,near:near!=null,nearSec:near};
}
function gfSummarize(rows, fees){
  let funding=0, fundingCny=0, actN=0, estN=0, missing=0, excluded=0;
  (rows||[]).forEach(row=>{
    if(!row || row.excluded){ if(row&&row.excluded) excluded++; return; }
    if(gfHasActual(row)){ funding+=+row.actual; actN++; if(row.pnlCNY!=null && isFinite(+row.pnlCNY)) fundingCny+=+row.pnlCNY; }
    else if(row.estimated!=null && isFinite(+row.estimated)){ funding+=+row.estimated; estN++; if(row.pnlCNY!=null && isFinite(+row.pnlCNY)) fundingCny+=+row.pnlCNY; }
    else missing++;
  });
  let feeSum=0;
  (fees||[]).forEach(f=>{ feeSum+=+f.amount||0; });
  return {funding, fundingCny, fees:feeSum, net:funding+feeSum, actN, estN, missing, excluded};
}
function gfFundingLabel(sum){
  if(sum.actN && !sum.estN) return '手工实际';
  if(!sum.actN && sum.estN) return GF_EST_LABEL;
  if(sum.actN && sum.estN) return '有手工实际的按手工实际，其余为'+GF_EST_LABEL;
  return '';
}
function gfRecomputeLocal(){
  const legs=gfLegs();
  const next=[];
  gfRows().forEach(prev=>{
    const leg=legs.find(l=>l.id===prev.legId);
    if(!leg) return;
    const row=gfRetouchRow(prev, leg);
    if(row) next.push(row);
  });
  const rest=gfEnsure().filter(x=>x&&x.kind!=='row');
  S.gateFunding=rest.concat(next);
}
function gfFmtU(n){
  if(n==null || !isFinite(+n)) return '--';
  const v=+n, a=Math.abs(v);
  const d=a>=100?2:a>=0.01?4:6;
  return (v>0?'+':v<0?'-':'')+fmt(a,d)+' USDT';
}
function gfFmtAbsU(n){ if(n==null||!isFinite(+n)) return '--'; const a=Math.abs(+n); return fmt(a, a>=100?2:4)+' USDT'; }
function gfFmtQty(n){
  if(!isFinite(+n)) return '--';
  const x=Math.round(+n*1e8)/1e8;
  if(Math.abs(x-Math.round(x))<1e-8) return fmt(x,0);
  return String(x);
}
function gfFmtPx(n){
  if(n==null || !isFinite(+n)) return '--';
  const a=Math.abs(+n);
  return fmt(+n, a>=1000?2:a>=1?4:8);
}
function gfFmtRate(r){
  if(r==null || !isFinite(+r)) return '--';
  const pct=+r*100, d=Math.abs(pct)>=0.01?4:6;
  return (pct>0?'+':'')+pct.toFixed(d)+'%';
}
function gfTime(sec){
  if(sec==null || !isFinite(+sec)) return '--';
  const d=new Date(+sec*1000), p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function gfToInput(sec){
  const d=new Date((+sec||Date.now()/1000)*1000), p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function gfFromInput(v){ if(!v) return null; const ms=Date.parse(v); return isFinite(ms)?Math.round(ms/1000):null; }
function gfOpenView(leg, spec, liveRate){
  if(!leg || !spec) return null;
  const size=gfSizeAt(leg, Math.floor(Date.now()/1000));
  if(!(size>0)) return null;
  const mark=+spec.mark, quanto=+spec.quanto;
  const value=gfPositionValue(mark, size, quanto);
  if(value==null) return null;
  const rate=+liveRate;
  return {size, mark, quanto, value, rate, cny:rate>0?value*rate:null};
}
function gfLoadNames(){
  if(gfNameList) return Promise.resolve(gfNameList);
  if(!gfNameP) gfNameP=gfGet('/futures/usdt/contracts',{errs:{}}).then(list=>{
    if(!Array.isArray(list)) throw new Error('合约列表无效');
    gfNameList=list.map(c=>c&&c.name).filter(n=>gfNormContract(n)===n).sort((a,b)=>a.localeCompare(b,'zh'));
    return gfNameList;
  }).catch(e=>{ gfNameP=null; throw e; });
  return gfNameP;
}
function gfSearch(q){
  const box=byId('gfSug'); if(!box) return;
  const raw=String(q||'').trim().toUpperCase();
  const paint=list=>{
    const hit=(list||[]).filter(n=>!raw || n.toUpperCase().indexOf(raw)>=0 || n.toUpperCase().indexOf(raw.replace(/_USDT$/,''))>=0).slice(0,8);
    if(!hit.length){ box.style.display='none'; return; }
    box.innerHTML=hit.map(n=>`<button type="button" class="sug" onmousedown="WBAssetAct.gfPick('${esc(n)}')">${esc(n)}</button>`).join('');
    box.style.display='block';
  };
  if(!gfNameList){
    box.style.display='block';
    box.innerHTML='<button type="button" class="sug" disabled>正在读取合约…</button>';
    gfLoadNames().then(list=>{ const el=byId('gfContract'); if(el && el.value===q) paint(list); }).catch(()=>{ box.style.display='none'; });
    return;
  }
  paint(gfNameList);
}
function gfPick(name){
  const el=byId('gfContract'); if(el) el.value=name;
  const box=byId('gfSug'); if(box) box.style.display='none';
}
function gfLookup(contract){
  return gfGet('/futures/usdt/contracts/'+encodeURIComponent(contract),{errs:{}}).then(spec=>{
    if(!spec || typeof spec!=='object' || Array.isArray(spec)) throw new Error('合约数据无效');
    const name=gfNormContract(spec.name||contract);
    if(name!==contract || spec.type!=='direct') throw new Error('只支持 USDT 正向永续');
    if(!(+spec.quanto_multiplier>0)) throw new Error('这个合约没有乘数，没法把币数换成张数');
    spec.name=name;
    return spec;
  });
}
function gfNoteSpec(spec){
  const cur=gfEnsure();
  const prev=cur.find(x=>x&&x.kind==='meta')||{kind:'meta',at:null,error:'',gaps:[],specs:{}};
  const specs=Object.assign({}, prev.specs||{});
  const upcoming=(spec.funding_rate!=null && spec.funding_rate!=='' && isFinite(+spec.funding_rate))?+spec.funding_rate:null;
  specs[spec.name]={name:spec.name, quanto:+spec.quanto_multiplier, mark:+spec.mark_price>0?+spec.mark_price:null, upcoming, next:+spec.funding_next_apply>0?+spec.funding_next_apply:null};
  const rest=cur.filter(x=>!x || x.kind!=='meta');
  rest.push(Object.assign({}, prev, {kind:'meta', specs}));
  S.gateFunding=rest;
}
function gfKnownQuanto(contract){
  const s=gfMeta().specs && gfMeta().specs[contract];
  if(s && +s.quanto>0) return +s.quanto;
  let q=0;
  gfLegs().forEach(l=>{ if(l.contract!==contract) return; gfChanges(l).forEach(c=>{ if(+c.quanto>0) q=+c.quanto; }); });
  return q;
}
function gfReadLev(){
  const s=String(byId('gfLev').value||'').trim();
  if(!s) return null;
  const n=+s;
  return n>0?n:NaN;
}
function gfShowBoxes(mode){
  const head=mode==='leg-new'||mode==='leg-edit';
  const size=mode==='leg-new'||mode==='add';
  const when=mode==='leg-new'||mode==='change'||mode==='close'||mode==='fee'||mode==='add';
  byId('gfHead').style.display=head?'':'none';
  const entry=byId('gfEntryBox'); if(entry) entry.style.display=head?'':'none';
  byId('gfSizeBox').style.display=size?'':'none';
  byId('gfWhenBox').style.display=when?'':'none';
  byId('gfFeeBox').style.display=mode==='fee'?'':'none';
  byId('gfNoteBox').style.display=mode==='fee'?'':'none';
  const close=byId('gfCloseBox'); if(close) close.style.display=mode==='close'?'':'none';
  const addBox=byId('gfAddBox'); if(addBox) addBox.style.display=mode==='add'?'':'none';
  const btn=byId('gfSaveBtn'); if(btn) btn.textContent=mode==='close'?'记录平仓':(mode==='add'?'确定加仓':'保存');
  const lab=byId('gfWhenLab'); if(lab) lab.textContent=mode==='close'?'平仓时间':'时间';
}
function gfOpenLeg(id){
  const leg=id?gfLegs().find(l=>l.id===id):null;
  byId('gfMode').value=leg?'leg-edit':'leg-new';
  byId('gfLegId').value=leg?leg.id:'';
  byId('gfTitle').textContent=leg?(+leg.entryPrice>0?'编辑仓位':'补充开仓价'):'记开仓';
  byId('gfContract').value=leg?leg.contract:'';
  byId('gfSide').value=leg&&leg.side==='short'?'short':'long';
  byId('gfLev').value=leg&&leg.leverage?leg.leverage:'';
  byId('gfEntry').value=leg&&leg.entryPrice?leg.entryPrice:'';
  byId('gfSize').value='';
  byId('gfUnit').value='coin';
  byId('gfWhen').value=gfToInput(Date.now()/1000);
  gfShowBoxes(leg?'leg-edit':'leg-new');
  gfPreview();
  const sug=byId('gfSug'); if(sug) sug.style.display='none';
  openM('gfModal');
}
function gfOpenChange(legId, chgId, closing){
  const leg=gfLegs().find(l=>l.id===legId); if(!leg) return;
  const ch=chgId?(leg.changes||[]).find(c=>c.id===chgId):null;
  byId('gfMode').value='change';
  byId('gfLegId').value=leg.id;
  byId('gfChgId').value=ch?ch.id:'';
  byId('gfTitle').textContent=closing?'平仓':(ch?'改这条数量':'改数量');
  byId('gfUnit').value=ch&&ch.unit==='coin'?'coin':'contracts';
  byId('gfSize').value=closing?'0':(ch?(ch.input!=null?ch.input:ch.size):'');
  byId('gfWhen').value=gfToInput(ch?ch.t:Date.now()/1000);
  gfShowBoxes('change');
  openM('gfModal');
}
function gfOpenAdd(legId){
  const leg=gfLegs().find(l=>l.id===legId); if(!leg) return;
  byId('gfMode').value='add';
  byId('gfLegId').value=leg.id;
  byId('gfChgId').value='';
  byId('gfTitle').textContent='加仓 · '+leg.contract;
  byId('gfAddPrice').value='';
  byId('gfSize').value='';
  byId('gfUnit').value='coin';
  byId('gfWhen').value=gfToInput(Date.now()/1000);
  gfShowBoxes('add');
  gfAddPreview();
  openM('gfModal');
}
function gfAddCalc(leg, addPrice, unit, input){
  const quanto=gfOpenQuanto(leg);
  const held=gfHeldSize(leg);
  const entry=+leg.entryPrice;
  if(!(quanto>0) || !(held>0) || !(entry>0) || !(+addPrice>0)) return null;
  const q=gfResolveQty(unit==='margin'?'margin':(unit==='coin'?'coin':'contracts'), input, +addPrice, quanto, +leg.leverage||0);
  if(!q || !(q.size>0)) return null;
  const baseOld=held*quanto, baseAdd=q.size*quanto;
  const avg=(entry*baseOld + (+addPrice)*baseAdd)/(baseOld+baseAdd);
  return {quanto, held, addSize:q.size, total:held+q.size, avg, baseAdd};
}
function gfAddPreview(){
  if(byId('gfMode')&&byId('gfMode').value!=='add') return;
  const el=byId('gfPreview'); if(!el) return;
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value);
  if(!leg){ el.textContent=''; return; }
  const c=gfAddCalc(leg, +byId('gfAddPrice').value, byId('gfUnit').value, byId('gfSize').value);
  if(!c){ el.textContent='现在：'+gfFmtQty(gfHeldSize(leg))+' 张 · 均价 '+(+leg.entryPrice>0?gfFmtPx(+leg.entryPrice):'未填'); return; }
  el.textContent='加仓后：共 '+gfFmtQty(c.total)+' 张 · '+gfFmtQty(c.total*c.quanto)+' 币 · 均价 '+gfFmtPx(c.avg);
}
async function gfCommitAdd(){
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value); if(!leg) return;
  if(gfCloseByLeg(leg.id)){ toast('这笔已平仓，不能加仓'); return; }
  const addPrice=+byId('gfAddPrice').value;
  if(!(addPrice>0)){ toast('请填写加仓价'); return; }
  const t=gfFromInput(byId('gfWhen').value);
  if(t==null){ toast('请填写加仓时间'); return; }
  const unit=byId('gfUnit').value;
  const c=gfAddCalc(leg, addPrice, unit, byId('gfSize').value);
  if(!c){ toast('数量换算失败。保证金模式需要杠杆。'); return; }
  leg.changes=leg.changes||[];
  leg.changes.push({id:uid(),t,size:c.total,unit,input:+byId('gfSize').value,quanto:c.quanto,kind:'add',price:addPrice,addSize:c.addSize,prevEntry:+leg.entryPrice});
  leg.entryPrice=c.avg;
  closeM('gfModal');
  gfAfterTimeline();
  toast('已加仓 · 共 '+gfFmtQty(c.total)+' 张 · 均价 '+gfFmtPx(c.avg));
}
function gfOpenFee(id, legId){
  const fee=id?gfFees().find(f=>f.id===id):null;
  byId('gfMode').value='fee';
  byId('gfFeeId').value=fee?fee.id:'';
  byId('gfFeeLeg').value=legId||(fee&&fee.legId)||'';
  byId('gfTitle').textContent=fee?'改手续费':'记手续费';
  byId('gfFeeAmt').value=fee?fee.amount:'';
  byId('gfNote').value=fee?(fee.note||''):'';
  byId('gfWhen').value=gfToInput(fee?fee.t:Date.now()/1000);
  gfShowBoxes('fee');
  openM('gfModal');
}
function gfAfterTimeline(){ gfRecomputeLocal(); save(); renderAll(); gfRefresh(); }
async function gfCommitNewLeg(){
  const contract=gfNormContract(byId('gfContract').value);
  if(!contract){ toast('请填写 USDT 永续合约，例如 BTC_USDT'); return; }
  const lev=gfReadLev();
  if(!(lev>0)){ toast('请填写大于 0 的杠杆。杠杆只算保证金，不乘进盈亏和资金费。'); return; }
  const entry=+byId('gfEntry').value;
  if(!(entry>0)){ toast('请填写开仓价。不会自动猜价格。'); return; }
  const unit=byId('gfUnit').value;
  const t=gfFromInput(byId('gfWhen').value);
  if(t==null){ toast('请填写开仓时间'); return; }
  const spec=await gfLookup(contract);
  gfNoteSpec(spec);
  const quanto=+spec.quanto_multiplier;
  const qty=gfResolveQty(unit==='margin'?'margin':(unit==='coin'?'coin':'contracts'), byId('gfSize').value, entry, quanto, lev);
  if(!qty || !(qty.size>0)){ toast('数量换算失败。保证金模式需要开仓价和杠杆。'); return; }
  const side=byId('gfSide').value==='short'?'short':'long';
  S.gateFunding.push({kind:'leg',id:uid(),contract,side,leverage:lev,entryPrice:entry,changes:[{id:uid(),t,size:qty.size,unit,input:+byId('gfSize').value,quanto}]});
  const sug=byId('gfSug'); if(sug) sug.style.display='none';
  closeM('gfModal');
  gfAfterTimeline();
}
async function gfCommitLegEdit(){
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value); if(!leg) return;
  const contract=gfNormContract(byId('gfContract').value);
  if(!contract){ toast('请填写 USDT 永续合约，例如 BTC_USDT'); return; }
  const lev=gfReadLev();
  if(typeof lev==='number' && Number.isNaN(lev)){ toast('杠杆要大于 0，或留空'); return; }
  const entryRaw=byId('gfEntry').value.trim();
  if(entryRaw){ const entry=+entryRaw; if(!(entry>0)){ toast('开仓价要大于 0'); return; } leg.entryPrice=entry; }
  else leg.entryPrice=null;
  if(contract!==leg.contract){ const spec=await gfLookup(contract); gfNoteSpec(spec); }
  leg.contract=contract;
  leg.side=byId('gfSide').value==='short'?'short':'long';
  leg.leverage=lev;
  const sug=byId('gfSug'); if(sug) sug.style.display='none';
  closeM('gfModal');
  gfAfterTimeline();
}
async function gfCommitChange(){
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value); if(!leg) return;
  const rawUnit=byId('gfUnit').value;
  const unit=rawUnit==='coin'?'coin':(rawUnit==='margin'?'margin':'contracts');
  const t=gfFromInput(byId('gfWhen').value);
  if(t==null){ toast('请填写时间'); return; }
  const chgId=byId('gfChgId').value;
  const prev=chgId?(leg.changes||[]).find(c=>c.id===chgId):null;
  let quanto=prev&&+prev.quanto>0?+prev.quanto:gfKnownQuanto(leg.contract);
  if(!(quanto>0)){ const spec=await gfLookup(leg.contract); gfNoteSpec(spec); quanto=+spec.quanto_multiplier; }
  const qty=gfResolveQty(unit, byId('gfSize').value, +leg.entryPrice||0, quanto, +leg.leverage||0);
  if(!qty){ toast('数量换算失败。保证金需要开仓价和杠杆。'); return; }
  const rec={id:prev?prev.id:uid(),t,size:qty.size,unit,input:+byId('gfSize').value,quanto:quanto||0};
  if(prev) Object.assign(prev, rec); else leg.changes.push(rec);
  closeM('gfModal');
  gfAfterTimeline();
}
async function gfCommitFee(){
  const amt=+byId('gfFeeAmt').value;
  if(!isFinite(amt)){ toast('请填写金额，支出为负，返佣为正'); return; }
  const t=gfFromInput(byId('gfWhen').value);
  if(t==null){ toast('请填写时间'); return; }
  const note=byId('gfNote').value.trim();
  const id=byId('gfFeeId').value;
  const legId=byId('gfFeeLeg').value;
  if(id){ const fee=gfFees().find(f=>f.id===id); if(!fee) return; fee.amount=amt; fee.t=t; fee.note=note; if(legId) fee.legId=legId; }
  else gfEnsure().push({kind:'fee',id:uid(),t,amount:amt,note,legId:legId||''});
  closeM('gfModal');
  save(); renderAll();
}
async function gfSaveModal(){
  const btn=byId('gfSaveBtn');
  if(btn) btn.disabled=true;
  try{
    const mode=byId('gfMode').value;
    if(mode==='fee') await gfCommitFee();
    else if(mode==='close') await gfCommitClose();
    else if(mode==='add') await gfCommitAdd();
    else if(mode==='change') await gfCommitChange();
    else if(mode==='leg-edit') await gfCommitLegEdit();
    else await gfCommitNewLeg();
  }catch(e){ toast((e&&e.message)||'保存失败'); }
  finally{ if(btn) btn.disabled=false; }
}
function gfDeleteLeg(id){
  if(!confirm('删除这笔仓位和对应的资金费估算？手续费清单不受影响。')) return;
  S.gateFunding=gfEnsure().filter(x=>{
    if(!x) return false;
    if(x.kind==='leg' && x.id===id) return false;
    if(x.kind==='row' && x.legId===id) return false;
    return true;
  });
  save(); renderAll();
}
function gfDeleteChange(legId, chgId){
  const leg=gfLegs().find(l=>l.id===legId); if(!leg) return;
  if((leg.changes||[]).length<=1){ gfDeleteLeg(legId); return; }
  if(!confirm('删除这条数量记录？')) return;
  leg.changes=(leg.changes||[]).filter(c=>c.id!==chgId);
  gfAfterTimeline();
}
function gfDeleteFee(id){
  if(!confirm('删除这笔手续费？')) return;
  S.gateFunding=gfEnsure().filter(x=>!(x&&x.kind==='fee'&&x.id===id));
  save(); renderAll();
}
function gfSetActual(id, raw){
  const row=gfRows().find(r=>r.id===id); if(!row) return;
  const s=String(raw==null?'':raw).trim();
  if(!s) row.actual=null;
  else { const n=+s; if(!isFinite(n)) return toast('请填写数字'); row.actual=n; }
  gfRecalcCny(row); save(); renderAll();
}
function gfSetMark(id, raw){
  const row=gfRows().find(r=>r.id===id); if(!row) return;
  const leg=gfLegs().find(l=>l.id===row.legId);
  const s=String(raw==null?'':raw).trim();
  if(!s){ row.mark=null; row.markSrc=''; }
  else { const n=+s; if(!(n>0)) return toast('标记价要大于 0'); row.mark=n; row.markSrc='manual'; }
  row.estimated=leg?gfEstimate(leg.side, row.mark, row.size, row.quanto, row.r):null;
  gfRecalcCny(row); save(); renderAll();
}
function gfToggleRow(id){ const row=gfRows().find(r=>r.id===id); if(!row) return; row.excluded=!row.excluded; save(); renderAll(); }
function gfToggleMore(id){ gfMore[id]=!gfMore[id]; renderGateFunding(); }
let gfView='open';
function setGfView(v){ gfView=v==='done'?'done':'open'; renderGateFunding(); }
function gfNewHistoryFold(){ return {rows:[], seen:{}, to:null, done:false}; }
function gfFoldHistoryPage(acc, batch, sinceSec){
  if(!acc || acc.done) return acc;
  if(!Array.isArray(batch) || !batch.length){ acc.done=true; return acc; }
  let oldest=null;
  batch.forEach(row=>{
    const t=+row.t;
    if(!isFinite(t) || row==null || row.r==null || row.r==='' || !isFinite(+row.r)) return;
    if(oldest==null || t<oldest) oldest=t;
    if(!acc.seen[t]){ acc.seen[t]=1; acc.rows.push({t, r:+row.r}); }
  });
  if(oldest==null){ acc.done=true; return acc; }
  if(sinceSec!=null && isFinite(+sinceSec) && oldest<=+sinceSec){ acc.done=true; return acc; }
  const next=oldest-1;
  if(acc.to!=null && next>=acc.to){ acc.done=true; return acc; }
  acc.to=next;
  return acc;
}
function gfFundingDue(meta, openLegs, nowMs, reason){
  if(!openLegs || !openLegs.length) return false;
  const last=meta&&isFinite(+meta.at)?+meta.at:0;
  const nowSec=Math.floor(+nowMs/1000);
  if(!(last>0)) return true;
  if(gfShDate(last/1000)!==gfShDate(nowSec)) return true;
  const specs=(meta&&meta.specs)||{};
  for(let i=0;i<openLegs.length;i++){
    const leg=openLegs[i];
    const spec=leg&&specs[leg.contract];
    const next=spec&&+spec.next;
    if(next>0 && next<=nowSec && last<next*1000) return true;
  }
  if(reason==='open'||reason==='visible'||reason==='tab') return (+nowMs-last)>=15*60*1000;
  if(reason==='poll') return (+nowMs-last)>=60*60*1000;
  return false;
}
function gfOpenLegs(nowSec){
  const t=nowSec==null?Math.floor(Date.now()/1000):nowSec;
  return gfLegs().filter(l=>gfHeldSize(l, t)>0 && !gfCloseByLeg(l.id));
}
function gfAssembleFunding(legs, historyByContract, marksByContract, quantoByContract, rateNow, prevRows){
  const prevById={};
  (prevRows||[]).forEach(r=>{ if(r&&r.id) prevById[r.id]=r; });
  const built=[], builtIds={}, gaps=[];
  const groups={};
  (legs||[]).forEach(l=>{ if(l&&l.contract) (groups[l.contract]=groups[l.contract]||[]).push(l); });
  Object.keys(groups).forEach(contract=>{
    const history=(historyByContract&&historyByContract[contract])||[];
    const quanto=quantoByContract?quantoByContract[contract]:null;
    const opens=(marksByContract&&marksByContract[contract])||{};
    if(!history.length){
      groups[contract].forEach(leg=>{ const ch=gfChanges(leg); if(ch.length) gaps.push({contract, openAt:+ch[0].t, oldest:null, empty:true}); });
    }else{
      groups[contract].forEach(leg=>{ const g=gfGap(leg, history); if(g) gaps.push(g); });
    }
    groups[contract].forEach(leg=>{
      gfBuildLegRows(leg, history, opens, quanto, rateNow, prevById).forEach(r=>{ built.push(r); builtIds[r.id]=1; });
    });
  });
  const kept=[];
  (prevRows||[]).forEach(prev=>{
    if(!prev || builtIds[prev.id]) return;
    const leg=(legs||[]).find(l=>l.id===prev.legId);
    if(!leg) return;
    const row=gfRetouchRow(prev, leg);
    if(row) kept.push(row);
  });
  let added=0;
  built.forEach(r=>{ if(!prevById[r.id]) added++; });
  return {rows:kept.concat(built), gaps, added};
}
async function gfFetchHistory(contract, sinceSec, session){
  const acc=gfNewHistoryFold();
  for(let page=0; page<20 && !acc.done; page++){
    let path='/futures/usdt/funding_rate?contract='+encodeURIComponent(contract)+'&limit=1000';
    if(acc.to!=null) path+='&to='+acc.to;
    const rows=await gfGet(path, session);
    gfFoldHistoryPage(acc, rows, sinceSec);
  }
  acc.rows.sort((a,b)=>b.t-a.t);
  return acc.rows;
}
async function gfFetchMarks(contract, minutes, session){
  const uniq=Array.from(new Set(minutes)).filter(t=>isFinite(t)).sort((a,b)=>a-b);
  const opens={};
  const span=1990*60;
  let i=0;
  while(i<uniq.length){
    const start=uniq[i];
    let j=i+1;
    while(j<uniq.length && uniq[j]-start<=span) j++;
    const end=uniq[j-1];
    const q=new URLSearchParams({contract:'mark_'+contract, interval:'1m', from:String(start), to:String(end+60)});
    const path='/futures/usdt/candlesticks?'+q.toString();
    try{
      const rows=await gfGet(path, session);
      if(!Array.isArray(rows)){ gfHitErr(session, path, '标记价数据无效'); throw new Error('标记价数据无效'); }
      rows.forEach(c=>{
        if(!c || c.t==null || c.o==null || c.o==='') return;
        const o=+c.o;
        if(isFinite(o) && o>0) opens[+c.t]=o;
      });
    }catch(e){ if(e&&e.stop) throw e; }
    i=j;
  }
  return opens;
}
function gfRefresh(opts){
  opts=opts||{};
  if(gfJob){
    if(!opts.auto) gfJob.manual=true;
    if(!opts.quiet) gfJob.quiet=false;
    gfJob.again=true;
    if(!opts.auto && !opts.quiet) toast('正在同步，这一轮结束后会再对一次');
    return gfJob.promise;
  }
  const state={manual:!opts.auto, quiet:!!opts.quiet, again:false, promise:null};
  state.promise=(async()=>{
    let last=null;
    try{
      do{
        state.again=false;
        last=await gfRefreshBody({auto:!state.manual, quiet:!!state.quiet});
      }while(state.again && (state.manual || !gfAutoStop));
      return last;
    }finally{
      if(gfJob===state) gfJob=null;
    }
  })();
  gfJob=state;
  return state.promise;
}
async function gfRefreshBody(opts){
  opts=opts||{};
  if(opts.auto && gfAutoStop) return {ok:false, stopped:true};
  const manual=!opts.auto;
  const legs=gfLegs();
  if(!legs.length){
    if(manual && !opts.quiet) toast('先记一笔仓位');
    return {ok:false, empty:true};
  }
  /* 只同步未平仓合约的资金费/行情；已平仓历史仓位不再请求，
     其已有资金费记录原样保留（见下方 keptClosedRows 合并）。 */
  const openLegs=gfOpenLegs();
  if(!openLegs.length){
    if(manual && !opts.quiet) toast('没有未平仓合约，不用同步');
    return {ok:true, added:0, missing:0, skipped:true};
  }
  gfBusy=true;
  const btn=byId('gfRefreshBtn'); if(btn) btn.disabled=true;
  gfStatusText='正在读取公开已结算费率…';
  renderGateFunding();
  const session={errs:{}};
  try{
    if(!(S.rates&&S.rates.updatedAt)){ try{ await fetchRates(); }catch(e){} }
    const rateNow=+(S.rates&&S.rates.USDT)||7.15;
    const groups={};
    openLegs.forEach(l=>{ (groups[l.contract]=groups[l.contract]||[]).push(l); });
    const prevRows=gfRows();
    const historyBy={}, marksBy={}, quantoBy={}, specs={};
    for(const contract of Object.keys(groups)){
      gfStatusText='正在读取 '+contract+' …';
      renderGateFunding();
      const spec=await gfLookup(contract);
      const quanto=+spec.quanto_multiplier;
      const upcoming=(spec.funding_rate!=null && spec.funding_rate!=='' && isFinite(+spec.funding_rate))?+spec.funding_rate:null;
      specs[contract]={name:spec.name, quanto, mark:+spec.mark_price>0?+spec.mark_price:null, upcoming, next:+spec.funding_next_apply>0?+spec.funding_next_apply:null};
      const times=[];
      groups[contract].forEach(leg=>{ const ch=gfChanges(leg); if(ch.length) times.push(+ch[0].t); });
      const earliest=times.length?Math.min.apply(null, times):null;
      // 已结算行只用历史费率。当前 funding_rate 只留给「预计下一期」，不回填过去。
      historyBy[contract]=await gfFetchHistory(contract, earliest, session);
      const minutes=[];
      groups[contract].forEach(leg=>{
        historyBy[contract].forEach(h=>{
          if(!(gfSizeAt(leg, h.t)>0)) return;
          const prev=prevRows.find(r=>r.id===leg.id+':'+h.t);
          if(prev && prev.mark!=null && isFinite(+prev.mark) && +prev.mark>0) return;
          minutes.push(Math.floor(h.t/60)*60);
        });
      });
      marksBy[contract]=minutes.length?await gfFetchMarks(contract, minutes, session):{};
      quantoBy[contract]=quanto;
    }
    const assembled=gfAssembleFunding(openLegs, historyBy, marksBy, quantoBy, rateNow, prevRows);
    /* 已平仓仓位的资金费行不重算、不请求，原样保留；其合约规格与缺口提示也保留，
       除非同一合约还有未平仓仓位（本次已刷新，以新数据为准）。 */
    const openIds={}; openLegs.forEach(l=>{ openIds[l.id]=1; });
    const keptClosedRows=prevRows.filter(r=>r&&!openIds[r.legId]&&legs.some(l=>l.id===r.legId));
    const prevMeta=gfMeta();
    const fetchedContracts=Object.keys(groups);
    const keptGaps=(prevMeta.gaps||[]).filter(g=>g&&fetchedContracts.indexOf(g.contract)<0);
    const mergedSpecs=Object.assign({}, prevMeta.specs||{}, specs);
    const rest=gfEnsure().filter(x=>x&&x.kind!=='row'&&x.kind!=='meta');
    S.gateFunding=rest.concat(keptClosedRows, assembled.rows, [{kind:'meta', at:Date.now(), error:'', gaps:keptGaps.concat(assembled.gaps), specs:mergedSpecs}]);
    gfStatusText='';
    gfAutoErr=''; gfAutoN=0; gfAutoStop=false;
    save('cache'); renderAll();
    const miss=assembled.rows.filter(r=>!r.excluded && !gfHasActual(r) && r.estimated==null).length;
    if(!opts.quiet){
      if(opts.auto){
        if(assembled.added>0) toast('已补记 '+assembled.added+' 笔已结算资金费。这是公开历史估算，不是交易所账单');
      }else toast(miss?('估算已更新，还有 '+miss+' 笔缺标记价'):'资金费估算已更新');
    }
    return {ok:true, added:assembled.added, missing:miss};
  }catch(e){
    const msg=(e&&e.message)||'刷新失败';
    gfStatusText='';
    if(opts.auto){
      if(msg===gfAutoErr) gfAutoN++; else { gfAutoErr=msg; gfAutoN=1; }
      if(gfAutoN>=2) gfAutoStop=true;
    }
    const prev=gfMeta();
    const rest=gfEnsure().filter(x=>!x || x.kind!=='meta');
    rest.push(Object.assign({}, prev, {kind:'meta', error:msg}));
    S.gateFunding=rest;
    save('cache'); renderAll();
    if(!opts.quiet){
      toast((gfAutoStop&&opts.auto)
        ? ('自动同步已暂停：'+msg+'。已保留上次估算，可点「同步资金费」再试')
        : ('刷新失败，已保留上次估算：'+msg));
    }
    return {ok:false, error:msg, stopped:!!(opts.auto&&gfAutoStop)};
  }finally{
    gfBusy=false; gfStatusText='';
    const b=byId('gfRefreshBtn'); if(b) b.disabled=false;
    renderGateFunding();
  }
}
function gfSyncIfDue(reason){
  if(typeof navigator!=='undefined' && navigator.onLine===false) return;
  if(typeof document!=='undefined' && document.visibilityState==='hidden') return;
  if(gfAutoStop) return;
  const open=gfOpenLegs();
  if(!gfFundingDue(gfMeta(), open, Date.now(), reason)) return;
  return gfRefresh({auto:true});
}
function gfChangeLabel(ch, i){ if(ch&&ch.kind==='add') return '加仓'; if(!(+ch.size>0)) return '平仓'; return i===0?'开仓':'改数量'; }
function gfSizeText(ch){
  const size=+ch.size||0;
  let s=gfFmtQty(size)+' 张';
  if(ch.unit==='coin') s=gfFmtQty(ch.input)+' 币 · '+s;
  else if(+ch.quanto>0) s+=' · '+gfFmtQty(size*ch.quanto)+' 币';
  return s;
}
function gfDir(side){ return side==='short'?-1:1; }
function gfPricePnl(side, entry, mark, baseQty){
  if(!(+entry>0) || !(+mark>0) || !(+baseQty>0)) return null;
  return gfDir(side)*(+mark-+entry)*(+baseQty);
}
function gfShDate(sec){ return new Date((+sec||0)*1000+8*3600*1000).toISOString().slice(0,10); }
function gfShToday(){ return gfShDate(Date.now()/1000); }
function gfShTime(sec){
  if(sec==null || !isFinite(+sec)) return '--';
  const d=new Date(+sec*1000+8*3600*1000), p=n=>String(n).padStart(2,'0');
  return d.getUTCFullYear()+'-'+p(d.getUTCMonth()+1)+'-'+p(d.getUTCDate())+' '+p(d.getUTCHours())+':'+p(d.getUTCMinutes());
}
function gfMigrate(){
  if(!Array.isArray(S.gateFunding)) S.gateFunding=[];
  S.gateFunding.forEach(x=>{
    if(!x || x.kind!=='leg') return;
    if(!(+x.entryPrice>0)) x.entryPrice=null;
  });
}
function gfOpenQuanto(leg){
  const ch=gfChanges(leg).find(c=>+c.quanto>0);
  return ch?+ch.quanto:(gfKnownQuanto(leg&&leg.contract)||0);
}
function gfHeldSize(leg, t){
  let size=0;
  for(const c of gfChanges(leg)){
    if(t!=null && +c.t>t) break;
    if(c.source==='close') continue;
    size=+c.size>0?+c.size:0;
  }
  return size;
}
function gfBaseQty(leg, t){
  const q=gfOpenQuanto(leg);
  const size=gfHeldSize(leg, t);
  if(!(size>0) || !(q>0)) return 0;
  return size*q;
}
function gfMarginOf(notional, lev){ return (+notional>0 && +lev>0)?+notional/+lev:null; }
function gfResolveQty(unit, input, entry, quanto, lev){
  const n=+input;
  if(!isFinite(n) || n<0 || !(+quanto>0)) return null;
  if(unit==='margin'){
    if(!(n>0) || !(+entry>0) || !(+lev>0)) return null;
    const notional=n*(+lev);
    const base=notional/+entry;
    return {size:base/+quanto, base, notional, margin:n};
  }
  const base=unit==='coin'?n:n*(+quanto);
  const size=unit==='coin'?n/+quanto:n;
  const notional=+entry>0?base*(+entry):null;
  return {size, base, notional, margin:gfMarginOf(notional, lev)};
}
function gfLegFunding(leg, until){
  let sum=0, missing=0;
  gfRows().forEach(r=>{
    if(!r || r.legId!==leg.id || r.excluded) return;
    if(until!=null && +r.t>until) return;
    if(gfHasActual(r)) sum+=+r.actual;
    else if(r.estimated!=null && isFinite(+r.estimated)) sum+=+r.estimated;
    else missing++;
  });
  return {sum, missing};
}
function gfLegFees(leg){
  let s=0;
  gfFees().forEach(f=>{ if(f && f.legId===leg.id) s+=+f.amount||0; });
  return s;
}
function gfCloses(){ return gfEnsure().filter(x=>x && x.kind==='close' && x.id); }
function gfCloseByLeg(legId){ return gfCloses().find(c=>c.legId===legId)||null; }
function gfCloseView(leg){
  const rec=leg&&gfCloseByLeg(leg.id);
  if(!rec) return null;
  const priced=+rec.exitPrice>0 && rec.grossUSDT!=null && isFinite(+rec.grossUSDT);
  return {priced, exit:+rec.exitPrice>0?+rec.exitPrice:null, gross:priced?+rec.grossUSDT:null, funding:(rec.fundingUSDT!=null&&isFinite(+rec.fundingUSDT))?+rec.fundingUSDT:null, net:(rec.netUSDT!=null&&isFinite(+rec.netUSDT))?+rec.netUSDT:null, rate:+rec.rateUSDT>0?+rec.rateUSDT:null, pnlCNY:(rec.pnlCNY!=null&&isFinite(+rec.pnlCNY))?+rec.pnlCNY:null};
}
// 当日收益只认已记录的平仓净额（价差 + 资金费 + 手续费，一笔）。持仓浮盈亏、未平仓资金费行都不进这里。
function gfDayMap(){
  const m={};
  gfCloses().forEach(c=>{
    if(!c || !c.date || c.pnlCNY==null || !isFinite(+c.pnlCNY)) return;
    m[c.date]=(m[c.date]||0)+(+c.pnlCNY);
  });
  return m;
}
function gfTodayCNY(){ const m=gfDayMap(), d=gfShToday(); return Object.prototype.hasOwnProperty.call(m,d)?m[d]:null; }
function gfCumCNY(){ const m=gfDayMap(); return Object.keys(m).reduce((s,k)=>s+(+m[k]||0),0); }
function gfBuildClose(leg, exit, t, closeFee, fundingAdj, prev){
  const base=gfBaseQty(leg, t);
  const gross=gfPricePnl(leg.side, leg.entryPrice, exit, base);
  if(gross==null) return null;
  const fund=gfLegFunding(leg, t);
  const funding=(fund.sum||0)+(+fundingAdj||0);
  const fees=gfLegFees(leg)+(+closeFee||0);
  const net=gross+funding+fees;
  const rate=prev&&+prev.rateUSDT>0?+prev.rateUSDT:(+(S.rates&&S.rates.USDT)||0);
  return {
    kind:'close', id:(prev&&prev.id)||('close:'+leg.id), legId:leg.id, contract:leg.contract, side:leg.side,
    t, date:gfShDate(t), exitPrice:+exit, entryPrice:+leg.entryPrice, baseQty:base, quanto:gfOpenQuanto(leg),
    grossUSDT:gross, fundingUSDT:funding, feesUSDT:fees, closeFee:+closeFee||0, fundingAdj:+fundingAdj||0,
    netUSDT:net, rateUSDT:rate>0?rate:null, pnlCNY:rate>0?roundMoney(net*rate):null, missingFunding:fund.missing, source:'perp-close'
  };
}
function gfUpsertClose(rec){
  const rest=gfEnsure().filter(x=>!(x && x.kind==='close' && (x.id===rec.id || x.legId===rec.legId)));
  rest.push(rec);
  S.gateFunding=rest;
}
function gfPreview(){
  if(byId('gfMode')&&byId('gfMode').value==='add') return;
  const el=byId('gfPreview'); if(!el) return;
  const unit=byId('gfUnit').value;
  const entry=+byId('gfEntry').value;
  const lev=gfReadLev();
  const quanto=gfKnownQuanto(gfNormContract(byId('gfContract').value))||0;
  const q=gfResolveQty(unit, byId('gfSize').value, entry, quanto||1, lev>0?lev:0);
  if(!q || !(+byId('gfSize').value>0)){
    el.textContent='';
    return;
  }
  const baseTxt=quanto>0?gfFmtQty(q.base)+' 币':'币数等保存时按乘数换算';
  const zhangTxt=quanto>0?gfFmtQty(q.size)+' 张':'张数等保存时换算';
  const nom=q.notional!=null?gfFmtAbsU(q.notional):'需要开仓价';
  const mar=q.margin!=null?gfFmtAbsU(q.margin):'需要杠杆才显示保证金';
  el.textContent=zhangTxt+' · '+baseTxt+' · 名义 '+nom+' · 保证金 '+mar+'。';
}
function gfPaintBreak(){
  const box=byId('gfBreak'); if(!box) return;
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value);
  if(!leg){ box.textContent=''; return; }
  const exit=+byId('gfExit').value;
  const t=gfFromInput(byId('gfWhen').value)||Math.floor(Date.now()/1000);
  const fee=byId('gfCloseFee').value.trim();
  const adj=byId('gfFundAdj').value.trim();
  const prev=gfCloseByLeg(leg.id);
  const rec=gfBuildClose(leg, exit, t, fee===''?0:+fee, adj===''?0:+adj, prev);
  if(!rec){ box.textContent='还不能算：需要开仓价、平仓价，以及大于 0 的持仓数量。'; return; }
  const cny=rec.pnlCNY==null?'汇率未锁定':fmtP(rec.pnlCNY)+' 元';
  box.textContent='价差 '+gfFmtU(rec.grossUSDT)+' + 资金费 '+gfFmtU(rec.fundingUSDT)+' + 手续费 '+gfFmtU(rec.feesUSDT)+' = 净盈亏 '+gfFmtU(rec.netUSDT)+'（'+cny+'，记入 '+rec.date+'，只记一次）';
}
function gfApplyClose(leg, rec){
  gfUpsertClose(rec);
  const live=gfLegs().find(l=>l.id===leg.id)||leg;
  live.closeId=rec.id;
  live.entryPrice=+live.entryPrice;
  live.changes=(live.changes||[]).filter(c=>!(c&&c.source==='close'));
  live.changes.push({id:uid(), t:rec.t, size:0, unit:'contracts', input:0, quanto:rec.quanto||0, source:'close', closeId:rec.id});
}
function gfDeleteClose(legId){
  if(!confirm('删掉这笔平仓记录？当日收益里的这一笔会一起去掉。')) return;
  const leg=gfLegs().find(l=>l.id===legId);
  S.gateFunding=gfEnsure().filter(x=>!(x&&x.kind==='close'&&x.legId===legId));
  if(leg){ leg.closeId=''; leg.changes=(leg.changes||[]).filter(c=>!(c&&c.source==='close')); }
  save(); renderAll();
}
function gfOpenClose(legId){
  const leg=gfLegs().find(l=>l.id===legId); if(!leg) return;
  if(!(+leg.entryPrice>0)){ toast('请先补充开仓价。不会替你填价格。'); gfOpenLeg(legId); return; }
  if(!(gfHeldSize(leg)>0)){ toast('没有可平的数量'); return; }
  const prev=gfCloseByLeg(leg.id);
  const spec=(gfMeta().specs||{})[leg.contract]||{};
  byId('gfMode').value='close';
  byId('gfLegId').value=leg.id;
  byId('gfTitle').textContent=prev?'改正平仓记录':'记录平仓';
  byId('gfExit').value=prev?prev.exitPrice:(spec.mark>0?spec.mark:'');
  byId('gfWhen').value=gfToInput(prev?prev.t:Date.now()/1000);
  byId('gfWhenLab').textContent='平仓时间';
  byId('gfCloseFee').value=prev&&prev.closeFee?prev.closeFee:'';
  byId('gfFundAdj').value=prev&&prev.fundingAdj?prev.fundingAdj:'';
  gfShowBoxes('close');
  gfPaintBreak();
  openM('gfModal');
}
async function gfCommitClose(){
  const leg=gfLegs().find(l=>l.id===byId('gfLegId').value); if(!leg) return;
  if(!(+leg.entryPrice>0)){ toast('请先补充开仓价'); return; }
  const exit=+byId('gfExit').value;
  if(!(exit>0)){ toast('请填写平仓价'); return; }
  const t=gfFromInput(byId('gfWhen').value);
  if(t==null){ toast('请填写平仓时间'); return; }
  const feeS=byId('gfCloseFee').value.trim();
  const adjS=byId('gfFundAdj').value.trim();
  const feeN=feeS===''?0:+feeS, adjN=adjS===''?0:+adjS;
  if(!isFinite(feeN)||!isFinite(adjN)){ toast('手续费和资金费修正要是数字'); return; }
  const synced=await gfRefresh({auto:false, quiet:true});
  const prev=gfCloseByLeg(leg.id);
  const rec=gfBuildClose(leg, exit, t, feeN, adjN, prev);
  if(!rec){ toast('数量或开仓价不完整，这笔不计入盈亏'); return; }
  gfApplyClose(leg, rec);
  closeM('gfModal');
  save(); renderAll();
  let note=rec.pnlCNY==null?('已记录净盈亏 '+gfFmtU(rec.netUSDT)+'，汇率还没锁定'):('已记入 '+rec.date+' 的收益 '+fmtP(rec.pnlCNY)+' 元');
  if(rec.missingFunding) note+='。有 '+rec.missingFunding+' 笔资金费没有标记价，没算进这笔';
  if(synced && synced.ok===false && synced.error) note+='。资金费没同步上，先按已保存的累计';
  toast(note);
}
let gfPollTimer=null;
function gfStartPoll(){
  if(gfPollTimer) clearInterval(gfPollTimer);
  gfPollTimer=setInterval(()=>{ if(document.visibilityState==='visible') gfPollQuotes(); }, 12000);
}
async function gfPollQuotes(){
  if(anyModalOpen()) return; /* 弹窗打开时暂停合约轮询渲染，关闭后下一轮恢复 */
  if(document.visibilityState==='hidden' || (navigator.onLine===false)){
    const meta=gfMeta(); meta.quoteErr=navigator.onLine===false?'离线，显示上次价格':'页面在后台，已暂停刷新';
    renderGateFunding(); return;
  }
  const open=gfLegs().filter(l=>gfHeldSize(l)>0 && !gfCloseByLeg(l.id));
  if(!open.length){ const meta0=gfMeta(); if(meta0.quoteErr) meta0.quoteErr=''; renderGateFunding(); return; }
  const session={errs:{}};
  const specs=Object.assign({}, (gfMeta().specs)||{});
  let err='';
  /* 只轮询未平仓合约（open 已过滤）；同一合约多笔未平仓只请求一次。 */
  const pollContracts=Array.from(new Set(open.map(l=>l.contract)));
  for(const contract of pollContracts){
    try{
      const spec=await gfLookup(contract);
      const upcoming=(spec.funding_rate!=null && spec.funding_rate!=='' && isFinite(+spec.funding_rate))?+spec.funding_rate:null;
      specs[contract]={name:spec.name, quanto:+spec.quanto_multiplier, mark:+spec.mark_price>0?+spec.mark_price:((specs[contract]||{}).mark||null), upcoming, next:+spec.funding_next_apply>0?+spec.funding_next_apply:null};
    }catch(e){
      err=(e&&e.message)||'行情失败';
      if(e&&e.stop) break;
    }
  }
  const meta=gfMeta();
  if(!gfEnsure().some(x=>x&&x.kind==='meta')) gfEnsure().push(meta);
  meta.specs=specs;
  if(err) meta.quoteErr=err;
  else { meta.quoteErr=''; meta.quoteAt=Date.now(); }
  renderGateFunding();
  if(typeof renderCumPnl==='function') renderCumPnl();
  gfSyncIfDue('poll');
}

function renderGateFunding(){
  const el=byId('gateBody'); if(!el) return;
  if(anyModalOpen()){ pendingRender=true; return; }
  const legs=gfLegs();
  const fees=gfFees().slice().sort((a,b)=>(+b.t)-(+a.t));
  const allRows=gfRows();
  const rows=allRows.filter(r=>legs.some(l=>l.id===r.legId));
  const meta=gfMeta();
  const sum=gfSummarize(rows, fees);
  const live=+(S.rates&&S.rates.USDT)||0;
  const now=Math.floor(Date.now()/1000);
  let html='';
  if(gfStatusText) html+=`<p class="hint">${esc(gfStatusText)}</p>`;
  if(meta.error) html+=`<p class="hint" style="color:var(--warning)">上次刷新失败，仍用上次保存的估算：${esc(meta.error)}</p>`;
  const seenG={};
  (meta.gaps||[]).forEach(g=>{
    const k=g.contract+'|'+(g.openAt||'')+'|'+(g.oldest||'')+'|'+(g.empty?1:0);
    if(seenG[k]) return; seenG[k]=1;
    if(g.empty || g.oldest==null) html+=`<p class="hint" style="color:var(--warning)">${esc(g.contract)} 没有读到已结算费率，更早的时段留空。</p>`;
    else html+=`<p class="hint" style="color:var(--warning)">${esc(g.contract)}：公开费率最早到 ${esc(gfTime(g.oldest))}，开仓 ${esc(gfTime(g.openAt))} 更早的结算没有费率，已留空。</p>`;
  });
  if(!legs.length && !fees.length){
    el.innerHTML=html+'<div class="empty">还没有合约仓位。</div>';
    return;
  }
  if(meta.quoteErr) html+=`<p class="hint" style="color:var(--warning)">行情未更新：${esc(meta.quoteErr)}。价格仍是上次成功的公开价，不是新的实时价。</p>`;
  if(sum.missing) html+=`<p class="hint">还有 ${sum.missing} 笔资金费没有标记价，未计入。可在该行手填。</p>`;
  const dup={};
  legs.forEach(l=>{ if(gfSizeAt(l, now)>0) dup[l.contract]=(dup[l.contract]||0)+1; });
  const dupNames=Object.keys(dup).filter(k=>dup[k]>1);
  if(dupNames.length) html+=`<p class="hint" style="color:var(--warning)">${esc(dupNames.join('、'))} 有多笔未平仓，会分开估算。请确认没有把同一仓位记了两遍。</p>`;
  const specs=meta.specs||{};
  const legHtml=(leg)=>{
    let s='';
    const ch=gfChanges(leg);
    const held=gfHeldSize(leg);
    const quanto=gfOpenQuanto(leg);
    const base=held>0&&quanto>0?held*quanto:0;
    const spec=specs[leg.contract]||{};
    const mark=+spec.mark>0?+spec.mark:null;
    const entry=+leg.entryPrice>0?+leg.entryPrice:null;
    const notional=mark&&base?mark*base:(entry&&base?entry*base:null);
    const margin=gfMarginOf(notional, leg.leverage);
    const closed=!!gfCloseByLeg(leg.id);
    const closeView=gfCloseView(leg);
    const upnl=(!closed&&entry&&mark&&base)?gfPricePnl(leg.side, entry, mark, base):null;
    const fund=gfLegFunding(leg);
    const feeSum=gfLegFees(leg);
    const nextPay=(!closed&&mark&&held&&quanto&&spec.upcoming!=null)?gfEstimate(leg.side, mark, held, quanto, spec.upcoming):null;
    const mine=rows.filter(r=>r.legId===leg.id).sort((a,b)=>b.t-a.t);
    const flat=!held || closed;
    let pnlNum=null, pnlLabel='未实现价差';
    if(closeView&&closeView.priced){ pnlNum=closeView.gross+(closeView.funding||0); pnlLabel='已实现价差'; }
    else if(flat){ pnlLabel='已实现价差缺失'; }
    else if(!entry){ pnlLabel='缺开仓价'; }
    else if(upnl!=null){ pnlNum=upnl; }
    s+=`<div class="item"><div class="item-top"><div><div class="item-name">${esc(leg.contract)} <span class="badge">${leg.side==='short'?'做空':'做多'}</span></div>
      <div class="item-meta">${closed?'已记录平仓':(held>0?'持仓中':'数量为 0')} · ${esc(gfFmtQty(held))} 张${quanto?(' · '+esc(gfFmtQty(base))+' 币'):''}</div></div>
      <div class="item-r"><div class="item-pnl ${pnlNum==null?'':(pnlNum>=0?'up':'down')}">${pnlNum==null?'--':gfFmtU(pnlNum)}</div><div class="item-meta">${esc(pnlLabel)}</div></div></div>`;
    if(flat&&!(closeView&&closeView.priced)) s+=`<p class="hint" style="color:var(--warning)">没有已记录的平仓价，不用当前标记价代替成交价。</p>`;
    if(!entry) s+=`<p class="hint" style="color:var(--warning)">补充开仓价后才会计入价差盈亏。不会根据行情猜开仓价。</p>`;
    s+=`<div class="item-meta">开仓价 ${entry?esc(gfFmtPx(entry)):'未填'}${closeView&&closeView.exit?(' · 平仓价 '+esc(gfFmtPx(closeView.exit))):''}</div>`;
    if(!flat){
      const qAt=meta.quoteAt?new Date(+meta.quoteAt):null;
      const qTxt=qAt?(' · '+String(qAt.getHours()).padStart(2,'0')+':'+String(qAt.getMinutes()).padStart(2,'0')+':'+String(qAt.getSeconds()).padStart(2,'0')+' 更新'):'';
      const stale=meta.quoteErr||!qAt||(Date.now()-+meta.quoteAt>60000);
      s+=`<div class="item-meta">现价（标记价）${mark?esc(gfFmtPx(mark)):'未取到'}${mark?(stale?'（上次价格'+qTxt+'）':qTxt):''}${upnl!=null&&live>0?(' · 未实现约 '+esc(fmtP(upnl*live))+' 元'):''}</div>`;
    }
    s+=`<div class="btn-row">
      ${closed?`<button type="button" class="btn-sm pri" onclick="WBAssetAct.gfOpenClose('${leg.id}')">改正平仓</button>`:(entry&&held>0?`<button type="button" class="btn-sm pri" onclick="WBAssetAct.gfOpenClose('${leg.id}')">记录平仓</button>`:'')}
      ${!closed&&entry&&held>0?`<button type="button" class="btn-sm pri" onclick="WBAssetAct.gfOpenAdd('${leg.id}')">加仓</button>`:''}
      ${!entry?`<button type="button" class="btn-sm warn" onclick="WBAssetAct.gfOpenLeg('${leg.id}')">补充开仓价</button>`:`<button type="button" class="btn-sm" onclick="WBAssetAct.gfOpenLeg('${leg.id}')">编辑</button>`}
      <button type="button" class="btn-sm" onclick="WBAssetAct.gfOpenChange('${leg.id}')">改数量</button>
      <button type="button" class="btn-sm" onclick="WBAssetAct.gfOpenFee('','${leg.id}')">记手续费</button>
      ${closed?`<button type="button" class="btn-sm dan" onclick="WBAssetAct.gfDeleteClose('${leg.id}')">撤销平仓</button>`:''}
      <button type="button" class="btn-sm dan" onclick="WBAssetAct.gfDeleteLeg('${leg.id}')">删除</button>
    </div>`;
    if(ch.length>1){
      s+='<div class="item-meta" style="margin-top:6px">仓位记录</div>';
      ch.forEach((c,i)=>{
        const lab=gfChangeLabel(c,i);
        const px=c.kind==='add'&&+c.price>0?(' @ '+gfFmtPx(+c.price)):(i===0&&entry?(' @ '+gfFmtPx(entry)):'');
        const addTxt=c.kind==='add'&&+c.addSize>0?(' +'+gfFmtQty(+c.addSize)+' 张'):'';
        s+=`<div class="item-meta">${esc(gfTime(c.t))} · ${esc(lab)}${esc(addTxt)}${esc(px)} · 共 ${esc(gfFmtQty(+c.size||0))} 张</div>`;
      });
    }
    const fundOpen=!flat || !!gfMore['c:'+leg.id];
    if(flat) s+=`<button type="button" class="more-btn" onclick="WBAssetAct.gfToggleMore('c:${leg.id}')">${fundOpen?'收起资金费结算':('展开资金费结算（'+mine.length+'）')}</button>`;
    const shown=flat?(fundOpen?mine:[]):(gfMore[leg.id]?mine:mine.slice(0, GF_SHOW));
    shown.forEach(row=>{
      const used=gfHasActual(row)?'手工实际':(row.estimated!=null && isFinite(+row.estimated)?'估计':'缺标记价');
      const title=gfHasActual(row)?'手工实际':(row.estimated!=null?GF_EST_LABEL:'');
      const amt=gfHasActual(row)?+row.actual:(row.estimated!=null && isFinite(+row.estimated)?+row.estimated:null);
      const nearTxt=row.near?(row.nearSec?`数量改动离这笔结算只有 ${row.nearSec} 秒，可以不计入。`:'数量改动就在这笔结算的时刻，可以不计入。'):'';
      s+=`<div class="item" style="${row.excluded?'opacity:.55':''}">
        <div class="item-top"><div><div class="item-name">${esc(gfTime(row.t))}</div>
          <div class="item-meta">费率 ${esc(gfFmtRate(row.r))} · ${esc(gfFmtQty(row.size))} 张 · 乘数 ${row.quanto?esc(gfFmtQty(row.quanto)):'--'} · 标记价 ${row.mark==null?'未取到':esc(gfFmtPx(row.mark))}${row.mark!=null?'（已锁定）':''}</div>
          <div class="item-meta">${esc(used)} ${amt==null?'':esc(gfFmtU(amt))}${row.rateUSDT?(' · 锁定汇率 '+esc(fmtRate(row.rateUSDT))):''}${row.pnlCNY!=null?(' · '+esc(fmtP(row.pnlCNY))+' 元'):''}</div>
          ${nearTxt?`<div class="item-meta" style="color:var(--warning)">${esc(nearTxt)}</div>`:''}
        </div><div class="item-r"><div class="item-pnl ${amt==null?'':(amt>=0?'up':'down')}">${amt==null?'--':esc(gfFmtU(amt))}</div><div class="item-meta" title="${esc(title)}">${row.excluded?'不计入':esc(used)}</div></div></div>
        <div class="gf-inline">
          <label>手工实际<input class="form-c" type="number" step="any" inputmode="decimal" placeholder="可空" value="${row.actual==null?'':esc(row.actual)}" onchange="WBAssetAct.gfSetActual('${row.id}', this.value)"></label>
          <label>标记价<input class="form-c" type="number" step="any" inputmode="decimal" placeholder="手填" value="${row.mark==null?'':esc(row.mark)}" onchange="WBAssetAct.gfSetMark('${row.id}', this.value)"></label>
          ${(row.near||row.excluded)?`<button type="button" class="btn-sm ${row.excluded?'':'warn'}" onclick="WBAssetAct.gfToggleRow('${row.id}')">${row.excluded?'计入这笔':'这笔不计入'}</button>`:''}
        </div></div>`;
    });
    if(!flat && mine.length>GF_SHOW) s+=`<button type="button" class="more-btn" onclick="WBAssetAct.gfToggleMore('${leg.id}')">${gfMore[leg.id]?'收起更早结算':('展开更早结算（'+(mine.length-GF_SHOW)+'）')}</button>`;
    s+='</div>';
    return s;
  };
  const openLegs=legs.filter(l=>gfHeldSize(l)>0 && !gfCloseByLeg(l.id));
  const doneLegs=legs.filter(l=>!(gfHeldSize(l)>0 && !gfCloseByLeg(l.id)))
    .sort((a,b)=>{ const ca=gfCloseByLeg(a.id), cb=gfCloseByLeg(b.id);
      const ta=ca&&isFinite(+ca.t)?+ca.t:-Infinity, tb=cb&&isFinite(+cb.t)?+cb.t:-Infinity;
      return tb-ta; });
  if(legs.length){
    html+=`<div class="subtabs"><button type="button" class="subtab${gfView==='open'?' on':''}" onclick="WBAssetAct.setGfView('open')">未平仓（${openLegs.length}）</button><button type="button" class="subtab${gfView==='done'?' on':''}" onclick="WBAssetAct.setGfView('done')">已平仓（${doneLegs.length}）</button></div>`;
    if(gfView==='open'){
      if(!openLegs.length) html+='<div class="empty">没有未平仓的仓位。</div>';
      else openLegs.forEach(leg=>{ html+=legHtml(leg); });
    } else {
      if(!doneLegs.length) html+='<div class="empty">还没有已平仓的仓位。</div>';
      else doneLegs.forEach(leg=>{ html+=legHtml(leg); });
    }
  }
  html+=`<div class="card-t" style="padding-bottom:0">交易手续费</div>`;
  if(!fees.length) html+='<div class="empty">还没有手续费。</div>';
  else fees.forEach(f=>{
    html+=`<div class="item"><div class="item-top"><div><div class="item-name">${esc(f.note||'手续费')}</div><div class="item-meta">${esc(gfTime(f.t))}</div></div>
      <div class="item-r"><div class="item-pnl ${(+f.amount||0)>=0?'up':'down'}">${esc(gfFmtU(+f.amount||0))}</div></div></div>
      <div class="btn-row"><button type="button" class="btn-sm" onclick="WBAssetAct.gfOpenFee('${f.id}')">编辑</button><button type="button" class="btn-sm dan" onclick="WBAssetAct.gfDeleteFee('${f.id}')">删除</button></div></div>`;
  });
  if(el._lastHtml!==html){ el._lastHtml=html; el.innerHTML=html; }
}
function gfSelfCheck(){
  const errs=[];
  const eq=(a,b,msg)=>{ const close=typeof a==='number'&&typeof b==='number'&&Math.abs(a-b)<1e-8; if(a!==b && !close) errs.push(msg+' => '+a+' != '+b); };
  eq(gfPositionValue(65000,100,0.0001), 65000*100*0.0001, 'value');
  eq(gfEstimate('long',65000,100,0.0001,0.0001), -65000*100*0.0001*0.0001, 'long pays');
  eq(gfEstimate('short',65000,100,0.0001,0.0001), 65000*100*0.0001*0.0001, 'short receives');
  eq(gfEstimate('long',65000,100,0.0001,-0.0001), 65000*100*0.0001*0.0001, 'long negative receives');
  eq(gfEstimate('short',65000,100,0.0001,-0.0001), -65000*100*0.0001*0.0001, 'short negative pays');
  eq(gfEstimate('long',null,100,0.0001,0.0001), null, 'blank mark');
  eq(gfEstimate('long',65000,0,0.0001,0.0001), null, 'zero size');
  eq(gfContractsFromInput(0.01,'coin',0.0001), 100, 'coin');
  eq(gfContractsFromInput(3,'contracts',0.0001), 3, 'zhang');
  eq(gfContractsFromInput(-1,'contracts',0.0001), null, 'neg');
  eq(gfContractsFromInput(1,'coin',0), null, 'no quanto');
  eq(gfNormContract('btc'), 'BTC_USDT', 'append');
  eq(gfNormContract('btc-usdt'), 'BTC_USDT', 'dash');
  eq(gfNormContract('BTC_USD'), '', 'not usdt');
  eq(gfNormContract('哈基米'), '哈基米_USDT', 'cn');
  eq(gfAllowed('/futures/usdt/contracts'), true, 'list');
  eq(gfAllowed('/futures/usdt/contracts/BTC_USDT'), true, 'one');
  eq(gfAllowed('/futures/usdt/accounts'), false, 'no accounts');
  eq(gfAllowed('/futures/usdt/positions'), false, 'no positions');
  eq(gfAllowed('/futures/usdt/orders'), false, 'no orders');
  eq(gfAllowed('/futures/usdt/funding_rate?contract=BTC_USDT&limit=1000'), true, 'fund');
  eq(gfAllowed('/futures/usdt/funding_rate?contract=BTC_USDT&limit=1000&to=10'), true, 'page');
  eq(gfAllowed('/futures/usdt/funding_rate?contract=BTC_USDT&limit=1000&offset=1'), false, 'no offset');
  eq(gfAllowed('/futures/usdt/candlesticks?contract=mark_BTC_USDT&interval=1m&from=1&to=2'), true, 'mark');
  eq(gfAllowed('/futures/usdt/candlesticks?contract=BTC_USDT&interval=1m&from=1&to=2'), false, 'trade candle');
  eq(gfAllowed('/futures/usdt/contracts/'+encodeURIComponent('哈基米_USDT')), true, 'cn contract');
  eq(gfAllowed('/futures/usdt/funding_rate?contract='+encodeURIComponent('哈基米_USDT')+'&limit=1000'), true, 'cn fund');
  eq(gfAllowed('/futures/usdt/candlesticks?contract='+encodeURIComponent('mark_哈基米_USDT')+'&interval=1m&from=1&to=61'), true, 'cn mark');
  const leg={id:'L1',contract:'BTC_USDT',side:'long',leverage:50,changes:[
    {id:'a',t:1000,size:10},{id:'b',t:5000,size:4},{id:'c',t:8000,size:0}
  ]};
  eq(gfSizeAt(leg,999), 0, 'before open');
  eq(gfSizeAt(leg,1000), 10, 'at open');
  eq(gfSizeAt(leg,4999), 10, 'before change');
  eq(gfSizeAt(leg,5000), 4, 'at change');
  eq(gfSizeAt(leg,8000), 0, 'closed');
  eq(gfNearSec(leg,5003), 3, 'near');
  eq(gfNearSec(leg,5006), null, 'not near');
  const history=[{t:5002,r:'0.0002'},{t:1500,r:'-0.0001'},{t:9000,r:'0.01'}];
  const rows=gfBuildLegRows(leg, history, {1500:100,4980:200}, 0.01, 7.2, {});
  eq(rows.length, 2, 'two stamps');
  const byT={}; rows.forEach(r=>{ byT[r.t]=r; });
  eq(byT[9000], undefined, 'skip flat');
  eq(byT[5002]&&byT[5002].t, 5002, 'raw t');
  eq(byT[5002].mark, 200, 'minute open');
  eq(byT[5002].estimated, gfEstimate('long',200,4,0.01,0.0002), 'est');
  eq(byT[5002].quanto, 0.01, 'quanto pin');
  eq(byT[5002].rateUSDT, 7.2, 'fx pin');
  eq(byT[5002].near, true, 'flag near');
  eq(byT[1500].estimated, gfEstimate('long',100,10,0.01,-0.0001), 'neg rate');
  eq(byT[1500].pnlCNY, roundMoney(byT[1500].estimated*7.2), 'cny');
  const prevMap={}; rows.forEach(r=>{ prevMap[r.id]=r; });
  const again=gfBuildLegRows(leg, [{t:1500,r:'-0.0001'}], {1500:999}, 9, 9.9, prevMap);
  eq(again[0].mark, 100, 'keep mark');
  eq(again[0].quanto, 0.01, 'keep quanto');
  eq(again[0].rateUSDT, 7.2, 'keep fx');
  eq(again[0].pnlCNY, byT[1500].pnlCNY, 'keep cny');
  const moved=gfBuildLegRows(leg, [{t:1500,r:'-0.0002'}], {1500:100}, 0.01, 9.9, prevMap);
  eq(moved[0].rateUSDT, 7.2, 'fx stays');
  eq(moved[0].estimated, gfEstimate('long',100,10,0.01,-0.0002), 'est replaced');
  eq(moved[0].pnlCNY, roundMoney(moved[0].estimated*7.2), 'cny from pinned fx');
  if(moved[0].pnlCNY===roundMoney(moved[0].estimated*9.9)) errs.push('cny used live fx');
  const withAct=Object.assign({}, byT[1500], {actual:0.5, pnlCNY:roundMoney(0.5*7.2)});
  const prevA={}; prevA[withAct.id]=withAct;
  const outA=gfBuildLegRows(leg, [{t:1500,r:'-0.0002'}], {1500:999}, 9, 9.9, prevA);
  eq(outA[0].actual, 0.5, 'keep actual');
  eq(outA[0].mark, 100, 'manual-or-candle mark stays');
  eq(outA[0].estimated, gfEstimate('long',100,10,0.01,-0.0002), 'est still replaced');
  eq(outA[0].pnlCNY, roundMoney(0.5*7.2), 'cny from actual');
  const blank=gfBuildLegRows(leg, [{t:1500,r:'0.0001'}], {}, 0.01, 7, {});
  eq(blank[0].mark, null, 'missing mark');
  eq(blank[0].estimated, null, 'no invented estimate');
  const gap=gfGap(leg, [{t:2000,r:0.1},{t:4000,r:0.1}]);
  eq(gap&&gap.oldest, 2000, 'gap oldest');
  eq(gap&&gap.openAt, 1000, 'gap open');
  eq(gfGap(leg, [{t:500,r:0.1}]), null, 'no gap');
  const open={id:'L2',contract:'BTC_USDT',side:'long',leverage:20,changes:[{id:'a',t:1000,size:100}]};
  const view=gfOpenView(open, {mark:65000, quanto:0.0001, upcoming:0.9}, 8);
  eq(view&&view.value, 65000*100*0.0001, 'notional ignores leverage');
  eq(view&&view.cny, view.value*8, 'live cny');
  const dups=gfBuildLegRows(open, [{t:2000,r:0.001},{t:2000,r:0.5}], {1980:10}, 1, 7, {});
  eq(dups.length, 1, 'dedupe');
  eq(dups[0].r, 0.001, 'first rate');
  const leg2=JSON.parse(JSON.stringify(leg));
  leg2.changes[1].size=2;
  const touched=gfRetouchRow(byT[5002], leg2);
  eq(touched.size, 2, 'retouch size');
  eq(touched.r, byT[5002].r, 'retouch rate');
  eq(touched.mark, byT[5002].mark, 'retouch mark');
  eq(touched.estimated, gfEstimate('long', byT[5002].mark, 2, byT[5002].quanto, byT[5002].r), 'retouch est');
  const sum=gfSummarize([
    {excluded:false, actual:-0.002, estimated:-1, pnlCNY:roundMoney(-0.002*7.2)},
    {excluded:false, actual:null, estimated:0.001, pnlCNY:roundMoney(0.001*7.2)},
    {excluded:true, actual:null, estimated:5, pnlCNY:36}
  ], [{amount:-1.5},{amount:0.2}]);
  eq(sum.funding, -0.001, 'chosen');
  eq(sum.fees, -1.3, 'fees');
  eq(sum.net, sum.funding+sum.fees, 'net once');
  eq(sum.actN, 1, 'act');
  eq(sum.estN, 1, 'est');
  eq(sum.excluded, 1, 'excluded');
  eq(sum.fundingCny, roundMoney(-0.002*7.2)+roundMoney(0.001*7.2), 'cny sum');
  eq(gfFundingLabel(sum), '有手工实际的按手工实际，其余为'+GF_EST_LABEL, 'mixed');
  eq(gfFundingLabel({actN:0,estN:2}), GF_EST_LABEL, 'est label');
  eq(gfFundingLabel({actN:2,estN:0}), '手工实际', 'act label');
  const src=[gfEstimate,gfPositionValue,gfBuildLegRows,gfFetchHistory,gfRetouchRow,gfSummarize,gfAssembleFunding,gfFoldHistoryPage,gfFundingDue,gfRefreshBody].map(f=>String(f)).join('\n');
  if(/funding_interval|maker_fee|taker_fee|accounts\/|\/positions|secret|api[_-]?key/i.test(src)) errs.push('disallowed reference');
  if(/leverage|upcoming|funding_next|funding_interval/.test(gfBuildLegRows.toString()+gfEstimate.toString()+gfPositionValue.toString())) errs.push('schedule or leverage in formula');
  eq(gfPricePnl('long',100,110,2), 20, 'long price');
  eq(gfPricePnl('short',100,110,2), -20, 'short price');
  eq(gfPricePnl('long',100,90,2), -20, 'long down');
  eq(gfPricePnl('long',null,110,2), null, 'missing entry');
  const mq=gfResolveQty('margin',100,50,0.1,10);
  eq(mq&&mq.notional, 1000, 'margin notion');
  eq(mq&&mq.base, 20, 'margin coin');
  eq(mq&&mq.size, 200, 'margin zhang');
  eq(mq&&mq.margin, 100, 'margin cash');
  const snapGF=JSON.stringify(S.gateFunding||[]);
  const pLeg={kind:'leg', id:'L9', contract:'ADA_USDT', side:'long', leverage:50, entryPrice:1, changes:[{id:'a', t:1000, size:100, quanto:10}]};
  S.gateFunding=[pLeg, {kind:'row', id:'L9:1500', legId:'L9', t:1500, estimated:-2, actual:null, excluded:false}, {kind:'fee', id:'f1', legId:'L9', amount:-0.5, t:1600}];
  eq(gfBaseQty(pLeg, 4000), 1000, 'ada base');
  eq(gfPricePnl('long',1,1.1,1000), 100, 'pnl ignores 50x');
  S.rates={...S.rates, USDT:7};
  const crec=gfBuildClose(pLeg, 1.2, 3000, -0.2, 0, null);
  eq(crec.grossUSDT, 200, 'gross');
  eq(crec.fundingUSDT, -2, 'funding once');
  eq(crec.feesUSDT, -0.7, 'fees once');
  eq(crec.netUSDT, 197.3, 'net sum');
  eq(crec.pnlCNY, roundMoney(197.3*7), 'close cny');
  gfUpsertClose(crec);
  gfUpsertClose(Object.assign({}, crec, {exitPrice:1.25}));
  eq(gfCloses().length, 1, 'no duplicate close');
  const frozen=gfBuildClose(pLeg, 1.3, 3000, -0.2, 0, gfCloses()[0]);
  eq(frozen.rateUSDT, 7, 'fx frozen');
  eq(frozen.id, crec.id, 'stable id');
  S.rates.USDT=9;
  eq(gfBuildClose(pLeg, 1.3, 3000, -0.2, 0, gfCloses()[0]).pnlCNY, roundMoney(frozen.netUSDT*7), 'edit keeps fx');
  const sLeg={kind:'leg', id:'S1', contract:'ETH_USDT', side:'short', entryPrice:100, leverage:3, changes:[{id:'b', t:1, size:2, quanto:0.01}]};
  S.gateFunding.push(sLeg, {kind:'row', id:'S1:2', legId:'S1', t:2, estimated:5, actual:-0.4, excluded:false}, {kind:'fee', id:'f2', legId:'S1', amount:0.2, t:3});
  const srec=gfBuildClose(sLeg, 90, 10, 0, 0, null);
  eq(srec.grossUSDT, 0.2, 'short gross');
  eq(srec.fundingUSDT, -0.4, 'short actual fund');
  eq(srec.feesUSDT, 0.2, 'rebate');
  eq(srec.netUSDT, 0, 'short net');
  gfUpsertClose(srec);
  const beforeN=gfCloses().length;
  gfUpsertClose(srec);
  eq(gfCloses().length, beforeN, 'repeat close');
  eq(gfCloses().filter(c=>c.legId==='S1').length, 1, 'one short close');
  const dayBefore=gfDayMap()[srec.date]||0;
  S.gateFunding=S.gateFunding.filter(x=>!(x&&x.kind==='close'&&x.legId==='S1'));
  eq((gfDayMap()[srec.date]||0), dayBefore-(srec.pnlCNY||0), 'delete reverses');
  S.gateFunding=JSON.parse(snapGF);
  const snapDay=JSON.stringify(S.gateFunding||[]);
  const snapRates=JSON.stringify(S.rates||{});
  try{
    const bj=(y,m,d,h,mi,s)=>Math.round(Date.UTC(y,m-1,d,h-8,mi||0,s||0)/1000);
    const openT=bj(2026,11,20,4,55,10);
    const s0=bj(2026,11,20,8,0,0);
    const s1=bj(2026,11,22,0,0,0);
    const before=bj(2026,11,19,16,0,0);
    const legQ={kind:'leg', id:'Q1', contract:'QQQ_USDT', side:'long', leverage:2, entryPrice:648.72, changes:[{id:'c', t:openT, size:226, quanto:0.01}]};
    const hist={QQQ_USDT:[{t:before, r:0.01},{t:s0, r:'0'},{t:s1, r:'0.0003356'}]};
    const minute=t=>Math.floor(t/60)*60;
    const marks={QQQ_USDT:{}};
    marks.QQQ_USDT[minute(s0)]=644.83;
    marks.QQQ_USDT[minute(s1)]=622.8;
    const a1=gfAssembleFunding([legQ], hist, marks, {QQQ_USDT:0.01}, 7.2, []);
    eq(a1.rows.length, 2, 'skip pre-open');
    eq(a1.added, 2, 'added');
    const z=a1.rows.find(r=>r.t===s0), nz=a1.rows.find(r=>r.t===s1);
    eq(z.estimated, 0, 'zero rate kept');
    eq(z.r, 0, 'zero rate value');
    eq(nz.r, 0.0003356, 'historical rate not current');
    eq(nz.estimated, -622.8*226*0.01*0.0003356, 'qqq units ignore 2x');
    const a2=gfAssembleFunding([legQ], hist, {QQQ_USDT:{}}, {QQQ_USDT:0.01}, 9.9, a1.rows);
    eq(a2.rows.length, 2, 'resync no dup');
    eq(a2.added, 0, 'resync adds none');
    eq(a2.rows.find(r=>r.t===s1).estimated, nz.estimated, 'resync same est');
    eq(a2.rows.find(r=>r.t===s1).rateUSDT, 7.2, 'fx locked');
    eq(a2.rows.find(r=>r.t===s1).mark, 622.8, 'mark locked');
    const blank=gfAssembleFunding([legQ], {QQQ_USDT:[{t:s1, r:0.0003356}]}, {QQQ_USDT:{}}, {QQQ_USDT:0.01}, 7.2, []);
    eq(blank.rows[0].estimated, null, 'no current mark fill');
    const withAct=a1.rows.map(r=>r.t===s1?Object.assign({}, r, {actual:-0.5, pnlCNY:roundMoney(-0.5*7.2), excluded:false}):r);
    const a3=gfAssembleFunding([legQ], hist, marks, {QQQ_USDT:99}, 9, withAct);
    eq(a3.rows.find(r=>r.t===s1).actual, -0.5, 'keep actual');
    eq(a3.rows.find(r=>r.t===s1).quanto, 0.01, 'keep quanto');
    eq(gfSummarize(a3.rows, []).funding, -0.5, 'actual not plus est');
    const ex=a1.rows.map(r=>r.t===s0?Object.assign({}, r, {excluded:true}):r);
    eq(gfAssembleFunding([legQ], hist, marks, {QQQ_USDT:0.01}, 7.2, ex).rows.find(r=>r.t===s0).excluded, true, 'keep excluded');
    const orphan={kind:'row', id:'Q1:1', legId:'Q1', t:openT+10, r:0.2, size:226, quanto:0.01, mark:1, estimated:-1, actual:-0.2, rateUSDT:7.2, pnlCNY:roundMoney(-0.2*7.2), excluded:false};
    const a4=gfAssembleFunding([legQ], hist, marks, {QQQ_USDT:0.01}, 7.2, a1.rows.concat([orphan]));
    eq(a4.rows.filter(r=>r.id==='Q1:1').length, 1, 'manual row kept once');
    const closeT=bj(2026,11,22,10,0,0);
    const s2=bj(2026,11,22,16,0,0);
    const flat={kind:'leg', id:'Q1', contract:'QQQ_USDT', side:'long', leverage:2, entryPrice:648.72, changes:[{id:'c', t:openT, size:226, quanto:0.01},{id:'z', t:closeT, size:0, source:'close'}]};
    const marksFlat={QQQ_USDT:Object.assign({}, marks.QQQ_USDT, {[minute(s2)]:620})};
    const afterFlat=gfAssembleFunding([flat], {QQQ_USDT:hist.QQQ_USDT.concat([{t:s2, r:'0.0001'},{t:closeT, r:'0.0002'}])}, marksFlat, {QQQ_USDT:0.01}, 7.2, []);
    eq(afterFlat.rows.some(r=>r.t===s2), false, 'no funding after flat');
    eq(afterFlat.rows.some(r=>r.t===closeT), false, 'flat at settlement excluded');
    eq(afterFlat.rows.some(r=>r.t===s1), true, 'funding before flat');
    eq(afterFlat.rows.some(r=>r.t===s0), true, 'earlier funding kept');
    const atOpen=bj(2026,11,20,8,0,0);
    const edge={id:'E', contract:'QQQ_USDT', side:'short', changes:[{t:atOpen, size:10, quanto:0.01}]};
    const edgeRows=gfAssembleFunding([edge], {QQQ_USDT:[{t:atOpen, r:0.0001},{t:atOpen-1, r:0.0002}]}, {QQQ_USDT:{[minute(atOpen)]:100}}, {QQQ_USDT:0.01}, 7, []);
    eq(edgeRows.rows.length, 1, 'exact open in, tick before out');
    eq(edgeRows.rows[0].estimated, 100*10*0.01*0.0001, 'short receives');
    S.gateFunding=[legQ].concat(a3.rows);
    S.rates=Object.assign({}, S.rates, {USDT:7.2});
    const floating=gfPricePnl('long', 648.72, 623.54, 2.26);
    eq(Math.abs(floating-(623.54-648.72)*2.26)<1e-8, true, 'floating exists');
    eq(Object.keys(gfDayMap()).length, 0, 'open rows not income');
    eq(gfTodayCNY(), null, 'floating not today');
    eq(gfCumCNY(), 0, 'floating not cum');
    eq(buildBookEvents().filter(e=>e.filter==='perp').length, 0, 'open not in book');
    const assetsOpen=assetTotals().assets;
    S.gateFunding=[];
    eq(assetTotals().assets, assetsOpen, 'notional not in assets');
    S.gateFunding=[legQ].concat(a3.rows, [{kind:'fee', id:'feeQ', legId:'Q1', t:s0, amount:-1}]);
    const rec=gfBuildClose(legQ, 623.54, closeT, -0.25, 0.1, null);
    eq(rec.date, '2026-11-22', 'close beijing day');
    eq(rec.baseQty, 2.26, 'coin qty');
    eq(rec.grossUSDT, (623.54-648.72)*2.26, 'price once');
    eq(rec.fundingUSDT, -0.4, 'actual plus adj once');
    eq(rec.feesUSDT, -1.25, 'fees once');
    eq(rec.netUSDT, rec.grossUSDT+rec.fundingUSDT+rec.feesUSDT, 'net parts once');
    gfUpsertClose(rec);
    gfUpsertClose(Object.assign({}, rec, {exitPrice:rec.exitPrice}));
    eq(gfCloses().length, 1, 'close stored once');
    eq(gfDayMap()['2026-11-22'], rec.pnlCNY, 'close day once');
    eq(gfDayMap()['2026-11-20'], undefined, 'funding day not booked');
    eq(gfCumCNY(), rec.pnlCNY, 'cum is that one close');
    const booked=JSON.stringify(gfCloses());
    const again=gfAssembleFunding([legQ], hist, marks, {QQQ_USDT:0.01}, 7.2, gfRows());
    const rest=gfEnsure().filter(x=>x&&x.kind!=='row'&&x.kind!=='meta');
    S.gateFunding=rest.concat(again.rows, [{kind:'meta', at:Date.now(), error:'', gaps:[], specs:{}}]);
    eq(JSON.stringify(gfCloses()), booked, 'sync does not rewrite close');
    eq(gfDayMap()['2026-11-22'], rec.pnlCNY, 'day still once after sync');
    const book=buildBookEvents().filter(e=>e.filter==='perp');
    eq(book.length, 1, 'one book close');
    eq(book[0].date, '2026-11-22', 'book on close day');
    eq(book[0].amount, rec.pnlCNY, 'book amount once');
    S.gateFunding=S.gateFunding.filter(x=>!(x&&x.kind==='close'));
    eq(gfDayMap()['2026-11-22'], undefined, 'delete close drops income');
    eq(gfRows().some(r=>r.actual===-0.5), true, 'rows survive delete');
    eq(gfTodayCNY(), null, 'delete leaves floating out');
    const fold=gfNewHistoryFold();
    gfFoldHistoryPage(fold, [{t:300, r:'0.2'},{t:200, r:'0'}], 150);
    eq(fold.done, false, 'page continues');
    eq(fold.to, 199, 'next to');
    gfFoldHistoryPage(fold, [{t:200, r:'0'},{t:100, r:'0.1'}], 150);
    eq(fold.done, true, 'stops at open');
    eq(fold.rows.length, 3, 'deduped pages');
    eq(fold.rows.filter(r=>r.t===200).length, 1, 'overlap once');
    const stuck=gfNewHistoryFold();
    gfFoldHistoryPage(stuck, [{t:300, r:1},{t:200, r:1}], 0);
    gfFoldHistoryPage(stuck, [{t:300, r:1},{t:200, r:1}], 0);
    eq(stuck.done, true, 'ignored to stops');
    eq(stuck.rows.length, 2, 'stuck page once');
    const session={errs:{}};
    let stopped=false;
    try{ gfHitErr(session, '/futures/usdt/funding_rate', 'HTTP 500'); }catch(e){ stopped=true; }
    eq(stopped, false, 'first error continues');
    try{ gfHitErr(session, '/futures/usdt/funding_rate', 'HTTP 500'); stopped=false; }catch(e){ stopped=!!(e&&e.stop); }
    eq(stopped, true, 'second identical stops');
    const nowMs=Date.UTC(2026,10,22,2,18,0);
    const staleAt=Date.UTC(2026,10,19,21,10,0);
    const openLeg=[{contract:'QQQ_USDT'}];
    eq(gfFundingDue({at:null, specs:{}}, openLeg, nowMs, 'poll'), true, 'never synced');
    eq(gfFundingDue({at:staleAt, specs:{}}, openLeg, nowMs, 'poll'), true, 'cross day due');
    eq(gfFundingDue({at:nowMs-5*60*1000, specs:{}}, openLeg, nowMs, 'poll'), false, 'recent poll waits');
    eq(gfFundingDue({at:nowMs-5*60*1000, specs:{QQQ_USDT:{next:Math.floor(nowMs/1000)-10}}}, openLeg, nowMs, 'poll'), true, 'settlement passed');
    eq(gfFundingDue({at:nowMs-20*60*1000, specs:{}}, openLeg, nowMs, 'open'), true, 'reopen after 15m');
    eq(gfFundingDue({at:nowMs-5*60*1000, specs:{}}, openLeg, nowMs, 'open'), false, 'fresh reopen skips');
    eq(gfFundingDue({at:null, specs:{}}, [], nowMs, 'open'), false, 'flat skips');
    const daySrc=[renderAll, renderWeek, showDay, buildBookEvents, renderCal, assetTotals, renderInvest].map(fn=>String(fn)).join('\n');
    if(/gfPricePnl|gfLegFunding|upnl/.test(daySrc)) errs.push('open perp mixed into day income');
  }finally{
    S.gateFunding=JSON.parse(snapDay);
    S.rates=JSON.parse(snapRates);
  }
  const snapH=JSON.stringify(S.gateFunding||[]);
  const markNow=652.67, entry=648.72;
  S.gateFunding=[{kind:'leg', id:'QZ', contract:'QQQ_USDT', side:'long', entryPrice:entry, leverage:2, changes:[{id:'o', t:1, size:226, quanto:0.01}]}, {kind:'close', id:'close:QZ', legId:'QZ', exitPrice:623.54, grossUSDT:(623.54-entry)*2.26, fundingUSDT:-1.8784, feesUSDT:-0.2, netUSDT:(623.54-entry)*2.26-1.8784-0.2, rateUSDT:6.6813, pnlCNY:roundMoney(((623.54-entry)*2.26-1.8784-0.2)*6.6813)}];
  const closeSeen=gfCloseView(S.gateFunding[0]);
  eq(closeSeen.priced, true, 'close priced');
  eq(closeSeen.gross, (623.54-entry)*2.26, 'gross from exit not mark');
  if(Math.abs(closeSeen.gross-(markNow-entry)*2.26)<1e-6) errs.push('used live mark as exit');
  eq(closeSeen.rate, 6.6813, 'fx frozen');
  eq(closeSeen.funding, -1.8784, 'funding exposed for display');
  eq(closeSeen.gross+closeSeen.funding, (623.54-entry)*2.26-1.8784, 'realized spread nets funding');
  eq(closeSeen.net, closeSeen.gross+(-1.8784)+(-0.2), 'net includes fees');
  const bare={id:'Q0', entryPrice:entry};
  eq(gfCloseView(bare), null, 'no close no invent');
  const a={p:{id:'1', name:'英伟达', type:'stock', symbolNorm:'usNVDA', currency:'USD'}, h:{real:10, buyAmt:100, realCNY:70, pct:10, firstBuy:'2026-11-10'}};
  const b={p:{id:'2', name:'英伟达', type:'stock', symbolNorm:'usNVDA', currency:'USD'}, h:{real:-20, buyAmt:80, realCNY:-140, pct:-25, firstBuy:'2026-11-12'}};
  const c={p:{id:'3', name:'英伟达', type:'stock', symbolNorm:'usNVDA', currency:'HKD'}, h:{real:5, buyAmt:50, realCNY:4, pct:10, firstBuy:'2026-11-01'}};
  const gs=histGroups([b,a,c]);
  eq(gs.length, 2, 'currency not merged');
  const usd=gs.find(g=>g.currency==='USD');
  eq(usd.items.length, 2, 'same symbol grouped');
  eq(usd.pct, (10-20)/(100+80)*100, 'pct not summed');
  eq(usd.realCNY, 70-140, 'cny summed once');
  S.gateFunding=JSON.parse(snapH);
  return errs;
}

function renderAll(){
  if(!rootEl) return;
  if(anyModalOpen()){ pendingRender=true; return; }
  const keepY=(typeof window!=='undefined'&&rootEl.isConnected&&!rootEl.closest('.hidden'))?window.scrollY:0;
  const inv=investValue(), debt=debtValue();
  const mix=assetTotals();
  const assets=mix.assets;
  const net=assets-debt;
  tweenFig(byId('netWorth'), net, '¥'+fmt(net), true);
  byId('totalAssets').textContent='¥'+fmt(assets);
  byId('totalDebt').textContent='¥'+fmt(debt);
  const fxT=fxTodayCNY();
  const gT=gfTodayCNY();
  const dayAdd=(fxT||0)+(gT||0);
  const dayShow=inv.day!=null?(inv.day+dayAdd):((fxT!=null||gT!=null)?dayAdd:null);
  const tp=byId('todayPnl');
  if(dayShow!=null){ tp.className='sum-v sm '+(dayShow>=0?'up':'down'); tweenFig(tp, dayShow, fmtP(dayShow), false); }
  else { tp._n=null; tp.textContent='需刷新行情'; tp.className='sum-v sm neu'; }
  const ip=byId('investPnl');
  const cumShow=inv.cum+fxCumCNY()+gfCumCNY();
  ip.className='sum-v sm '+(cumShow>=0?'up':'down');
  tweenFig(ip, cumShow, fmtP(cumShow), false);
  byId('lastU').textContent=S.lastRefresh?'上次刷新：'+new Date(S.lastRefresh).toLocaleString('zh-CN'):'尚未刷新';
  renderRates();

  byId('homeStats').innerHTML='';
  renderAssetMix('homeStats', true);
  renderAssetMix('mineStats', false);
  const heroMix=byId('heroMix');
  if(heroMix){
    const fxLine=fxAccounts().length?`<div class="money-line"><span>外汇交易</span><b>¥${fmt(mix.fx)}</b></div>`:'';
    heroMix.innerHTML=moneyBar([{v:mix.mv,cls:'hold'},{v:mix.idle,cls:'cash'},{v:mix.fx,cls:'fx'},{v:mix.other,cls:'oth'}])
      +`<div class="money-pair"><div><div class="l">投资持仓</div><div class="v">¥${fmt(mix.mv)}</div></div><div><div class="l">投资闲钱</div><div class="v">¥${fmt(mix.idle)}</div></div></div>`
      +fxLine+`<div class="money-line"><span>其他账户</span><b>¥${fmt(mix.other)}</b></div>`;
  }
  // 本月收支
  const ym=today().slice(0,7);
  let minc=0, mexp=0;
  S.ledger.forEach(t=>{
    if(!t.date||!String(t.date).startsWith(ym)) return;
    if(t.type==='income') minc+=(+t.amount||0);
    else if(t.type==='expense') mexp+=(+t.amount||0);
  });
  const mnet=minc-mexp;
  const monthHtml=moneyCard({
    k:'本月结余', main:'¥'+fmt(mnet), mainCls:mnet>=0?'down':'up',
    bar:moneyBar([{v:minc,cls:'inc'},{v:mexp,cls:'exp'}]),
    pair:[{l:'本月收入',v:'¥'+fmt(minc),cls:'down'},{l:'本月支出',v:'¥'+fmt(mexp),cls:'up'}],
    extra:`<div class="money-line"><span>记账笔数</span><b>${S.ledger.filter(t=>t.date&&String(t.date).startsWith(ym)).length}</b></div>`
  });
  const ms=byId('monthStats'); if(ms) ms.innerHTML=monthHtml;
  const ms2=byId('monthStats2'); if(ms2) ms2.innerHTML=monthHtml;

  const items=S.positions.filter(p=>(+p.qty||0)>1e-10).map(p=>{const c=calcPos(p); return {name:p.name,day:c.dayPnlCNY,cum:c.cumulativeCNY};})
    .filter(x=>x.day!=null).sort((a,b)=>Math.abs(b.day)-Math.abs(a.day));
  if(fxT!=null) items.push({name:'外汇交易', day:fxT});
  if(gT!=null) items.push({name:'合约平仓', day:gT});
  items.sort((a,b)=>Math.abs(b.day)-Math.abs(a.day));
  const box=byId('dayContrib');
  if(!items.length) box.innerHTML='<div class="empty">刷新行情后显示</div>';
  else box.innerHTML=items.map(it=>`<div class="item"><div class="item-top"><div class="item-name">${esc(it.name)}</div><div class="item-pnl ${it.day>=0?'up':'down'}">${fmtP(it.day)}</div></div></div>`).join('');

  renderMonthAssets();

  renderAccounts();
  renderInvest();
  renderDebts();
  renderLedger();
  renderCal();
  fillSelects();
  renderQuick();
  renderAlloc();
  renderGoal();
  renderBook();
  renderSpendCal();
  renderGateFunding();
  if(keepY&&typeof window!=='undefined'&&Math.abs(window.scrollY-keepY)>1) window.scrollTo(0,keepY);
}

function renderAccounts(){
  const el=byId('accList');
  const list=S.accounts||[];
  const typeName={bank:'银行卡',alipay:'支付宝',wechat:'微信',invest:'投资',cash:'现金',other:'其他'};
  if(!list.length){ el.innerHTML='<div class="empty">点击 ＋ 添加银行卡、支付宝或投资账户</div>'; }
  else el.innerHTML=list.map(a=>{
    if(isFxAcc(a)){
      const fx=a.fx||{};
      const cny=toCNY(+a.balance||0,'USD');
      const sign=n=>n<0?'-':'';
      const usd=n=>sign(n)+money(Math.abs(+n||0),'USD');
      const others=S.accounts.filter(x=>!isFxAcc(x)&&!isInvestAcc(x));
      const sel=`<div class="form-g" style="margin-top:8px"><label>入金/出金对应账户</label><select class="form-c" onchange="WBAssetAct.fxSetFlowAcc('${a.id}', this.value)"><option value="">不对应其他账户</option>${others.map(o=>`<option value="${o.id}" ${(fx.flowAccId||'')===o.id?'selected':''}>${esc(o.name)}</option>`).join('')}</select></div>`;
      const syncTxt=fx.syncedAt?('同步 '+rateTimeStr(fx.syncedAt)):'尚未同步';
      const rateTxt='汇率 USD '+fmtRate(S.rates&&S.rates.USD)+' · '+(S.rates&&S.rates.updatedAt?rateTimeStr(S.rates.updatedAt):'未更新');
      return `<div class="item">
        <div class="item-name">${esc(a.name)} <span class="badge fx">外汇交易</span></div>
        ${moneyCard({compact:true, k:'美元余额', main:money(+a.balance||0,'USD'),
          pair:[{l:'已实现盈亏', v:usd(fx.realizedPnl), cls:(+fx.realizedPnl||0)>=0?'up':'down'}, {l:'净入金', v:usd(fx.netDeposits)}],
          extra:`<p class="hint" style="margin-top:6px">折合人民币 ¥${fmt(cny)}</p>`})}
        ${sel}
        <p class="hint">${esc(syncTxt)} · ${esc(rateTxt)}</p>
        ${fx.error?`<p class="hint" style="color:var(--warning)">${esc(fx.error)}</p>`:''}
        <div class="btn-row">
          <button class="btn-sm" onclick="WBAssetAct.syncFx({manual:true})">同步</button>
          <button class="btn-sm pri" onclick="WBAssetAct.editAcc('${a.id}')">编辑</button>
          <button class="btn-sm dan" onclick="WBAssetAct.delAcc('${a.id}')">删除</button>
        </div>
      </div>`;
    }
    if(isInvestAcc(a)){
      const mv=accountMvCNY(a), idle=idleCNY(a), cur=accCurrency(a);
      const idleTxt=cur==='CNY'?('¥'+fmt(idleCash(a))):money(idleCash(a),cur);
      return `<div class="item">
        <div class="item-name">${esc(a.name)} <span class="badge invest">投资</span></div>
        ${moneyCard({compact:true, k:'总额', main:'¥'+fmt(mv+idle),
          bar:moneyBar([{v:mv,cls:'hold'},{v:idle,cls:'cash'}]),
          pair:[{l:'持仓市值',v:'¥'+fmt(mv)},{l:'闲钱',v:idleTxt}]})}
        <div class="btn-row">
          <button class="btn-sm pri" onclick="WBAssetAct.editAcc('${a.id}')">编辑</button>
          <button class="btn-sm dan" onclick="WBAssetAct.delAcc('${a.id}')">删除</button>
        </div>
      </div>`;
    }
    const bal=+a.balance||0; // 余额为 0 时不显示余额数字（行保留，以后还能往里转钱）
    const cur=accCurrency(a);
    const shown=cur==='CNY'?('¥'+fmt(bal)):money(bal,cur);
    return `<div class="item">
      <div class="item-top">
        <div><div class="item-name">${esc(a.name)}</div>
          <div class="item-meta"><span class="badge ${a.type}">${typeName[a.type]||a.type}</span>${bal===0?'':' · 余额'}</div>
        </div>
        ${bal===0?'':'<div class="item-r"><div class="item-v">'+shown+'</div></div>'}
      </div>
      <div class="btn-row">
        <button class="btn-sm pri" onclick="WBAssetAct.editAcc('${a.id}')">编辑</button>
        <button class="btn-sm dan" onclick="WBAssetAct.delAcc('${a.id}')">删除</button>
      </div>
    </div>`;
  }).join('');
  renderXferList();
}

function histStats(p){
  ensureTrades(p);
  let buyQ=0, buyAmt=0, sellQ=0, sellAmt=0, firstBuy='', lastSell='';
  for(const t of p.trades){
    const q=+t.qty||0, pr=+t.price||0, f=+t.fee||0;
    if(t.side==='sell'){ sellQ+=q; sellAmt+=q*pr-f; if(!lastSell||t.date>lastSell) lastSell=t.date; }
    else { buyQ+=q; buyAmt+=q*pr+f; if(!firstBuy||t.date<firstBuy) firstBuy=t.date; }
  }
  const avgBuy=buyQ?buyAmt/buyQ:0, avgSell=sellQ?sellAmt/sellQ:0;
  const real=+p.realizedPnl||0;
  const pct=buyAmt?real/buyAmt*100:null;
  return {buyQ,buyAmt,sellQ,sellAmt,avgBuy,avgSell,firstBuy,lastSell,real,pct,realCNY:toCNY(real,p.currency)};
}
let histOpen={};
function toggleHistGroup(i){ histOpen[i]=!histOpen[i]; renderInvest(); }
function histGroups(list){
  const order=[], map={};
  (list||[]).forEach(item=>{
    const p=item.p||{};
    const sym=String(p.symbolNorm||p.symbol||'').trim().toLowerCase();
    const key=[p.type||'', sym, p.currency||'CNY'].join('|');
    if(!map[key]){ map[key]={key, name:p.name, symbol:p.symbolNorm||p.symbol, type:p.type, currency:p.currency||'CNY', items:[]}; order.push(map[key]); }
    map[key].items.push(item);
  });
  return order.map(g=>{
    let real=0, buyAmt=0, realCNY=0;
    g.items.forEach(it=>{ real+=+it.h.real||0; buyAmt+=+it.h.buyAmt||0; realCNY+=+it.h.realCNY||0; });
    g.items.sort((a,b)=>String((b.h&&b.h.lastSell)||'').localeCompare(String((a.h&&a.h.lastSell)||'')));
    return Object.assign(g, {real, buyAmt, realCNY, pct:buyAmt?real/buyAmt*100:null});
  }).sort((a,b)=>{
    const la=a.items.reduce((m,it)=>{const d=(it.h&&it.h.lastSell)||'';return d>m?d:m;},'');
    const lb=b.items.reduce((m,it)=>{const d=(it.h&&it.h.lastSell)||'';return d>m?d:m;},'');
    return lb.localeCompare(la);
  });
}
function closedRoundStatsHTML(hist){
  const rounds=(hist||[]).map(it=>+it.h.realCNY||0);
  if(!rounds.length) return '';
  const wins=rounds.filter(v=>v>0), losses=rounds.filter(v=>v<0), flat=rounds.length-wins.length-losses.length;
  const grossWin=wins.reduce((s,v)=>s+v,0), grossLoss=losses.reduce((s,v)=>s+v,0);
  const avgWin=wins.length?grossWin/wins.length:null;
  const avgLoss=losses.length?grossLoss/losses.length:null;
  const payoff=(avgWin!=null&&avgLoss)?avgWin/Math.abs(avgLoss):null;
  const total=grossWin+grossLoss;
  const winRate=wins.length/rounds.length*100;
  const breakEven=payoff?100/(1+payoff):null;
  const cell=(label,value,cls)=>`<div><div class="item-meta">${label}</div><div class="item-pnl ${cls||''}">${value}</div></div>`;
  return `<div class="item">
    <div class="item-top"><div class="item-name">已平仓统计</div><div class="item-r"><div class="item-pnl ${total>=0?'up':'down'}">${fmtP(total)}</div><div class="item-meta">${rounds.length} 轮 · 赚 ${wins.length} · 亏 ${losses.length}${flat?` · 平 ${flat}`:''}</div></div></div>
    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:10px">
      ${cell('胜率',fmt(winRate,1)+'%')}
      ${cell('平均赚',avgWin==null?'--':fmtP(avgWin),'up')}
      ${cell('平均亏',avgLoss==null?'--':fmtP(avgLoss),'down')}
      ${cell('盈亏比',payoff==null?'--':fmt(payoff,2))}
      ${cell('保本胜率',breakEven==null?'--':fmt(breakEven,1)+'%')}
      ${cell('每轮期望',fmtP(total/rounds.length),total>=0?'up':'down')}
    </div>
  </div>`;
}
let posView='open';
function setPosView(v){ posView=v==='done'?'done':'open'; renderInvest(); }
function renderInvest(){
  renderCumPnl();
  renderInvestCash();
  const q=(byId('posQ')?.value||'').toLowerCase();
  const ft=byId('posType')?.value||'';
  S.positions.forEach(p=>{ if(!Array.isArray(p.trades)||!p.trades.length) recalcPos(p); });
  const match=p=> (!q || (p.name||'').toLowerCase().includes(q)||(p.symbol||'').toLowerCase().includes(q)||(p.symbolNorm||'').toLowerCase().includes(q))
    && (!ft || p.type===ft);
  const lastTradeKey=p=>{ let k=''; (p.trades||[]).forEach(t=>{ const d=String(t.date||''); if(d>k) k=d; }); return k; };
  const byRecent=(a,b)=>lastTradeKey(b.p).localeCompare(lastTradeKey(a.p));
  const openList=S.positions.filter(p=>(+p.qty||0)>1e-10 && match(p)).map(p=>({p,c:calcPos(p)})).sort(byRecent);
  const doneList=S.positions.filter(p=>(+p.qty||0)<=1e-10 && Array.isArray(p.trades) && p.trades.length && match(p)).map(p=>({p,c:calcPos(p)})).sort(byRecent);
  const pvTabs=byId('posViewTabs');
  if(pvTabs) pvTabs.innerHTML=`<button type="button" class="subtab${posView==='open'?' on':''}" onclick="WBAssetAct.setPosView('open')">未平仓（${openList.length}）</button><button type="button" class="subtab${posView==='done'?' on':''}" onclick="WBAssetAct.setPosView('done')">已平仓（${doneList.length}）</button>`;
  const closedView=posView==='done';
  const list=closedView?doneList:openList;
  byId('posCnt').textContent=list.length+' 个';
  const el=byId('posList');
  if(!list.length){ el.innerHTML=closedView?'<div class="empty">暂无已平仓持仓</div>':'<div class="empty">暂无持仓</div>'; }
  else {
    const total=list.reduce((s,{c})=>s+(c.valueCNY||c.costCNY||0),0)||1;
    el.innerHTML=list.map(({p,c})=>{
      const w=((c.valueCNY||c.costCNY||0)/total*100);
      const tc={stock:'var(--c-stock)',fund:'var(--c-fund)',crypto:'var(--c-crypto)',other:'var(--c-other)'}[p.type]||'var(--c-other)';
      const ch=esc(String(p.name||p.symbolNorm||p.symbol||'?').trim().charAt(0)||'?');
      const h=closedView?histStats(p):null;
      const rightCol=closedView
        ? `<div class="item-r"><div class="item-pnl ${c.realizedCNY>=0?'up':'down'}">已实现 ${fmtP(c.realizedCNY)}</div></div>`
        : `<div class="item-r"><div class="item-v">${c.valueCNY!=null?'¥'+fmt(c.valueCNY):'--'}</div>
          <div class="item-pnl ${c.cumulativeCNY>=0?'up':'down'}">累计 ${fmtP(c.cumulativeCNY)}</div></div>`;
      const midBar=closedView?'':`<div class="pos-bar"><span class="pos-lab">占总持仓</span><div class="weight-bar"><div style="width:${Math.min(100,w)}%"></div></div><span class="pos-pct">${fmt(w,1)}%</span></div>`;
      const metaLine=closedView
        ? `<div class="item-meta">已平仓 · 买入 ${fmt(h.buyQ,4)}${h.sellQ?` · 卖出 ${fmt(h.sellQ,4)}`:''}${h.firstBuy?` · ${esc(h.firstBuy)}`:''}${h.lastSell?` → ${esc(h.lastSell)}`:''}</div>`
        : `<div class="item-meta">数量 ${fmt(p.qty,4)} · 成本 ${fmt(p.cost)} · 现价 ${c.has?fmt(p.price):'<span style="color:var(--warning)">待更新</span>'}
          ${c.dayPnlCNY!=null?` · <span class="item-pnl ${c.dayPnlCNY>=0?'up':'down'}">今 ${fmtP(c.dayPnlCNY)}</span>`:''}
        </div>`;
      return `<div class="item">
        <div class="pos-top">
          <span class="chip" style="background:${tc}">${ch}</span>
          <div><div class="item-name">${esc(p.name)}</div>
          <div class="item-meta"><span class="badge ${p.type}">${typeLabel(p.type)}</span> ${esc(p.symbolNorm||p.symbol||'')}</div></div>
          ${rightCol}
        </div>
        ${midBar}
        ${metaLine}
        ${c.pendingQty>0?`<div class="item-meta" style="color:var(--warning)">待确认 ${fmt(c.pendingQty,4)} 份，${esc(c.pendingConfirmDate||'')} 确认</div>`:''}
        ${(!closedView&&p.priceError)?`<div style="font-size:12px;color:var(--warning);margin-top:3px">行情获取失败：${esc(p.priceError)}</div>`:''}
        <div class="btn-row">
          <button class="btn-sm pri" onclick="WBAssetAct.openTrade('${p.id}','buy')">加仓</button>
          <button class="btn-sm warn" onclick="WBAssetAct.openTrade('${p.id}','sell')">减仓</button>
          <button class="btn-sm dan" onclick="WBAssetAct.openTrade('${p.id}','clear')">清仓</button>
          <button class="btn-sm" onclick="WBAssetAct.openPrice('${p.id}')">改价</button>
          <button class="btn-sm" onclick="WBAssetAct.editPos('${p.id}')">编辑</button>
          <button class="btn-sm dan" onclick="WBAssetAct.delPos('${p.id}')">删除</button>
        </div>
        ${tradeHist(p)}
      </div>`;
    }).join('');
  }
  let hist=S.positions.filter(p=>(+p.qty||0)<=1e-10 && match(p)).map(p=>({p,h:histStats(p)}));
  const groups=histGroups(hist);
  const hc=byId('histCnt'); if(hc) hc.textContent=groups.length+' 个';
  const hl=byId('histList');
  if(hl){
    if(!groups.length) hl.innerHTML='<div class="empty">清仓后的股票/基金/加密会出现在这里</div>';
    else hl.innerHTML=closedRoundStatsHTML(hist)+groups.map((g,i)=>{
      const open=!!histOpen[i];
      const rounds=g.items.map(({p,h})=>`<div class="item">
        <div class="item-meta">${esc(p.name)} · 买入 ${fmt(h.buyQ,4)} · 均价 ${fmt(h.avgBuy,4)} · ${esc(h.firstBuy||'-')}${h.sellQ?` → 卖出 ${fmt(h.sellQ,4)} · 均价 ${fmt(h.avgSell,4)} · ${esc(h.lastSell||'-')}`:''}</div>
        <div class="item-meta">本轮 ${fmtP(h.realCNY)}${h.pct!=null?(' · '+((h.pct>=0?'+':'')+fmt(h.pct,2)+'%')):''}</div>
        ${tradeHist(p)}
        <div class="btn-row"><button class="btn-sm" onclick="WBAssetAct.editPos('${p.id}')">编辑</button><button class="btn-sm dan" onclick="WBAssetAct.delPos('${p.id}')">删除</button></div>
      </div>`).join('');
      return `<div class="item">
        <div class="item-top">
          <div><div class="item-name">${esc(g.name||g.symbol)}</div>
            <div class="item-meta"><span class="badge ${g.type}">${typeLabel(g.type)}</span> ${esc(g.symbol||'')} · ${g.items.length} 轮</div>
          </div>
          <div class="item-r">
            <div class="item-pnl ${g.realCNY>=0?'up':'down'}">${fmtP(g.realCNY)}</div>
            <div class="item-meta">${g.pct!=null?(g.pct>=0?'+':'')+fmt(g.pct,2)+'%':''}</div>
          </div>
        </div>
        <button type="button" class="more-btn" onclick="WBAssetAct.toggleHistGroup(${i})">${open?'收起交易记录':'展开交易记录'}</button>
        ${open?rounds:''}
      </div>`;
    }).join('');
  }
  const dl=byId('dcaList');
  if(!S.dca.length) dl.innerHTML='<div class="empty">暂无定投计划</div>';
  else dl.innerHTML=S.dca.map(d=>{
    const pos=S.positions.find(p=>p.id===d.posId);
    return `<div class="item">
      <div class="item-top"><div class="item-name">${esc(pos?pos.name:d.posId)}</div>
        <div class="item-v">¥${fmt(d.amount)}/${{daily:'天',weekly:'周',biweekly:'两周',monthly:'月'}[d.cycle]||d.cycle}</div>
      </div>
      <div class="item-meta">下次 ${d.nextDate||'-'}</div>
      <div class="btn-row">
        <button class="btn-sm pri" onclick="WBAssetAct.runDca('${d.id}')">执行定投</button>
        <button class="btn-sm dan" onclick="WBAssetAct.delDca('${d.id}')">删除</button>
      </div>
    </div>`;
  }).join('');
}

function renderDebts(){
  const el=byId('debtList');
  if(!S.debts.length){ el.innerHTML='<div class="empty">暂无待还</div>'; return; }
  el.innerHTML=S.debts.map(d=>`
    <div class="item">
      <div class="item-top">
        <div><div class="item-name">${esc(d.name)}</div>
          <div class="item-meta"><span class="badge debt">${{credit:'信用卡',huabei:'花呗/白条',loan:'贷款',other:'其他'}[d.type]}</span>
            ${d.dueDate?'还款日 '+d.dueDate:''}</div>
        </div>
        <div class="item-r"><div class="item-v" style="color:var(--danger)">¥${fmt(+d.amount||0)}</div></div>
      </div>
      <div class="btn-row">
        <button class="btn-sm pri" onclick="WBAssetAct.editDebt('${d.id}')">编辑</button>
        <button class="btn-sm dan" onclick="WBAssetAct.delDebt('${d.id}')">删除</button>
      </div>
    </div>`).join('');
}

let spendY=null, spendM=null, spendSel='';
function compactAmt(n){
  const x=Math.abs(+n||0);
  const t=v=>String(Math.round(v*10)/10).replace(/\.0$/,'');
  if(x>=1e8) return t(x/1e8)+'亿';
  if(x>=1e4) return t(x/1e4)+'万';
  if(x>=1000) return t(x/1000)+'k';
  if(Math.abs(x-Math.round(x))<0.001) return String(Math.round(x));
  return t(x);
}
function daySpend(ds){
  let exp=0, inc=0; const items=[];
  (S.ledger||[]).forEach(t=>{
    if(!t||t.date!==ds) return;
    if(t.type==='expense'){ exp+=+t.amount||0; items.push(t); }
    else if(t.type==='income'){ inc+=+t.amount||0; items.push(t); }
  });
  items.sort((a,b)=>(a.createdAt||0)-(b.createdAt||0));
  return {exp,inc,items};
}
function spendNav(d){
  if(spendY==null){ const n=new Date(); spendY=n.getFullYear(); spendM=n.getMonth(); }
  spendM+=d;
  if(spendM>11){ spendM=0; spendY++; }
  if(spendM<0){ spendM=11; spendY--; }
  const prefix=`${spendY}-${String(spendM+1).padStart(2,'0')}`;
  if(spendSel && !String(spendSel).startsWith(prefix)) spendSel='';
  renderSpendCal();
}
function spendPick(ds){ spendSel=ds; renderSpendCal(); }
function hookSpendSwipe(id){
  const el=byId(id);
  if(!el||el.dataset.swipe) return;
  el.dataset.swipe='1';
  let x=0,y=0,moved=false;
  el.addEventListener('pointerdown',e=>{ x=e.clientX; y=e.clientY; moved=false; });
  el.addEventListener('pointerup',e=>{
    const dx=e.clientX-x, dy=e.clientY-y;
    if(Math.abs(dx)>48 && Math.abs(dx)>Math.abs(dy)*1.2){ moved=true; spendNav(dx<0?1:-1); }
  });
  el.addEventListener('click',e=>{ if(moved){ e.stopPropagation(); e.preventDefault(); moved=false; } }, true);
}
function renderSpendCal(){
  if(spendY==null){ const n=new Date(); spendY=n.getFullYear(); spendM=n.getMonth(); }
  const prefix=`${spendY}-${String(spendM+1).padStart(2,'0')}`;
  const first=new Date(spendY,spendM,1).getDay();
  const days=new Date(spendY,spendM+1,0).getDate();
  const td=today();
  let mExp=0, mInc=0;
  (S.ledger||[]).forEach(t=>{
    if(!t||!t.date||!String(t.date).startsWith(prefix)) return;
    if(t.type==='expense') mExp+=+t.amount||0;
    else if(t.type==='income') mInc+=+t.amount||0;
  });
  let cells='';
  for(let i=0;i<first;i++) cells+='<div class="spend-d pad"></div>';
  for(let d=1;d<=days;d++){
    const ds=`${prefix}-${String(d).padStart(2,'0')}`;
    const s=daySpend(ds);
    let cls='spend-d';
    if(ds===td) cls+=' today';
    if(ds===spendSel) cls+=' sel';
    const ex=s.exp>0?`<div class="ex">${compactAmt(s.exp)}</div>`:'';
    const inc=s.inc>0?`<div class="in">${compactAmt(s.inc)}</div>`:'';
    cells+=`<div class="${cls}" onclick="WBAssetAct.spendPick('${ds}')"><div class="dn">${d}</div>${ex}${inc}</div>`;
  }
  const head=['日','一','二','三','四','五','六'].map(x=>`<div class="spend-h">${x}</div>`).join('');
  const sum=`<div class="money-pair" style="margin:4px 0 8px"><div><div class="l">本月支出</div><div class="v" style="color:var(--danger)">¥${fmt(mExp)}</div></div><div><div class="l">本月收入</div><div class="v" style="color:var(--success)">¥${fmt(mInc)}</div></div></div>`;
  let detailTitle='点某一天查看当天记账', detail='<div class="empty">点日期查看这一天的收入和支出</div>';
  if(spendSel){
    const s=daySpend(spendSel);
    detailTitle=spendSel;
    detail=s.items.length?s.items.map(t=>{
      const acc=S.accounts.find(a=>a.id===t.accId);
      const sign=t.type==='income'?'+':'-';
      const col=t.type==='income'?'var(--success)':'var(--danger)';
      return `<div class="item"><div class="item-top"><div><div class="item-name">${esc(t.note||(t.type==='income'?'收入':'支出'))}</div><div class="item-meta">${esc(acc?acc.name:'')}</div></div><div class="item-v" style="color:${col}">${sign}¥${fmt(+t.amount||0)}</div></div></div>`;
    }).join(''):'<div class="empty">这天没有收支</div>';
  }
  const html=`<div class="spend-nav"><button type="button" class="btn-sm" onclick="WBAssetAct.spendNav(-1)" aria-label="上个月">‹</button><b>${spendY}年${spendM+1}月</b><button type="button" class="btn-sm" onclick="WBAssetAct.spendNav(1)" aria-label="下个月">›</button></div>${sum}<div class="spend-grid">${head}</div><div class="spend-grid" style="margin-top:2px">${cells}</div><div class="card-t" style="margin-top:8px">${esc(detailTitle)}</div>${detail}`;
  const spendRoot=byId('spendCardRecord');
  if(spendRoot) spendRoot.innerHTML=html;
  hookSpendSwipe('spendCardRecord');
}
function renderLedger(){
  const el=byId('ledList');
  const list=[...S.ledger].slice(0,30);
  if(!list.length){ el.innerHTML='<div class="empty">暂无记账</div>'; return; }
  const trail=assetTrail();
  el.innerHTML=list.map(t=>{
    const acc=S.accounts.find(a=>a.id===t.accId);
    const sign=t.type==='income'?'+':'-';
    const col=t.type==='income'?'var(--success)':(t.type==='expense'?'var(--danger)':'var(--muted)');
    return `<div class="item"><div class="item-top">
      <div><div class="item-name">${esc(t.note||t.type)}</div><div class="item-meta">${t.date} · ${esc(acc?acc.name:'')}</div>${balNoteHtml(trail['led:'+t.id])}</div>
      <div class="item-v" style="color:${col}">${sign}¥${fmt(+t.amount||0)}</div>
    </div></div>`;
  }).join('');
}

// Calendar
function calNav(d){ calM+=d; if(calM>11){calM=0;calY++;} if(calM<0){calM=11;calY--;} renderCal(); }
function renderCal(){
  if(calY==null){ const n=new Date(); calY=n.getFullYear(); calM=n.getMonth(); }
  byId('calTitle').textContent=`${calY}-${String(calM+1).padStart(2,'0')}`;
  byId('calHead').innerHTML=['日','一','二','三','四','五','六'].map(x=>`<div class="cal-h">${x}</div>`).join('');
  const first=new Date(calY,calM,1).getDay();
  const days=new Date(calY,calM+1,0).getDate();
  const map={}; S.history.forEach(h=>{ if(h.date.startsWith(`${calY}-${String(calM+1).padStart(2,'0')}`)) map[h.date]=h; });
  const fxm=fxDayMap();
  const gm=gfDayMap();
  let mTotal=0, winDays=0, loseDays=0;
  let html='';
  for(let i=0;i<first;i++) html+='<div class="cal-d mute"></div>';
  for(let d=1;d<=days;d++){
    const ds=`${calY}-${String(calM+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const h=map[ds];
    const hasFx=Object.prototype.hasOwnProperty.call(fxm, ds);
    const hasG=Object.prototype.hasOwnProperty.call(gm, ds);
    const total=(h?+h.totalPnl||0:0)+(hasFx?fxm[ds]:0)+(hasG?gm[ds]:0);
    const has=!!h||hasFx||hasG;
    if(has){ mTotal+=total; if(total>0) winDays++; else if(total<0) loseDays++; }
    let cls='cal-d';
    if(has){ cls+=' has '+(total>=0?'up':'down'); }
    if(calSel===ds) cls+=' sel';
    html+=`<div class="${cls}" onclick="WBAssetAct.selDay('${ds}')">${d}${has?`<div>${fmtP(total).replace('+','')}</div>`:''}</div>`;
  }
  byId('calBody').innerHTML=html;
  const msEl=byId('calMonthSum');
  if(msEl){
    const mCls=mTotal>0?'up':(mTotal<0?'down':'neu');
    msEl.innerHTML=`<div class="cal-month-main"><span class="cal-month-lab">本月收益</span><span class="cal-month-v ${mCls}">¥${fmtP(mTotal)}</span></div><div class="cal-month-days"><span class="up">盈利 ${winDays} 天</span><span class="cal-month-sep">·</span><span class="down">亏损 ${loseDays} 天</span></div>`;
  }
  if(calSel) showDay(calSel); else byId('calDetail').innerHTML='<div class="empty">点击有颜色的日期查看当日盈亏明细</div>';
}
function selDay(ds){ calSel=ds; renderCal(); }
function showDay(ds){
  byId('calDetailTitle').textContent=ds+' 盈亏明细';
  const el=byId('calDetail');
  let h=S.history.find(x=>x.date===ds);
  // 若是今天且无明细，用实时持仓日盈亏生成
  if((!h||!h.details||!h.details.length) && ds===today()){
    const details=S.positions.filter(p=>(+p.qty||0)>1e-10).map(p=>{
      const c=calcPos(p);
      return {name:p.name||p.symbol,type:p.type,dayPnl:c.dayPnlCNY,value:c.valueCNY,floating:c.floatingCNY,cumulative:c.cumulativeCNY};
    }).filter(d=>d.dayPnl!=null).sort((a,b)=>Math.abs(b.dayPnl)-Math.abs(a.dayPnl));
    const total=details.reduce((s,d)=>s+(d.dayPnl||0),0);
    h={date:ds,totalPnl:total,details,live:true};
  }
  const fxm=fxDayMap();
  if(Object.prototype.hasOwnProperty.call(fxm, ds)){
    const base=h?Object.assign({}, h, {details:[...(h.details||[])]}):{date:ds, totalPnl:0, details:[]};
    base.totalPnl=(+base.totalPnl||0)+fxm[ds];
    base.details.push({name:'外汇交易', type:'fx', dayPnl:fxm[ds]});
    h=base;
  }
  const gCloses=gfCloses().filter(c=>c&&c.date===ds&&c.pnlCNY!=null&&isFinite(+c.pnlCNY));
  if(gCloses.length){
    const base=h?Object.assign({}, h, {details:[...(h.details||[])]}):{date:ds, totalPnl:0, details:[]};
    gCloses.forEach(c=>{
      base.totalPnl=(+base.totalPnl||0)+(+c.pnlCNY);
      base.details.push({name:(c.contract||'合约')+' 平仓', type:'perp', dayPnl:+c.pnlCNY});
    });
    h=base;
  }
  if(!h){ el.innerHTML='<div class="empty">该日无记录</div>'; return; }
  let details=h.details||[];
  // 旧记录无明细：提示重新标记
  if(!details.length){
    el.innerHTML=`<div class="stat-b" style="margin-bottom:8px"><div class="l">当日合计</div><div class="v ${h.totalPnl>=0?'up':'down'}">${fmtP(h.totalPnl)}</div></div>
      <div class="empty">这条是旧记录，没有分持仓明细<br><span class="hint">之后每天会自动生成分持仓明细</span></div>`;
    return;
  }
  details=[...details].sort((a,b)=>Math.abs(b.dayPnl||0)-Math.abs(a.dayPnl||0));
  let html=`<div class="stat-b" style="margin-bottom:8px"><div class="l">当日合计 ${h.live?'(实时)':''}</div><div class="v ${h.totalPnl>=0?'up':'down'}">${fmtP(h.totalPnl)}</div></div>`;
  html+=details.map(d=>`<div class="item"><div class="item-top">
    <div><div class="item-name">${esc(d.name)}</div>
      ${d.type?`<div class="item-meta"><span class="badge ${d.type}">${typeLabel(d.type)||d.type}</span></div>`:''}
    </div>
    <div class="item-r">
      <div class="item-pnl ${(d.dayPnl||0)>=0?'up':'down'}">${fmtP(d.dayPnl)}</div>
      ${d.cumulative!=null?`<div class="item-meta">累计 ${fmtP(d.cumulative)}</div>`:''}
    </div>
  </div></div>`).join('');
  el.innerHTML=html;
}

function fillSelects(){
  const la=byId('ledAcc');
  if(la){ const v=la.value; la.innerHTML=S.accounts.filter(a=>!isInvestAcc(a)&&!isFxAcc(a)).map(a=>`<option value="${a.id}">${esc(a.name)}</option>`).join('')||'<option value="">请先添加账户</option>'; if(v) la.value=v; }
  const dp=byId('dcaPos');
  if(dp){ const v=dp.value; dp.innerHTML=S.positions.filter(p=>p.type==='fund').map(p=>`<option value="${p.id}">${esc(p.name)}</option>`).join('')||'<option value="">请先添加基金持仓</option>'; if(v) dp.value=v; }
}

// ===== CRUD =====
function syncAccForm(){
  const t=byId('accType').value;
  const inv=t==='invest', fx=t==='fx';
  const row=byId('accBalRow'); if(row) row.style.display=inv?'none':'';
  const lab=byId('accBalLab'); if(lab) lab.textContent=fx?'余额（美元）':'余额';
  const cur=byId('accCur');
  if(cur){ if(fx) cur.value='USD'; cur.disabled=!!fx; }
}
function openAccModal(){ byId('accId').value=''; byId('accTitle').textContent='添加账户';
  byId('accName').value=''; byId('accBal').value='0'; byId('accType').value='bank';
  const cur=byId('accCur'); if(cur) cur.value='CNY';
  syncAccForm(); openM('accModal'); }
function editAcc(id){ const a=S.accounts.find(x=>x.id===id); if(!a)return;
  byId('accId').value=id; byId('accTitle').textContent='编辑账户';
  byId('accName').value=a.name; byId('accType').value=isFxAcc(a)?'fx':(isInvestAcc(a)?'invest':(a.type||'other'));
  byId('accBal').value=isInvestAcc(a)?0:(a.balance??0);
  const cur=byId('accCur'); if(cur) cur.value=accCurrency(a);
  syncAccForm(); openM('accModal'); }
function saveAcc(){
  const id=byId('accId').value;
  const data={name:byId('accName').value.trim(),type:byId('accType').value,
    balance:roundMoney(+byId('accBal').value||0), currency:(byId('accCur')||{}).value||'CNY'};
  if(!data.name) return toast('请填名称');
  if(data.name==='投资账户') data.type='invest';
  if(data.type==='fx') data.currency='USD';
  let created=null;
  if(id){ const i=S.accounts.findIndex(a=>a.id===id); if(i>=0){ if(data.type==='fx'&&!S.accounts[i].fx) data.fx={bound:true,days:[],flows:[]}; if(data.type==='invest'){ delete data.balance; } S.accounts[i]={...S.accounts[i],...data}; } }
  else { if(data.type==='invest') data.balance=0; created={id:uid(),...data,createdAt:Date.now()}; if(created.type==='fx') created.fx={bound:true,days:[],flows:[]}; S.accounts.push(created); }
  save(); closeM('accModal'); renderAll(); toast('已保存');
  if(data.type==='fx') syncFx({manual:true});
}
function delAcc(id){ if(!confirm('删除账户？'))return; S.accounts=S.accounts.filter(a=>a.id!==id); save(); renderAll(); }

function xferAccounts(){ return (S.accounts||[]).filter(a=>!isFxAcc(a)); }
function accOptionLabel(a){
  return esc(a.name)+'（'+money(availOf(a), accCurrency(a))+'）';
}
function fillXferSelects(){
  const opts=xferAccounts().map(a=>`<option value="${a.id}">${accOptionLabel(a)}</option>`).join('')||'<option value="">请先添加账户</option>';
  const f=byId('xferFrom'), t=byId('xferTo');
  const fv=f?f.value:'', tv=t?t.value:'';
  if(f) f.innerHTML=opts;
  if(t) t.innerHTML=opts;
  if(f&&fv) f.value=fv;
  if(t&&tv) t.value=tv;
}
let xferInTouched=false;
function onXferAcc(){ xferInTouched=false; syncXferFx(); }
function syncXferFx(){
  const from=S.accounts.find(a=>a.id===(byId('xferFrom')||{}).value);
  const to=S.accounts.find(a=>a.id===(byId('xferTo')||{}).value);
  const row=byId('xferInRow'), hint=byId('xferHint'), lab=byId('xferAmtLab');
  const fc=from?accCurrency(from):'CNY', tc=to?accCurrency(to):'CNY';
  if(lab) lab.textContent='金额（'+fc+'）';
  const diff=!!(from&&to&&fc!==tc);
  if(row) row.style.display=diff?'':'none';
  const amt=+((byId('xferAmt')||{}).value);
  const inn=byId('xferIn');
  if(diff&&inn&&!xferInTouched) inn.value=amt>0?String(roundMoney(convertAmt(amt,fc,tc))):'';
  if(!hint) return;
  if(!from){ hint.textContent=''; return; }
  hint.textContent='可转 '+money(availOf(from),fc)+(diff?' · 币种不同，到账按当前汇率折算，可改到账金额':'');
}
function openTransfer(prefFrom){
  if(typeof prefFrom!=='string') prefFrom='';
  fillXferSelects();
  xferInTouched=false;
  const list=xferAccounts();
  const from=byId('xferFrom'), to=byId('xferTo');
  from.value=(prefFrom&&list.some(a=>a.id===prefFrom))?prefFrom:(list[0]?list[0].id:'');
  const other=list.find(a=>a.id!==from.value);
  to.value=other?other.id:(list[0]?list[0].id:'');
  byId('xferAmt').value='';
  const inn=byId('xferIn'); if(inn) inn.value='';
  byId('xferNote').value='';
  byId('xferDate').value=today();
  syncXferFx();
  openM('xferModal');
}
function transferCore(fromId,toId,amt,recv,date,note){
  const from=S.accounts.find(a=>a.id===fromId), to=S.accounts.find(a=>a.id===toId);
  if(!from||!to||fromId===toId||!(amt>0)) return null;
  if(isFxAcc(from)||isFxAcc(to)) return null;
  if(cents(availOf(from))<cents(amt)) return null;
  const fc=accCurrency(from), tc=accCurrency(to);
  const got=roundMoney(recv!=null?recv:(fc===tc?amt:convertAmt(amt,fc,tc)));
  if(!(got>0)) return null;
  applyBal(from,-amt); applyBal(to,got);
  S.transfers=S.transfers||[];
  const rec={id:uid(),fromId,toId,amount:roundMoney(amt),amountIn:got,fromCur:fc,toCur:tc,date:date||today(),note:note||'',ts:Date.now()};
  S.transfers.push(rec);
  return rec;
}
function saveTransfer(){
  const fromId=byId('xferFrom').value, toId=byId('xferTo').value;
  const amt=+byId('xferAmt').value;
  const date=byId('xferDate').value||today();
  const note=byId('xferNote').value.trim();
  if(!fromId||!toId) return toast('请先添加账户');
  if(fromId===toId) return toast('转出和转入不能是同一个账户');
  if(!(amt>0)) return toast('请填金额');
  const from=S.accounts.find(a=>a.id===fromId), to=S.accounts.find(a=>a.id===toId);
  if(!from||!to) return toast('账户不存在');
  const fc=accCurrency(from), tc=accCurrency(to);
  let recv=amt;
  if(fc!==tc){
    const raw=(byId('xferIn')||{}).value;
    recv=(raw===''||raw==null)?convertAmt(amt,fc,tc):+raw;
    if(!(recv>0)) return toast('请填到账金额');
  }
  if(cents(availOf(from))<cents(amt)) return toast('转出账户余额不足');
  const xfer=transferCore(fromId,toId,amt,recv,date,note);
  if(!xfer) return toast('转账失败');
  save(); closeM('xferModal'); renderAll();
  const balLine=balToastText(assetTrail()['xfer:'+xfer.id]);
  toast(balLine?('已转账\n'+balLine):'已转账');
}
function xferLine(t){
  if(t.fromId&&t.toId){
    const from=S.accounts.find(a=>a.id===t.fromId), to=S.accounts.find(a=>a.id===t.toId);
    const fc=t.fromCur||'CNY', tc=t.toCur||fc;
    let amt=money(t.amount, fc);
    if(fc!==tc) amt+=' → '+money(t.amountIn!=null?t.amountIn:t.amount, tc);
    return esc(from?from.name:'已删除账户')+' → '+esc(to?to.name:'已删除账户')+' '+amt;
  }
  const other=S.accounts.find(a=>a.id===t.otherId);
  return (t.dir==='in'?'转入':'转出')+' '+money(t.amount,'CNY')+' · '+(t.dir==='in'?'从 ':'到 ')+esc(other?other.name:'已删除账户');
}
function renderXferList(){
  const xl=byId('xferList'); if(!xl) return;
  const list=(S.transfers||[]).filter(t=>t&&((t.fromId&&t.toId)||(t.dir&&t.otherId))).slice()
    .sort((a,b)=>String(b.date).localeCompare(String(a.date))||(b.ts||0)-(a.ts||0)).slice(0,50);
  if(!list.length){ xl.innerHTML='<div class="empty">暂无划转记录</div>'; return; }
  xl.innerHTML=list.map(t=>`<div class="item"><div class="item-top"><div><div class="item-name">${xferLine(t)}</div>
      <div class="item-meta">${esc(t.date||'')}${t.note?' · '+esc(t.note):''}</div></div></div>
      <div class="btn-row"><button class="btn-sm dan" onclick="WBAssetAct.delTransfer('${t.id}')">删除</button></div></div>`).join('');
}
function delTransfer(id){
  const t=(S.transfers||[]).find(x=>x.id===id); if(!t) return;
  if(!confirm('删除这条划转记录？余额会按原路冲回。')) return;
  if(t.fromId&&t.toId){
    const from=S.accounts.find(a=>a.id===t.fromId), to=S.accounts.find(a=>a.id===t.toId);
    if(!from||!to){ S.transfers=S.transfers.filter(x=>x.id!==id); save(); renderAll(); toast('已删除（相关账户已不存在，未做冲正）'); return; }
    const backIn=t.amountIn!=null?+t.amountIn:+t.amount||0;
    if(cents(availOf(to))<cents(backIn)) return toast('转入账户余额不足，无法冲回');
    applyBal(from, +t.amount||0);
    applyBal(to, -backIn);
  }else if(t.dir&&t.otherId){
    const other=S.accounts.find(a=>a.id===t.otherId);
    if(!other){ S.transfers=S.transfers.filter(x=>x.id!==id); save(); renderAll(); toast('已删除（相关账户已不存在，未做冲正）'); return; }
    const amt=+t.amount||0;
    if(t.dir==='in'){ applyBal(other, amt); }
    else{
      if(cents(availOf(other))<cents(amt)) return toast('对方账户余额不足，无法冲回');
      applyBal(other, -amt);
    }
  }else{ S.transfers=S.transfers.filter(x=>x.id!==id); save(); renderAll(); return; }
  S.transfers=S.transfers.filter(x=>x.id!==id);
  save(); renderAll(); toast('已删除并冲回');
}

/** 基金 15:00 选择（弹窗里的状态）：新建持仓 / 新增交易时是否 15:00 后提交 */
let posCutoff=false, tradeCutoff=false;
function cutoffHint(date,afterCutoff){
  const eff=effDateOf({date,afterCutoff},'fund'), cf=confirmDateOf({date,afterCutoff},'fund');
  return '按 '+eff+'（'+weekdayStr(eff)+'）净值成交，'+cf+' 确认并开始算盈亏';
}
function setCutoff(which,v){ if(which==='pos') posCutoff=v; else tradeCutoff=v; syncCutoffUI(); }
/** 两个弹窗的 15:00 选择行：只有基金才显示；新建持仓编辑时不显示（底仓日期不动） */
function syncCutoffUI(){
  const pr=byId('pCutoffRow');
  if(pr){
    const show=byId('pType').value==='fund' && !byId('posId').value;
    pr.style.display=show?'':'none';
    byId('pCutoffBefore').className='btn-sm'+(posCutoff?'':' pri');
    byId('pCutoffAfter').className='btn-sm'+(posCutoff?' pri':'');
    byId('pCutoffHint').textContent=cutoffHint(today(),posCutoff);
  }
  const tr=byId('tCutoffRow');
  if(tr){
    const p=S.positions.find(x=>x.id===byId('tPos').value);
    const show=p&&p.type==='fund';
    tr.style.display=show?'':'none';
    byId('tCutoffBefore').className='btn-sm'+(tradeCutoff?'':' pri');
    byId('tCutoffAfter').className='btn-sm'+(tradeCutoff?' pri':'');
    const d=byId('tDate').value||today();
    byId('tCutoffHint').textContent=cutoffHint(d,tradeCutoff);
  }
}
/** 改交易日期时重定 15:00 前后：今天按当前时间，过去的日期默认 15:00 前 */
function onTradeDateChange(){ const d=byId('tDate').value||today(); tradeCutoff=d===today()?isAfterCutoffNow():false; syncCutoffUI(); }

function ensureCurOption(cur){
  const sel=byId('pCur'); if(!sel) return;
  const v=cur||'CNY';
  if(![...sel.options].some(o=>o.value===v)){
    const opt=document.createElement('option'); opt.value=v; opt.textContent=v; sel.appendChild(opt);
  }
  sel.value=v;
}
function fillPosAcc(selId, lock){
  const row=byId('pAccRow'), sel=byId('pAcc');
  if(!row||!sel) return;
  const accs=investAccounts();
  if(!accs.length){ row.style.display='none'; sel.innerHTML=''; return; }
  row.style.display='';
  sel.innerHTML=accs.map(a=>`<option value="${a.id}">${esc(a.name)}</option>`).join('');
  const prim=primaryInvestAcc()||accs[0];
  sel.value=(selId&&accs.some(a=>a.id===selId))?selId:prim.id;
  sel.disabled=!!lock;
}
function openPosModal(){ byId('posId').value=''; byId('posTitle').textContent='添加持仓';
  ['pName','pSymbol','pQty','pCost','pPrice','pFee','pPlat'].forEach(id=>byId(id).value='');
  byId('pType').value='stock'; ensureCurOption('CNY'); byId('pReal').value='0';
  posCutoff=isAfterCutoffNow();
  ['pQty','pCost','pFee'].forEach(i=>{ const e=byId(i); e.disabled=false; e.title=''; });
  resetDetect(); fillPosAcc('', false); openM('posModal'); syncCutoffUI(); }
function editPos(id){ const p=S.positions.find(x=>x.id===id); if(!p)return;
  byId('posId').value=id; byId('posTitle').textContent='编辑持仓';
  byId('pName').value=p.name||''; byId('pType').value=p.type||'stock';
  byId('pSymbol').value=p.symbol||''; byId('pQty').value=p.qty??'';
  byId('pCost').value=p.cost??''; byId('pPrice').value=p.price??'';
  byId('pPlat').value=p.platform||'';
  byId('pReal').value=p.realizedPnl||0;
  const cur=p.currency||currencyForCode(p.symbol,p.type)||'CNY';
  ensureCurOption(cur);
  resetDetect();
  detManual=true; nameAuto=false; curManual=!!p.currencyLock; posOrigSymbol=p.symbol||''; currentDet=null;
  paintChip({type:p.type||'stock',currency:cur,name:p.name,confidence:'saved'});
  ensureTrades(p); const lock=p.trades.length>1;
  byId('pFee').value=(p.trades[0]&&p.trades[0].fee)||'';
  ['pQty','pCost','pFee'].forEach(i=>{ const e=byId(i); e.disabled=lock; e.title=lock?'已有加仓/减仓记录，请在交易记录里修改':''; });
  fillPosAcc(p.accId||'', lock); openM('posModal'); syncCutoffUI(); }
let posSaving=false;
async function savePos(){
  if(posSaving) return;
  posSaving=true;
  try{
  const id=byId('posId').value;
  const typed=byId('pSymbol').value.trim();
  if(!detManual && typed && (!id || typed!==posOrigSymbol) && !currentDet){
    try{ const d=await confirmAsset(typed); if(d && !detManual) applyDetect(d); }catch(e){}
  }
  let type=byId('pType').value||'other';
  let symbol=typed;
  let currency=byId('pCur').value||'';
  if(!detManual && currentDet && currentDet.symbol && (!id || typed!==posOrigSymbol)){
    symbol=currentDet.symbol;
    if(currentDet.type) type=currentDet.type;
    if(!curManual && currentDet.currency) currency=currentDet.currency;
  }
  if(!currency) currency=currencyForCode(symbol,type)||'CNY';
  const data={
    name:byId('pName').value.trim(), type, symbol,
    symbolNorm:normSym(symbol,type),
    qty:+byId('pQty').value, cost:+byId('pCost').value,
    price:byId('pPrice').value?+byId('pPrice').value:null,
    currency, currencyLock:!!curManual, platform:byId('pPlat').value.trim(),
    realizedPnl:+byId('pReal').value||0
  };
  const fee=+byId('pFee').value||0;
  const accSel=byId('pAcc'), accRow=byId('pAccRow');
  if(accSel&&accRow&&accRow.style.display!=='none'&&accSel.value) data.accId=accSel.value;
  if(!data.name||!data.symbol) return toast('请填名称和代码');
  if(id){ const i=S.positions.findIndex(p=>p.id===id); if(i>=0){
      const o=S.positions[i]; ensureTrades(o);
      const multi=o.trades.length>1;
      const sellReal=o.trades.filter(t=>t.side==='sell').reduce((s,t)=>s+(+t.pnl||0),0);
      if(multi){ delete data.qty; delete data.cost; delete data.accId; }
      else {
        reverseTradeCash(o, o.trades[0]);
        o.trades[0].qty=data.qty; o.trades[0].price=data.cost; o.trades[0].fee=fee;
        if(data.accId) o.accId=data.accId;
        settleTradeCash({...o,...data}, o.trades[0]);
      }
      o.realizedBase=data.realizedPnl-sellReal;
      S.positions[i]={...o,...data}; recalcPos(S.positions[i]);
    } }
  else {
    const np={id:uid(),...data,createdAt:Date.now()};
    if(!np.accId&&primaryInvestAcc()) np.accId=primaryInvestAcc().id;
    // 底仓日期用今天，避免「今日盈亏」误用昨收
    np._tradeDate=today();
    ensureTrades(np);
    np.trades[0].date=today(); np.trades[0].fee=fee;
    if(np.type==='fund') np.trades[0].afterCutoff=posCutoff;
    settleTradeCash(np, np.trades[0]);
    S.positions.push(np);
  }
  save(); closeM('posModal'); renderAll(); toast('已保存 · '+data.symbolNorm+' · '+typeLabel(data.type)+' '+data.currency);
  } finally { posSaving=false; }
}
const SIDE_N={base:'底仓',buy:'加仓',sell:'减仓'};
function tradeHist(p){
  const tr=p.trades||[]; if(!tr.length) return '';
  const rows=tr.map(t=>{
    const eff=p.type==='fund'?effDateOf(t,'fund'):'';
    const pend=p.type==='fund'&&confirmDateOf(t,'fund')>today();
    return `<div class="item-meta" style="display:flex;justify-content:space-between;gap:6px;padding:4px 0;border-top:0.5px solid var(--sep,rgba(128,128,128,.2))">
      <span>${esc(t.date||'')} <span class="badge ${t.side==='sell'?'other':'stock'}">${SIDE_N[t.side]||t.side}</span> ${fmt(t.qty,4)} @ ${fmt(t.price,4)}${+t.fee?` · 费 ${fmt(t.fee)}`:''}${t.side==='sell'&&t.pnl!=null?` · <span class="item-pnl ${t.pnl>=0?'up':'down'}">实现 ${fmtP(t.pnl)}</span>`:''}${t.note?` · ${esc(t.note)}`:''}${eff&&eff!==t.date?` · 按 ${eff} 净值`:''}${pend?` · <span style="color:var(--warning)">待确认</span>`:''}</span>
      ${t.side!=='base'?`<button class="btn-sm dan" style="padding:2px 8px" onclick="WBAssetAct.delTrade('${p.id}','${t.id}')">删</button>`:''}
    </div>`;}).join('');
  return `<details class="trade-hist" style="margin-top:6px"><summary class="item-meta" style="cursor:pointer">交易记录（${tr.length} 笔）· 持仓 ${fmt(p.qty,4)} · 均价 ${fmt(p.cost,4)} · 总成本 ${fmt((+p.qty||0)*(+p.cost||0))}</summary>${rows}</details>`;
}
function openTrade(id,side){ const p=S.positions.find(x=>x.id===id); if(!p)return; ensureTrades(p);
  const clear=side==='clear'; if(clear) side='sell';
  byId('tPos').value=id; byId('tSide').value=side;
  byId('tTitle').textContent=(clear?'清仓 · ':side==='sell'?'减仓 · ':'加仓 · ')+p.name;
  byId('tPriceLab').textContent=side==='sell'?'卖出价':'买入价';
  byId('tNow').textContent=`当前持仓 ${fmt(p.qty,4)} · 均价 ${fmt(p.cost,4)} ${p.currency||''}`;
  byId('tDate').value=today(); byId('tFee').value=''; byId('tNote').value=clear?'清仓':'';
  byId('tQty').value=clear?(p.qty??''):'';
  tradeCutoff=isAfterCutoffNow();
  byId('tPrice').value=p.price??p.cost??''; tradePreview(); openM('tradeModal'); syncCutoffUI(); }
function tradeDraft(){ const p=S.positions.find(x=>x.id===byId('tPos').value); if(!p) return null;
  const side=byId('tSide').value, qty=+byId('tQty').value, price=+byId('tPrice').value, fee=+byId('tFee').value||0;
  return {p,t:{id:uid(),side,date:byId('tDate').value||today(),afterCutoff:p.type==='fund'?tradeCutoff:false,qty,price,fee,note:byId('tNote').value.trim(),ts:Date.now()}}; }
function tradePreview(){ const d=tradeDraft(), el=byId('tPrev'); if(!d||!(d.t.qty>0)||!(d.t.price>0)){ el.textContent=''; return; }
  const c=JSON.parse(JSON.stringify(d.p)); c.trades.push(d.t); recalcPos(c);
  el.textContent=d.t.side==='sell'
    ? `卖出后：剩 ${fmt(c.qty,4)} · 均价 ${fmt(c.cost,4)} · 本笔实现 ${fmtP(c.trades.find(x=>x.id===d.t.id).pnl)}`
    : `加仓后：共 ${fmt(c.qty,4)} · 均价 ${fmt(c.cost,4)}`;
}
function saveTrade(){ const d=tradeDraft(); if(!d) return; const {p,t}=d;
  if(!(t.qty>0)||!(t.price>0)) return toast('请填数量和价格');
  if(t.side==='sell'&&t.qty>(+p.qty||0)+1e-9) return toast('减仓数量不能超过当前持仓 '+fmt(p.qty,4));
  p.trades.push(t); recalcPos(p); settleTradeCash(p, t);
  save(); closeM('tradeModal'); renderAll();
  const note=balToastText(assetTrail()['tr:'+p.id+':'+t.id]);
  toast((t.side==='sell'?((+p.qty||0)<=1e-10?'已清仓':'已减仓'):'已加仓 · 均价 '+fmt(p.cost,4))+(note?'\n'+note:'')); }
function delTrade(pid,tid){ const p=S.positions.find(x=>x.id===pid); if(!p||!confirm('删除这笔记录？'))return;
  const t=p.trades.find(x=>x.id===tid); if(t&&t.side!=='base') reverseTradeCash(p,t);
  p.trades=p.trades.filter(x=>x.id!==tid||x.side==='base'); recalcPos(p); save(); renderAll(); }
function delPos(id){ if(!confirm('删除持仓？'))return;
  const p=S.positions.find(x=>x.id===id);
  if(p){ ensureTrades(p); (p.trades||[]).forEach(t=>reverseTradeCash(p,t)); }
  S.positions=S.positions.filter(x=>x.id!==id); save(); renderAll(); }
function openPrice(id){ const p=S.positions.find(x=>x.id===id); if(!p)return;
  byId('prId').value=id; byId('prLab').textContent=p.name+' 价格'; byId('prVal').value=p.price??''; openM('priceModal'); }
function savePrice(){ const p=S.positions.find(x=>x.id===byId('prId').value); if(!p)return;
  p.price=+byId('prVal').value; p.priceError=null; p.lastPriceUpdate=Date.now();
  save(); closeM('priceModal'); renderAll(); toast('价格已更新'); }

function openDcaModal(){ fillSelects(); byId('dcaAmt').value=''; byId('dcaNext').value=today(); openM('dcaModal'); }
function saveDca(){
  const posId=byId('dcaPos').value;
  if(!posId) return toast('请先添加基金持仓');
  S.dca.push({id:uid(),posId,amount:+byId('dcaAmt').value,cycle:byId('dcaCycle').value,
    nextDate:byId('dcaNext').value});
  save(); closeM('dcaModal'); renderAll(); toast('定投计划已保存');
}
function delDca(id){ S.dca=S.dca.filter(d=>d.id!==id); save(); renderAll(); }
function runDca(id){
  const d=S.dca.find(x=>x.id===id); if(!d)return;
  const pos=S.positions.find(p=>p.id===d.posId); if(!pos) return toast('持仓不存在');
  const price=+pos.price||+pos.cost||1;
  const addQty=d.amount/price;
  ensureTrades(pos);
  const trade={id:uid(),side:'buy',date:today(),afterCutoff:isAfterCutoffNow(),qty:addQty,price:price,fee:0,note:'定投',ts:Date.now()};
  pos.trades.push(trade);
  recalcPos(pos); settleTradeCash(pos, trade);
  // 推进下次日期
  const n=new Date((d.nextDate||today())+'T12:00:00');
  if(d.cycle==='daily') n.setDate(n.getDate()+1);
  else if(d.cycle==='weekly') n.setDate(n.getDate()+7);
  else if(d.cycle==='biweekly') n.setDate(n.getDate()+14);
  else n.setMonth(n.getMonth()+1);
  d.nextDate=n.getFullYear()+'-'+String(n.getMonth()+1).padStart(2,'0')+'-'+String(n.getDate()).padStart(2,'0');
  save(); renderAll();
  toast(`定投成功：+${fmt(addQty,4)} 份`);
}

function openDebtModal(){ byId('debtId').value=''; byId('dName').value=''; byId('dAmt').value='';
  byId('dDue').value=''; byId('dMin').value=''; byId('dNote').value='';
  byId('dType').value='credit'; openM('debtModal'); }
function editDebt(id){ const d=S.debts.find(x=>x.id===id); if(!d)return;
  byId('debtId').value=id; byId('dName').value=d.name;
  byId('dType').value=d.type; byId('dAmt').value=d.amount;
  byId('dDue').value=d.dueDate||''; byId('dMin').value=d.minPay||'';
  byId('dNote').value=d.note||''; openM('debtModal'); }
function saveDebt(){
  const id=byId('debtId').value;
  const data={name:byId('dName').value.trim(),type:byId('dType').value,
    amount:+byId('dAmt').value,dueDate:byId('dDue').value,
    minPay:byId('dMin').value?+byId('dMin').value:null,note:byId('dNote').value.trim()};
  if(!data.name) return toast('请填名称');
  if(id){ const i=S.debts.findIndex(d=>d.id===id); if(i>=0) S.debts[i]={...S.debts[i],...data}; }
  else S.debts.push({id:uid(),...data});
  save(); closeM('debtModal'); renderAll(); toast('已保存');
}
function delDebt(id){ if(!confirm('删除？'))return; S.debts=S.debts.filter(d=>d.id!==id); save(); renderAll(); }

function saveLedger(e){
  e.preventDefault();
  const type=byId('ledType').value;
  const amount=+byId('ledAmt').value;
  const accId=byId('ledAcc').value;
  const note=byId('ledNote').value.trim();
  const date=byId('ledDate').value||today();
  if(!accId) return toast('请先添加账户');
  const acc=S.accounts.find(a=>a.id===accId);
  if(acc && !isInvestAcc(acc) && !isFxAcc(acc)){
    if(type==='expense') acc.balance=(+acc.balance||0)-amount;
    else if(type==='income') acc.balance=(+acc.balance||0)+amount;
  }
  const id=uid();
  S.ledger.unshift({id,type,amount,accId,note,date,createdAt:Date.now()});
  save(); renderAll();
  byId('ledAmt').value=''; byId('ledNote').value='';
  const balLine=balToastText(assetTrail()['led:'+id]);
  toast(balLine?('已记账\n'+balLine):'已记账');
}

function exportAll(){
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([JSON.stringify(S,null,2)],{type:'application/json'}));
  a.download=`全能资产管家_${today()}.json`; a.click(); toast('已导出');
}
function importAll(ev){
  const f=ev.target.files[0]; if(!f)return;
  const r=new FileReader();
  r.onload=()=>{ try{ const d=importLegacy(JSON.parse(r.result)); if(!d){ toast('无法识别这个文件'); return; } S=d; normalizeInPlace(); save(); renderAll(); toast('导入成功'); }catch(e){ toast('解析失败'); } };
  r.readAsText(f); ev.target.value='';
}
function clearAll(){ if(!confirm('确定清空全部数据？'))return;
  const rates=S.rates; S=emptyData(); S.rates=rates; save('edit',{allowEmpty:true}); renderAll(); toast('已清空'); }

function setQuickAcc(id){ S.quickAccId=id||''; save(); }
function renderQuick(){
  const sel=byId('qaAcc'); if(!sel) return;
  const accs=S.accounts.filter(a=>!isInvestAcc(a)&&!isFxAcc(a));
  const cur=(Quick.pickAccount(S,'')||{}).id||'';
  sel.innerHTML=accs.map(a=>`<option value="${a.id}" ${a.id===cur?'selected':''}>${esc(a.name)}</option>`).join('')||'<option value="">请先添加账户</option>';
}
const MAIN_TABS=['home','invest','ledger','mile','calendar','mine'];
const MINE_SUBS=['accounts','debt','record','settings'];
let mineSub='accounts';
let investSub='hold';
let curTab='home';
function setInvestSub(name){
  investSub=name==='perp'?'perp':'hold';
  const hold=byId('investHold');
  const perp=byId('investPerp');
  if(hold) hold.style.display=investSub==='hold'?'block':'none';
  if(perp) perp.style.display=investSub==='perp'?'block':'none';
  qsa('#investTabs .subtab').forEach(t=>t.classList.toggle('on', t.dataset.inv===investSub));
  if(investSub==='perp'){ renderGateFunding(); gfPollQuotes(); gfStartPoll(); }
}
function fabAction(){
  const t=(rootEl&&rootEl.querySelector('#tabs .tab.active'))?.dataset.t;
  if(t==='mine'){
    if(mineSub==='accounts') return openAccModal();
    if(mineSub==='debt') return openDebtModal();
    if(mineSub==='record'){ const a=byId('ledAmt'); if(a) a.focus(); return; }
    return switchTab('record');
  }
  if(t==='invest' && investSub==='perp') return gfOpenLeg();
  openPosModal();
}

function switchTab(name){
  if(MINE_SUBS.indexOf(name)>=0){ mineSub=name; name='mine'; }
  if(MAIN_TABS.indexOf(name)<0) name='home';
  curTab=name;
  qsa('#tabs .tab').forEach(t=>t.classList.toggle('active',t.dataset.t===name));
  MAIN_TABS.forEach(n=>{ const el=byId('p-'+n); if(el) el.style.display=n===name?'block':'none'; });
  MINE_SUBS.forEach(n=>{ const el=byId('p-'+n); if(el) el.style.display=(name==='mine'&&n===mineSub)?'block':'none'; });
  qsa('#mineTabs .subtab').forEach(t=>t.classList.toggle('on',t.dataset.sub===mineSub));
  const titles={home:'今日',invest:'投资',ledger:'账本',mile:'历程',calendar:'日历',mine:'我的'};
  const tt=byId('topTitle'); if(tt) tt.textContent=titles[name]||'今日';
  if(name==='calendar') renderCal();
  if(name==='mine'&&mineSub==='record'){ fillSelects(); const ld=byId('ledDate'); if(ld) ld.value=ld.value||today(); }
  if(name==='home'){ const sc=byId('monthScroll'); if(sc) sc.scrollLeft=sc.scrollWidth; }
}

/* ===== 工作台模块接口 ===== */
function hasAnyData(d){
  if(!d||typeof d!=='object') return false;
  return ['accounts','ledger','positions','debts','history','transfers','dca'].some(function(k){ return Array.isArray(d[k])&&d[k].length; })
    || (Array.isArray(d.gateFunding)&&d.gateFunding.some(function(x){ return x&&(x.kind==='leg'||x.kind==='close'||x.kind==='fee'); }));
}
function summary(data){
  if(!hasAnyData(data)) return {total:null,todayPnl:null,currency:'CNY'};
  var prevS=S, prevRoot=rootEl;
  try{
    S=normalizeData(data);
    (S.positions||[]).forEach(function(p){
      ensureTrades(p);
      if(!p.currencyLock){ var c=currencyForCode(p.symbol,p.type); if(c) p.currency=c; }
    });
    var totals=assetTotals();
    var inv=totals.inv;
    var fxT=fxTodayCNY(), gT=gfTodayCNY();
    var dayAdd=(fxT||0)+(gT||0);
    var todayPnl=inv.day!=null?(inv.day+dayAdd):((fxT!=null||gT!=null)?dayAdd:null);
    var approx=false;
    (S.positions||[]).forEach(function(p){
      if((+p.qty||0)<=1e-10) return;
      if(p.price==null||isNaN(p.price)) approx=true;
      else if(p.quoteDate && p.quoteDate!==sessionDateOf(p)) approx=true;
      if(p.currency && p.currency!=='CNY' && !(S.rates&&S.rates.updatedAt)) approx=true;
    });
    (S.accounts||[]).forEach(function(a){
      if(isInvestAcc(a)) return;
      if(a.currency && a.currency!=='CNY' && !(S.rates&&S.rates.updatedAt)) approx=true;
    });
    var out={total:roundMoney(totals.assets),todayPnl:todayPnl==null?null:roundMoney(todayPnl),currency:'CNY'};
    if(approx||todayPnl==null) out.approx=true;
    return out;
  }finally{ S=prevS; rootEl=prevRoot; }
}
var TEMPLATE = "<div class=\"a-top\">\n  <nav class=\"tabs\" id=\"tabs\">\n    <button type=\"button\" class=\"tab active\" data-t=\"home\"><span>今日</span></button>\n    <button type=\"button\" class=\"tab\" data-t=\"invest\"><span>投资</span></button>\n    <button type=\"button\" class=\"tab\" data-t=\"ledger\"><span>账本</span></button>\n    <button type=\"button\" class=\"tab\" data-t=\"mile\"><span>历程</span></button>\n    <button type=\"button\" class=\"tab\" data-t=\"calendar\"><span>日历</span></button>\n    <button type=\"button\" class=\"tab\" data-t=\"mine\"><span>我的</span></button>\n  </nav>\n  <button type=\"button\" class=\"head-btn\" id=\"btnRef\" onclick=\"WBAssetAct.refreshQuotes()\"><span>刷新</span></button>\n</div>\n<div class=\"container\">\n  <div id=\"p-home\">\n    <div class=\"home-grid\">\n    <div class=\"hero\">\n      <div class=\"sum-l\">净资产（资产 − 待还）</div>\n      <div class=\"sum-v\" id=\"netWorth\">加载中</div>\n      <div class=\"hero-pillrow\"><span id=\"todayPnl\">加载中</span><span class=\"hero-pill-lab\">今日收益</span><span class=\"hero-pill-lab\">累计</span><span id=\"investPnl\">加载中</span></div>\n      <div class=\"hero-grid\">\n        <div><div class=\"sum-l\">总资产</div><div class=\"sum-v sm\" id=\"totalAssets\">加载中</div></div>\n        <div><div class=\"sum-l\">待还债务</div><div class=\"sum-v sm\" id=\"totalDebt\">加载中</div></div>\n      </div>\n      <div id=\"heroMix\"></div>\n    </div>\n    <div class=\"card\" id=\"goalCard\">\n      <div class=\"card-t\"><span>收益目标</span><span class=\"sub\" id=\"goalTier\">9 档里程碑</span></div>\n      <div class=\"goal-top\">\n        <div id=\"goalRing\"></div>\n        <div class=\"goal-sub\" id=\"goalSub\">累计收益相对目标的进度</div>\n      </div>\n      <div class=\"goal-amt\" id=\"goalAmt\">加载中</div>\n      <div class=\"ms\" id=\"goalMs\"></div>\n      <div class=\"goal-set\">\n        <button type=\"button\" class=\"pill\" id=\"goalAuto\" onclick=\"WBAssetAct.setGoalAuto()\">自动</button>\n        <input class=\"form-c\" id=\"goalInput\" inputmode=\"decimal\" placeholder=\"自定义目标\">\n        <button type=\"button\" class=\"btn-sm\" onclick=\"WBAssetAct.setGoalCustom()\">设定</button>\n      </div>\n    </div>\n    <section class=\"panel\" aria-label=\"今天\">\n      <div class=\"grp\">\n        <div class=\"grp-lab\"><span>今日盈亏贡献</span></div>\n        <div id=\"dayContrib\"></div>\n      </div>\n      <div class=\"grp\">\n        <div class=\"grp-lab\"><span>本周小结</span><span class=\"sub\" id=\"weekRange\"></span></div>\n        <div class=\"week\" id=\"weekBox\"></div>\n      </div>\n    </section>\n    <section class=\"panel\" id=\"monthAssetCard\" aria-label=\"本月\">\n      <div class=\"grp\">\n        <div class=\"grp-lab\"><span>本月收支</span></div>\n        <div id=\"monthStats\"></div>\n      </div>\n      <div class=\"grp\">\n        <div class=\"grp-lab\"><span>月末资产</span><span class=\"sub\" id=\"monthAssetSub\">总资产</span></div>\n        <div class=\"mscroll\" id=\"monthScroll\"></div>\n      </div>\n    </section>\n    <section class=\"panel span2\" aria-label=\"资产结构\">\n      <div class=\"grp\">\n        <div class=\"grp-lab\"><span>资产结构</span></div>\n        <div id=\"homeStats\"></div>\n      </div>\n    </section>\n    <div class=\"home-foot\">\n      <div class=\"last-u\" id=\"lastU\">尚未刷新</div>\n      <div class=\"last-u\" id=\"rateU\"></div>\n      <div class=\"last-u\" id=\"autoU\"></div>\n    </div>\n    </div>\n  </div>\n\n  <div id=\"p-mile\" style=\"display:none\">\n    <div class=\"card span2\" id=\"mileCard\">\n      <div class=\"card-t\"><span>历程</span></div>\n      <div id=\"mileTop\"></div>\n      <div id=\"mileBox\"></div>\n      <div class=\"hint\" id=\"mileFoot\" style=\"margin-top:8px\"></div>\n    </div>\n  </div>\n\n  <div id=\"p-invest\" style=\"display:none\">\n    <div class=\"card\" id=\"cumPnlCard\">\n      <div class=\"card-t\"><span>累计盈亏</span></div>\n      <div id=\"cumPnlBox\"></div>\n    </div>\n    <div class=\"subtabs\" id=\"investTabs\">\n      <button type=\"button\" class=\"subtab on\" data-inv=\"hold\" onclick=\"WBAssetAct.setInvestSub('hold')\">持仓</button>\n      <button type=\"button\" class=\"subtab\" data-inv=\"perp\" onclick=\"WBAssetAct.setInvestSub('perp')\">合约</button>\n    </div>\n    <div id=\"investHold\">\n    <div class=\"card\" id=\"investCashCard\">\n      <div class=\"card-t\"><span>投资账户</span><span><button class=\"btn-sm warn\" onclick=\"WBAssetAct.openTransfer()\">互转</button></span></div>\n      <div id=\"investCashBox\"></div>\n    </div>\n    <div class=\"card\" id=\"allocCard\">\n      <div class=\"card-t\"><span>资产配置</span><span class=\"sub\">持仓 + 闲钱</span></div>\n      <div class=\"alloc-bar\" id=\"allocBar\"></div>\n      <div id=\"allocRows\"></div>\n    </div>\n    <div class=\"toolbar\">\n      <input type=\"search\" id=\"posQ\" placeholder=\"搜索名称或代码\" oninput=\"WBAssetAct.renderInvest()\">\n      <select id=\"posType\" onchange=\"WBAssetAct.renderInvest()\">\n        <option value=\"\">全部</option>\n        <option value=\"stock\">股票</option>\n        <option value=\"fund\">基金</option>\n        <option value=\"crypto\">虚拟货币</option>\n        <option value=\"other\">其他</option>\n      </select>\n    </div>\n    <div class=\"card\">\n      <div class=\"card-t\"><span>持仓 <span id=\"posCnt\" class=\"sub\"></span></span></div>\n      <div class=\"btn-row\" style=\"margin-top:0\">\n        <button class=\"btn-sm pri\" onclick=\"WBAssetAct.openPosModal()\">＋ 持仓</button>\n        <button class=\"btn-sm warn\" onclick=\"WBAssetAct.openDcaModal()\">定投</button>\n        <button class=\"btn-sm\" onclick=\"WBAssetAct.openTransfer()\">互转</button>\n      </div>\n      <div class=\"subtabs\" id=\"posViewTabs\"></div>\n      <div id=\"posList\"></div>\n    </div>\n    <div class=\"card\">\n      <div class=\"card-t\"><span>历史持仓 · 按收益 <span id=\"histCnt\" class=\"sub\"></span></span></div>\n      <div id=\"histList\"></div>\n    </div>\n    <div class=\"card\">\n      <div class=\"card-t\">定投计划</div>\n      <div id=\"dcaList\"></div>\n    </div>\n    </div>\n    <div id=\"investPerp\" style=\"display:none\">\n      <div class=\"card\" id=\"perpCard\">\n        <div class=\"card-t\"><span>合约交易</span>\n          <span>\n            <button type=\"button\" class=\"btn-sm pri\" onclick=\"WBAssetAct.gfOpenLeg()\">记开仓</button>\n            <button type=\"button\" class=\"btn-sm\" id=\"gfRefreshBtn\" onclick=\"WBAssetAct.gfRefresh()\">同步资金费</button>\n          </span>\n        </div>\n        <div id=\"gateBody\"></div>\n      </div>\n    </div>\n  </div>\n\n  <div id=\"p-ledger\" style=\"display:none\">\n    <div class=\"pills\" id=\"bookPills\">\n      <button type=\"button\" class=\"pill on\" data-f=\"all\" onclick=\"WBAssetAct.setBookFilter('all')\">全部</button>\n      <button type=\"button\" class=\"pill\" data-f=\"buy\" onclick=\"WBAssetAct.setBookFilter('buy')\">买入</button>\n      <button type=\"button\" class=\"pill\" data-f=\"sell\" onclick=\"WBAssetAct.setBookFilter('sell')\">卖出</button>\n      <button type=\"button\" class=\"pill\" data-f=\"dca\" onclick=\"WBAssetAct.setBookFilter('dca')\">定投</button>\n      <button type=\"button\" class=\"pill\" data-f=\"close\" onclick=\"WBAssetAct.setBookFilter('close')\">收盘</button>\n      <button type=\"button\" class=\"pill\" data-f=\"fx\" onclick=\"WBAssetAct.setBookFilter('fx')\">外汇</button>\n      <button type=\"button\" class=\"pill\" data-f=\"perp\" onclick=\"WBAssetAct.setBookFilter('perp')\">合约</button>\n      <button type=\"button\" class=\"pill\" data-f=\"xfer\" onclick=\"WBAssetAct.setBookFilter('xfer')\">转账</button>\n    </div>\n    <div class=\"card\" id=\"bookCard\">\n      <div id=\"bookList\"></div>\n      <button type=\"button\" class=\"more-btn\" id=\"bookMore\" style=\"display:none\" onclick=\"WBAssetAct.toggleBookExpand()\">展开更早记录</button>\n    </div>\n  </div>\n\n  <div id=\"p-calendar\" style=\"display:none\">\n    <div class=\"card\">\n      <div class=\"card-t\">\n        <button class=\"btn-sm\" onclick=\"WBAssetAct.calNav(-1)\">‹</button>\n        <span id=\"calTitle\">2026-10</span>\n        <button class=\"btn-sm\" onclick=\"WBAssetAct.calNav(1)\">›</button>\n      </div>\n      <div class=\"cal-month\" id=\"calMonthSum\"></div>\n      <div class=\"cal-grid\" id=\"calHead\"></div>\n      <div class=\"cal-grid\" id=\"calBody\" style=\"margin-top:4px\"></div>\n    </div>\n    <div class=\"card\">\n      <div class=\"card-t\" id=\"calDetailTitle\"></div>\n      <div id=\"calDetail\"></div>\n    </div>\n  </div>\n\n  <div id=\"p-mine\" style=\"display:none\">\n    <div class=\"subtabs\" id=\"mineTabs\">\n      <button type=\"button\" class=\"subtab on\" data-sub=\"accounts\" onclick=\"WBAssetAct.switchTab('accounts')\">账户</button>\n      <button type=\"button\" class=\"subtab\" data-sub=\"debt\" onclick=\"WBAssetAct.switchTab('debt')\">待还</button>\n      <button type=\"button\" class=\"subtab\" data-sub=\"record\" onclick=\"WBAssetAct.switchTab('record')\">记账</button>\n      <button type=\"button\" class=\"subtab\" data-sub=\"settings\" onclick=\"WBAssetAct.switchTab('settings')\">设置</button>\n    </div>\n\n    <div id=\"p-accounts\">\n      <div class=\"card\">\n        <div class=\"card-t\">资产一览</div>\n        <div id=\"mineStats\"></div>\n      </div>\n      <div class=\"card\">\n        <div class=\"card-t\"><span>我的账户</span>\n          <span>\n            <button class=\"btn-sm\" onclick=\"WBAssetAct.bindFx()\">绑定交易复盘</button>\n            <button class=\"btn-sm warn\" onclick=\"WBAssetAct.openTransfer()\">互转</button>\n            <button class=\"btn-sm pri\" onclick=\"WBAssetAct.openAccModal()\">＋ 账户</button>\n          </span>\n        </div>\n        <div id=\"accList\"></div>\n      </div>\n      <div class=\"card\">\n        <div class=\"card-t\">资金划转记录</div>\n        <div id=\"xferList\"></div>\n      </div>\n    </div>\n\n    <div id=\"p-debt\" style=\"display:none\">\n      <div class=\"card\">\n        <div class=\"card-t\"><span>信用卡 / 花呗 / 贷款</span><button class=\"btn-sm pri\" onclick=\"WBAssetAct.openDebtModal()\">＋ 待还</button></div>\n        <div id=\"debtList\"></div>\n      </div>\n    </div>\n\n    <div id=\"p-record\" style=\"display:none\">\n      <div class=\"card\">\n        <div class=\"card-t\">本月收支汇总</div>\n        <div id=\"monthStats2\"></div>\n      </div>\n      <div class=\"card\" id=\"spendCardRecord\"></div>\n      <div class=\"card\">\n        <div class=\"card-t\">记一笔</div>\n        <form onsubmit=\"WBAssetAct.saveLedger(event)\">\n          <div class=\"form-r\">\n            <div class=\"form-g\"><label>类型</label>\n              <select class=\"form-c\" id=\"ledType\"><option value=\"expense\">支出</option><option value=\"income\">收入</option><option value=\"transfer\">转账</option></select>\n            </div>\n            <div class=\"form-g\"><label>金额</label><input class=\"form-c\" id=\"ledAmt\" type=\"number\" step=\"any\" required></div>\n          </div>\n          <div class=\"form-g\"><label>账户</label><select class=\"form-c\" id=\"ledAcc\" required></select></div>\n          <div class=\"form-g\"><label>分类 / 备注</label><input class=\"form-c\" id=\"ledNote\" placeholder=\"餐饮 / 工资 / 买入股票 等\"></div>\n          <div class=\"form-g\"><label>日期</label><input class=\"form-c\" id=\"ledDate\" type=\"date\"></div>\n          <button type=\"submit\" class=\"btn btn-p\">保存</button>\n        </form>\n      </div>\n      <div class=\"card\">\n        <div class=\"card-t\">最近记录</div>\n        <div id=\"ledList\"></div>\n      </div>\n    </div>\n\n    <div id=\"p-settings\" style=\"display:none\">\n      <div class=\"card\" id=\"quickCard\">\n        <div class=\"card-t\">快捷记账</div>\n        <div class=\"item qa-kv\"><span>默认账户</span><select class=\"form-c\" id=\"qaAcc\" style=\"width:auto;max-width:60%;padding:6px 30px 6px 10px;font-size:15px\" onchange=\"WBAssetAct.setQuickAcc(this.value)\"></select></div>\n        <div class=\"item\"><button type=\"button\" class=\"btn btn-p\" onclick=\"WBAssetAct.openQuickUI()\">记一笔</button></div>\n      </div>\n      <div class=\"card\">\n        <div class=\"card-t\">数据</div>\n        <div class=\"item\" style=\"display:flex;justify-content:space-between;align-items:center\">\n          <span>导出全部 JSON</span><button class=\"btn-sm pri\" onclick=\"WBAssetAct.exportAll()\">导出</button>\n        </div>\n        <div class=\"item\" style=\"display:flex;justify-content:space-between;align-items:center\">\n          <span>导入 JSON</span>\n          <label class=\"btn-sm pri\" style=\"cursor:pointer\">选择<input type=\"file\" accept=\".json\" hidden onchange=\"WBAssetAct.importAll(event)\"></label>\n        </div>\n        <div class=\"item\" style=\"display:flex;justify-content:space-between;align-items:center\">\n          <span>清空全部</span><button class=\"btn-sm dan\" onclick=\"WBAssetAct.clearAll()\">清空</button>\n        </div>\n      </div>\n    </div>\n  </div>\n\n  </div>\n</div>\n<div class=\"modal-ov\" id=\"accModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\" id=\"accTitle\">添加账户</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('accModal')\">×</button></div>\n    <input type=\"hidden\" id=\"accId\">\n    <div class=\"form-g\"><label>名称</label><input class=\"form-c\" id=\"accName\" required placeholder=\"招商银行 / 支付宝 / 微信\"></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>类型</label>\n        <select class=\"form-c\" id=\"accType\" onchange=\"WBAssetAct.syncAccForm()\">\n          <option value=\"bank\">银行卡</option>\n          <option value=\"alipay\">支付宝</option>\n          <option value=\"wechat\">微信</option>\n          <option value=\"invest\">投资账户</option>\n          <option value=\"fx\">外汇交易账户</option>\n          <option value=\"cash\">现金</option>\n          <option value=\"other\">其他</option>\n        </select>\n      </div>\n      <div class=\"form-g\"><label>币种</label>\n        <select class=\"form-c\" id=\"accCur\">\n          <option value=\"CNY\">CNY 人民币</option>\n          <option value=\"USD\">USD 美元</option>\n          <option value=\"HKD\">HKD 港币</option>\n          <option value=\"USDT\">USDT</option>\n        </select>\n      </div>\n    </div>\n    <div class=\"form-g\" id=\"accBalRow\"><label id=\"accBalLab\">余额</label><input class=\"form-c\" id=\"accBal\" type=\"number\" step=\"any\" value=\"0\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.saveAcc()\">保存</button>\n  </div>\n</div>\n\n<!-- 账户互转 -->\n<div class=\"modal-ov\" id=\"xferModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\">账户互转</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('xferModal')\">×</button></div>\n    <div class=\"form-g\"><label>转出账户</label><select class=\"form-c\" id=\"xferFrom\" onchange=\"WBAssetAct.onXferAcc()\"></select></div>\n    <div class=\"form-g\"><label>转入账户</label><select class=\"form-c\" id=\"xferTo\" onchange=\"WBAssetAct.onXferAcc()\"></select></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label id=\"xferAmtLab\">金额</label><input class=\"form-c\" id=\"xferAmt\" type=\"number\" step=\"any\" oninput=\"WBAssetAct.syncXferFx()\"></div>\n      <div class=\"form-g\"><label>日期</label><input class=\"form-c\" id=\"xferDate\" type=\"date\"></div>\n    </div>\n    <div class=\"form-g\" id=\"xferInRow\" style=\"display:none\"><label>到账金额（可改）</label><input class=\"form-c\" id=\"xferIn\" type=\"number\" step=\"any\" oninput=\"WBAssetAct.setXferInTouched(true)\"></div>\n    <p class=\"hint\" id=\"xferHint\" style=\"margin:-2px 0 12px\"></p>\n    <div class=\"form-g\"><label>备注（可空）</label><input class=\"form-c\" id=\"xferNote\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.saveTransfer()\">确认转账</button>\n  </div>\n</div>\n\n<!-- 持仓弹窗 -->\n<div class=\"modal-ov\" id=\"posModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\" id=\"posTitle\">添加持仓</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('posModal')\">×</button></div>\n    <input type=\"hidden\" id=\"posId\">\n    <div class=\"form-g\" style=\"position:relative\">\n      <label>代码或名称</label>\n      <input class=\"form-c\" id=\"pSymbol\" required autocomplete=\"off\" placeholder=\"如 AAPL、00700、600519、005273、BTC\" oninput=\"WBAssetAct.onSymbolInput(this.value)\" onfocus=\"WBAssetAct.symSearch(this.value)\">\n      <div class=\"suggest\" id=\"symSug\"></div>\n    </div>\n    <div class=\"detect\" id=\"pDetect\">\n      <span class=\"det-dot\" id=\"pDetDot\"></span>\n      <span id=\"pDetectText\">输入代码或名称后自动识别类型和币种</span>\n      <button type=\"button\" class=\"btn-sm\" id=\"pDetectEdit\" onclick=\"WBAssetAct.toggleManual()\">修改</button>\n    </div>\n    <div id=\"pManual\" style=\"display:none\">\n      <div class=\"form-r\">\n        <div class=\"form-g\"><label>类型</label>\n          <select class=\"form-c\" id=\"pType\" onchange=\"WBAssetAct.onManualType()\"><option value=\"stock\">股票</option><option value=\"fund\">基金</option><option value=\"crypto\">虚拟货币</option><option value=\"other\">其他</option></select>\n        </div>\n        <div class=\"form-g\"><label>币种</label>\n          <select class=\"form-c\" id=\"pCur\" onchange=\"WBAssetAct.onManualCur()\"><option value=\"CNY\">CNY 人民币</option><option value=\"USD\">USD 美元</option><option value=\"HKD\">HKD 港币</option><option value=\"USDT\">USDT</option></select>\n        </div>\n      </div>\n    </div>\n    <div class=\"form-g\" id=\"pAccRow\" style=\"display:none\"><label>投资账户</label><select class=\"form-c\" id=\"pAcc\"></select></div>\n    <div class=\"form-g\"><label>名称</label><input class=\"form-c\" id=\"pName\" required oninput=\"WBAssetAct.setNameAuto(false)\"></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>数量/份额</label><input class=\"form-c\" id=\"pQty\" type=\"number\" step=\"any\" required></div>\n      <div class=\"form-g\"><label>成本价</label><input class=\"form-c\" id=\"pCost\" type=\"number\" step=\"any\" required></div>\n    </div>\n    <div class=\"form-g\"><label>现价（可空）</label><input class=\"form-c\" id=\"pPrice\" type=\"number\" step=\"any\"></div>\n    <div class=\"form-g\"><label>手续费（可空）</label><input class=\"form-c\" id=\"pFee\" type=\"number\" step=\"any\" placeholder=\"0\"></div>\n    <div class=\"form-g\" id=\"pCutoffRow\" style=\"display:none\"><label>买入时间（15:00 为界，仅基金）</label>\n      <div style=\"display:flex;gap:8px\">\n        <button type=\"button\" class=\"btn-sm pri\" id=\"pCutoffBefore\" onclick=\"WBAssetAct.setCutoff('pos',false)\">15:00 前买入</button>\n        <button type=\"button\" class=\"btn-sm\" id=\"pCutoffAfter\" onclick=\"WBAssetAct.setCutoff('pos',true)\">15:00 后买入</button>\n      </div>\n      <div class=\"hint\" id=\"pCutoffHint\" style=\"margin-top:6px\"></div>\n    </div>\n    <div class=\"form-g\"><label>平台</label><input class=\"form-c\" id=\"pPlat\" placeholder=\"老虎 / 雪球 / 天天基金\"></div>\n    <div class=\"form-g\"><label>已实现盈亏</label><input class=\"form-c\" id=\"pReal\" type=\"number\" step=\"any\" value=\"0\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.savePos()\">保存</button>\n  </div>\n</div>\n\n<!-- 加仓 / 减仓 -->\n<div class=\"modal-ov\" id=\"tradeModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\" id=\"tTitle\">加仓</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('tradeModal')\">×</button></div>\n    <input type=\"hidden\" id=\"tPos\"><input type=\"hidden\" id=\"tSide\">\n    <div class=\"hint\" id=\"tNow\" style=\"margin-bottom:10px\"></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>日期</label><input class=\"form-c\" id=\"tDate\" type=\"date\" onchange=\"WBAssetAct.onTradeDateChange()\"></div>\n      <div class=\"form-g\"><label>手续费（可空）</label><input class=\"form-c\" id=\"tFee\" type=\"number\" step=\"any\" placeholder=\"0\" oninput=\"WBAssetAct.tradePreview()\"></div>\n    </div>\n    <div class=\"form-g\" id=\"tCutoffRow\" style=\"display:none\"><label>交易时间（15:00 为界，仅基金）</label>\n      <div style=\"display:flex;gap:8px\">\n        <button type=\"button\" class=\"btn-sm pri\" id=\"tCutoffBefore\" onclick=\"WBAssetAct.setCutoff('trade',false)\">15:00 前</button>\n        <button type=\"button\" class=\"btn-sm\" id=\"tCutoffAfter\" onclick=\"WBAssetAct.setCutoff('trade',true)\">15:00 后</button>\n      </div>\n      <div class=\"hint\" id=\"tCutoffHint\" style=\"margin-top:6px\"></div>\n    </div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>数量/份额</label><input class=\"form-c\" id=\"tQty\" type=\"number\" step=\"any\" oninput=\"WBAssetAct.tradePreview()\"></div>\n      <div class=\"form-g\"><label id=\"tPriceLab\">买入价</label><input class=\"form-c\" id=\"tPrice\" type=\"number\" step=\"any\" oninput=\"WBAssetAct.tradePreview()\"></div>\n    </div>\n    <div class=\"form-g\"><label>备注（可空）</label><input class=\"form-c\" id=\"tNote\"></div>\n    <div class=\"hint\" id=\"tPrev\" style=\"margin-bottom:10px\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.saveTrade()\">确定</button>\n  </div>\n</div>\n\n<!-- 改价 -->\n<div class=\"modal-ov\" id=\"priceModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\">手动改价</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('priceModal')\">×</button></div>\n    <input type=\"hidden\" id=\"prId\">\n    <div class=\"form-g\"><label id=\"prLab\">价格</label><input class=\"form-c\" id=\"prVal\" type=\"number\" step=\"any\" required></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.savePrice()\">更新</button>\n  </div>\n</div>\n\n<!-- 定投 -->\n<div class=\"modal-ov\" id=\"dcaModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\">基金定投计划</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('dcaModal')\">×</button></div>\n    <div class=\"form-g\"><label>关联持仓（基金）</label><select class=\"form-c\" id=\"dcaPos\"></select></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>每期金额</label><input class=\"form-c\" id=\"dcaAmt\" type=\"number\" step=\"any\" required></div>\n      <div class=\"form-g\"><label>周期</label>\n        <select class=\"form-c\" id=\"dcaCycle\"><option value=\"daily\">每天</option><option value=\"weekly\">每周</option><option value=\"biweekly\">每两周</option><option value=\"monthly\">每月</option></select>\n      </div>\n    </div>\n    <div class=\"form-g\"><label>下次定投日</label><input class=\"form-c\" id=\"dcaNext\" type=\"date\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.saveDca()\">保存计划</button>\n  </div>\n</div>\n\n<!-- 债务 -->\n<div class=\"modal-ov\" id=\"debtModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\">添加待还</div><button class=\"modal-x\" onclick=\"WBAssetAct.closeM('debtModal')\">×</button></div>\n    <input type=\"hidden\" id=\"debtId\">\n    <div class=\"form-g\"><label>名称</label><input class=\"form-c\" id=\"dName\" required placeholder=\"招行信用卡 / 花呗 / 房贷\"></div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>类型</label>\n        <select class=\"form-c\" id=\"dType\"><option value=\"credit\">信用卡</option><option value=\"huabei\">花呗/白条</option><option value=\"loan\">贷款</option><option value=\"other\">其他</option></select>\n      </div>\n      <div class=\"form-g\"><label>待还金额</label><input class=\"form-c\" id=\"dAmt\" type=\"number\" step=\"any\" required></div>\n    </div>\n    <div class=\"form-r\">\n      <div class=\"form-g\"><label>还款日</label><input class=\"form-c\" id=\"dDue\" type=\"date\"></div>\n      <div class=\"form-g\"><label>最低还款（可选）</label><input class=\"form-c\" id=\"dMin\" type=\"number\" step=\"any\"></div>\n    </div>\n    <div class=\"form-g\"><label>备注</label><input class=\"form-c\" id=\"dNote\"></div>\n    <button class=\"btn btn-p\" onclick=\"WBAssetAct.saveDebt()\">保存</button>\n  </div>\n</div>\n\n<div class=\"modal-ov\" id=\"gfModal\">\n  <div class=\"modal\">\n    <div class=\"modal-hd\"><div class=\"modal-tt\" id=\"gfTitle\">记仓位</div><button type=\"button\" class=\"modal-x\" onclick=\"WBAssetAct.closeM('gfModal')\">×</button></div>\n    <input type=\"hidden\" id=\"gfMode\" value=\"leg-new\">\n    <input type=\"hidden\" id=\"gfLegId\">\n    <input type=\"hidden\" id=\"gfChgId\">\n    <input type=\"hidden\" id=\"gfFeeId\">\n    <input type=\"hidden\" id=\"gfFeeLeg\">\n    <div id=\"gfHead\">\n      <div class=\"form-g\" style=\"position:relative\">\n        <label>合约（USDT 永续）</label>\n        <input class=\"form-c\" id=\"gfContract\" autocomplete=\"off\" spellcheck=\"false\" placeholder=\"BTC_USDT\" oninput=\"WBAssetAct.gfSearch(this.value)\" onfocus=\"WBAssetAct.gfSearch(this.value)\">\n        <div class=\"suggest\" id=\"gfSug\"></div>\n      </div>\n      <div class=\"form-r\">\n        <div class=\"form-g\"><label>方向</label>\n          <select class=\"form-c\" id=\"gfSide\"><option value=\"long\">做多</option><option value=\"short\">做空</option></select>\n        </div>\n        <div class=\"form-g\"><label>杠杆</label>\n          <input class=\"form-c\" id=\"gfLev\" type=\"number\" step=\"any\" inputmode=\"decimal\"  oninput=\"WBAssetAct.gfPreview()\">\n        </div>\n      </div>\n      <div class=\"form-g\" id=\"gfEntryBox\"><label>开仓价（USDT）</label><input class=\"form-c\" id=\"gfEntry\" type=\"number\" step=\"any\" inputmode=\"decimal\"  oninput=\"WBAssetAct.gfPreview()\"></div>\n    </div>\n    <div id=\"gfAddBox\" style=\"display:none\"><div class=\"form-g\"><label>加仓价（USDT）</label><input class=\"form-c\" id=\"gfAddPrice\" type=\"number\" step=\"any\" inputmode=\"decimal\" oninput=\"WBAssetAct.gfAddPreview()\"></div></div>\n    <div id=\"gfSizeBox\">\n      <div class=\"form-r\">\n        <div class=\"form-g\"><label>数量</label><input class=\"form-c\" id=\"gfSize\" type=\"number\" step=\"any\" inputmode=\"decimal\"  oninput=\"WBAssetAct.gfPreview();WBAssetAct.gfAddPreview()\"></div>\n        <div class=\"form-g\"><label>单位</label>\n          <select class=\"form-c\" id=\"gfUnit\" onchange=\"WBAssetAct.gfPreview();WBAssetAct.gfAddPreview()\"><option value=\"coin\">币</option><option value=\"contracts\">张</option><option value=\"margin\">保证金 USDT</option></select>\n        </div>\n      </div>\n      <p class=\"hint\" id=\"gfPreview\"></p>\n    </div>\n    <div class=\"form-g\" id=\"gfWhenBox\"><label id=\"gfWhenLab\">时间</label><input class=\"form-c\" id=\"gfWhen\" type=\"datetime-local\" step=\"1\"></div>\n    <div id=\"gfCloseBox\" style=\"display:none\">\n      <div class=\"form-g\"><label>平仓价（USDT）</label><input class=\"form-c\" id=\"gfExit\" type=\"number\" step=\"any\" inputmode=\"decimal\" oninput=\"WBAssetAct.gfPaintBreak()\"></div>\n      <div class=\"form-r\">\n        <div class=\"form-g\"><label>平仓手续费（支出为负，可空）</label><input class=\"form-c\" id=\"gfCloseFee\" type=\"number\" step=\"any\" inputmode=\"decimal\" placeholder=\"0\" oninput=\"WBAssetAct.gfPaintBreak()\"></div>\n        <div class=\"form-g\"><label>资金费修正（可空）</label><input class=\"form-c\" id=\"gfFundAdj\" type=\"number\" step=\"any\" inputmode=\"decimal\" placeholder=\"0\" oninput=\"WBAssetAct.gfPaintBreak()\"></div>\n      </div>\n      <div id=\"gfBreak\" class=\"hint\"></div>\n    </div>\n    <div class=\"form-g\" id=\"gfFeeBox\" style=\"display:none\"><label>金额（USDT，支出为负，返佣为正）</label><input class=\"form-c\" id=\"gfFeeAmt\" type=\"number\" step=\"any\" inputmode=\"decimal\" placeholder=\"-1.25 或 0.30\"></div>\n    <div class=\"form-g\" id=\"gfNoteBox\" style=\"display:none\"><label>备注</label><input class=\"form-c\" id=\"gfNote\" placeholder=\"开仓手续费 / 返佣\"></div>\n    <button type=\"button\" class=\"btn btn-p\" id=\"gfSaveBtn\" onclick=\"WBAssetAct.gfSaveModal()\">保存</button>\n  </div>\n</div>\n</div>\n<button type=\"button\" class=\"fab\" onclick=\"WBAssetAct.fabAction()\" aria-label=\"添加\"><svg class=\"i\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M12 5v14M5 12h14\"/></svg></button>\n<div class=\"q-ov\" id=\"quickOv\" aria-label=\"记一笔\">\n  <div class=\"q-app\">\n    <div class=\"q-bar\">\n      <div class=\"q-seg\" id=\"qSeg\" role=\"group\" aria-label=\"收支\">\n        <span class=\"thumb\"></span>\n        <button type=\"button\" id=\"qExp\" aria-pressed=\"true\" onclick=\"WBAssetAct.qSetType('expense')\">支出</button>\n        <button type=\"button\" id=\"qInc\" aria-pressed=\"false\" onclick=\"WBAssetAct.qSetType('income')\">收入</button>\n      </div>\n      <button type=\"button\" class=\"q-close\" onclick=\"WBAssetAct.closeQuickUI()\">关闭</button>\n    </div>\n    <div class=\"q-amt\">\n      <div class=\"q-amt-l\"><span id=\"qDateLab\">今天</span><span>·</span><span class=\"acc\" id=\"qAccLab\">默认账户</span></div>\n      <div class=\"q-amt-v\" id=\"qAmtV\" aria-live=\"polite\"><span class=\"cur\" id=\"qSign\">¥</span><span class=\"n ph\" id=\"qAmtN\">0</span><span class=\"caret\"></span></div>\n      <label class=\"q-note\"><input id=\"qNote\" type=\"text\" maxlength=\"40\" placeholder=\"备注（可不填）\" enterkeyhint=\"done\" autocomplete=\"off\"></label>\n    </div>\n    <div class=\"q-cats-h\"><span>点分类即保存</span></div>\n    <div class=\"q-cats off\" id=\"qCats\"></div>\n    <div class=\"q-pad\" id=\"qPad\">\n      <button type=\"button\" class=\"q-k\" data-k=\"1\">1</button><button type=\"button\" class=\"q-k\" data-k=\"2\">2</button><button type=\"button\" class=\"q-k\" data-k=\"3\">3</button>\n      <button type=\"button\" class=\"q-k\" data-k=\"4\">4</button><button type=\"button\" class=\"q-k\" data-k=\"5\">5</button><button type=\"button\" class=\"q-k\" data-k=\"6\">6</button>\n      <button type=\"button\" class=\"q-k\" data-k=\"7\">7</button><button type=\"button\" class=\"q-k\" data-k=\"8\">8</button><button type=\"button\" class=\"q-k\" data-k=\"9\">9</button>\n      <button type=\"button\" class=\"q-k fn\" data-k=\".\">.</button><button type=\"button\" class=\"q-k\" data-k=\"0\">0</button>\n      <button type=\"button\" class=\"q-k fn\" data-k=\"del\" aria-label=\"删除\"><svg class=\"i\" viewBox=\"0 0 24 24\"><path d=\"M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7 6-7Z M12 9.5l5 5M17 9.5l-5 5\"/></svg></button>\n    </div>\n  </div>\n  <div class=\"q-done\" id=\"qDone\" aria-live=\"polite\">\n    <div class=\"q-ok\"><svg viewBox=\"0 0 24 24\"><path d=\"M5 12.5l4.5 4.5L19 7.5\"/></svg></div>\n    <div class=\"q-d-amt\" id=\"qDoneAmt\"></div>\n    <div class=\"q-d-sub\" id=\"qDoneSub\"></div>\n    <div class=\"q-d-acts\">\n      <button type=\"button\" class=\"q-btn q-btn-g q-undo\" id=\"qUndo\" onclick=\"WBAssetAct.qUndo()\"><span id=\"qUndoT\">撤销</span><i class=\"bar2\" id=\"qUndoBar\"></i></button>\n      <button type=\"button\" class=\"q-btn q-btn-p\" onclick=\"WBAssetAct.qReset()\">再记一笔</button>\n      <button type=\"button\" class=\"q-btn q-btn-g\" onclick=\"WBAssetAct.closeQuickUI()\">完成</button>\n    </div>\n  </div>\n</div>\n";
var QUICK_ICONS={
  '餐饮':['#e8833a','M4 11.5h16a8 8 0 0 1-16 0Z M9 8c0-1.2 1-1.6 1-2.8 M14 8c0-1.2 1-1.6 1-2.8'],
  '交通':['#3a7be8','M6.5 4h11A2.5 2.5 0 0 1 20 6.5V17H4V6.5A2.5 2.5 0 0 1 6.5 4Z M4 11.5h16 M7.5 20v-3 M16.5 20v-3 M8 14.3h.01 M16 14.3h.01'],
  '购物':['#d9488f','M5 8h14l-1.2 12H6.2L5 8Z M9 8V6.5a3 3 0 0 1 6 0V8'],
  '日用':['#2aa198','M8 3h8 M9 3v3l-2 3v10a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V9l-2-3V3 M7 13h10'],
  '娱乐':['#8b5cf6','M7 8h10a4 4 0 0 1 0 8 3 3 0 0 1-2.6-1.5H9.6A3 3 0 0 1 7 16a4 4 0 0 1 0-8Z M8.5 10.5v3 M7 12h3 M15.5 11h.01 M17 13h.01'],
  '住房':['#b7791f','M4 11 12 4l8 7 M6 9.5V20h12V9.5 M10 20v-5h4v5'],
  '医疗':['#e5484d','M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M12 8.5v7 M8.5 12h7'],
  '通讯':['#0ea5e9','M8.5 3h7A1.5 1.5 0 0 1 17 4.5v15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 19.5v-15A1.5 1.5 0 0 1 8.5 3Z M11 18h2'],
  '人情':['#e0565b','M4 9h16v3.5H4z M5.5 12.5V20h13v-7.5 M12 9v11 M12 9C10.5 6 7 5.5 7 7.5S10 9 12 9Zm0 0c1.5-3 5-3.5 5-1.5S14 9 12 9Z'],
  '其他':['#8a8a8e','M6.5 12h.01 M12 12h.01 M17.5 12h.01'],
  '工资':['#1f8a4c','M4 7.5h14a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5.5A1.5 1.5 0 0 1 4 18.5v-11Zm0 0L15 4v3.5 M16 14h.01'],
  '奖金':['#d4a017','m12 4 2.4 5 5.4.6-4 3.7 1.1 5.4L12 16l-4.9 2.7 1.1-5.4-4-3.7 5.4-.6Z'],
  '理财':['#3a7be8','M4 17l5-5 4 3 7-8 M15 7h5v5'],
  '退款':['#2aa198','M9 6 5 10l4 4 M5 10h9.5a5 5 0 0 1 0 10H12'],
  '其他收入':['#8b5cf6','M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17Z M12 8.5v7 M8.5 12h7']
};
var qState={type:'expense',amt:'',busy:false,last:null,undoTimer:null,tick:null};
function qEl(id){ return byId(id); }
function openQuickUI(){
  var ov=qEl('quickOv'); if(!ov) return;
  ov.classList.add('show');
  qState.amt=''; qState.busy=false; qState.last=null;
  var note=qEl('qNote'); if(note) note.value='';
  var d=new Date(); qEl('qDateLab').textContent='今天 '+(d.getMonth()+1)+'月'+d.getDate()+'日';
  var acc=Quick.pickAccount(S,'');
  qEl('qAccLab').textContent=acc?acc.name:'默认账户';
  qSetType(qState.type||'expense');
  qRenderAmt();
  qEl('qDone').classList.remove('show');
}
function closeQuickUI(){ var ov=qEl('quickOv'); if(ov) ov.classList.remove('show'); if(pendingRender&&!anyModalOpen()){ pendingRender=false; renderAll(); } }
function qSetType(t){
  qState.type=t;
  qEl('qSeg').classList.toggle('inc',t==='income');
  qEl('quickOv').classList.toggle('inc-mode',t==='income');
  qEl('qExp').setAttribute('aria-pressed',t==='expense');
  qEl('qInc').setAttribute('aria-pressed',t==='income');
  var list=t==='income'?Quick.INCOME_CATS:Quick.CATS;
  qEl('qCats').innerHTML=list.map(function(c){
    var ic=QUICK_ICONS[c]||QUICK_ICONS['其他'];
    return '<button type="button" class="q-cat" data-c="'+c+'" style="--c:'+ic[0]+'"><span class="ic"><svg class="i" viewBox="0 0 24 24"><path d="'+ic[1]+'"/></svg></span>'+c+'</button>';
  }).join('');
  qRenderAmt();
}
function qAmount(){ var n=parseFloat(qState.amt); return isFinite(n)?Math.round(n*100)/100:0; }
function qRenderAmt(){
  var n=qEl('qAmtN'); if(!n) return;
  var has=qState.amt!=='';
  n.textContent=has?qState.amt:'0'; n.classList.toggle('ph',!has);
  n.style.fontSize=qState.amt.length>9?'40px':qState.amt.length>7?'48px':'';
  qEl('qSign').textContent=qState.type==='income'?'+¥':'¥';
  qEl('qCats').classList.toggle('off',!(qAmount()>0));
}
function qPress(k){
  var a=qState.amt;
  if(k==='del') a=a.slice(0,-1);
  else if(k==='.'){ if(a.indexOf('.')<0) a=(a||'0')+'.'; }
  else{
    if(a==='0') a='';
    var dot=a.indexOf('.');
    if(dot>=0&&a.length-dot>2) return qBump();
    if(dot<0&&a.length>=8) return qBump();
    a+=k;
  }
  qState.amt=a; qRenderAmt();
}
function qBump(){ var v=qEl('qAmtV'); v.classList.remove('shake'); void v.offsetWidth; v.classList.add('shake'); }
function qSave(cat){
  var a=qAmount();
  if(!(a>0)){ qBump(); return; }
  if(qState.busy) return;
  if(!Quick.pickAccount(S,'')){ toast('请先添加账户'); return; }
  qState.busy=true;
  var e={qid:Quick.newId(),amount:a,type:qState.type,category:cat,note:qEl('qNote').value.trim(),account:'',date:Quick.todayStr()};
  var added=Quick.merge(S,[e]);
  if(!added.length){ qState.busy=false; return; }
  qState.last={e:e,rec:added[0]};
  save(); renderAll();
  var hit=rootEl.querySelector('.q-cat[data-c="'+cat+'"]'); if(hit) hit.classList.add('hit');
  qEl('qDoneAmt').textContent=(e.type==='income'?'+':'−')+'¥'+fmt(e.amount);
  qEl('qDoneAmt').className='q-d-amt'+(e.type==='income'?' inc':'');
  qEl('qDoneAmt').style.textDecoration=''; qEl('qDoneAmt').style.opacity='';
  qEl('qDoneSub').textContent=cat+(e.note?' · '+e.note:'')+' · 今天';
  qEl('qDone').classList.add('show');
  var u=qEl('qUndo'), bar=qEl('qUndoBar'), t0=Date.now(), UNDO_MS=5000;
  u.classList.remove('hide'); u.disabled=false;
  bar.style.transition='none'; bar.style.transform='scaleX(1)'; void bar.offsetWidth;
  bar.style.transition='transform '+UNDO_MS+'ms linear'; bar.style.transform='scaleX(0)';
  var upd=function(){ var left=Math.max(0,Math.ceil((UNDO_MS-(Date.now()-t0))/1000)); qEl('qUndoT').textContent='撤销（'+left+'）'; };
  upd(); clearInterval(qState.tick); qState.tick=setInterval(upd,250);
  clearTimeout(qState.undoTimer);
  qState.undoTimer=setTimeout(function(){ clearInterval(qState.tick); u.classList.add('hide'); },UNDO_MS);
}
function qUndo(){
  if(!qState.last) return;
  var rec=qState.last.rec; qState.last=null;
  clearTimeout(qState.undoTimer); clearInterval(qState.tick);
  var i=S.ledger.findIndex(function(t){ return t.id===rec.id; });
  if(i>=0){
    var acc=S.accounts.find(function(a){ return a.id===rec.accId; });
    if(acc&&!isInvestAcc(acc)&&!isFxAcc(acc)) acc.balance=roundMoney((+acc.balance||0)+(rec.type==='expense'?rec.amount:-rec.amount));
    S.ledger.splice(i,1);
  }
  save(); renderAll();
  qEl('qUndo').classList.add('hide');
  qEl('qDoneAmt').style.textDecoration='line-through'; qEl('qDoneAmt').style.opacity='.4';
  setTimeout(qReset,900);
}
function qReset(){
  qEl('qDone').classList.remove('show');
  qsa('.q-cat.hit').forEach(function(b){ b.classList.remove('hit'); });
  qState.amt=''; qState.busy=false;
  var note=qEl('qNote'); if(note) note.value='';
  var acc=Quick.pickAccount(S,'');
  qEl('qAccLab').textContent=acc?acc.name:'默认账户';
  qRenderAmt();
}
function mount(container,ctx){
  const wasMounted=!!(container&&container.querySelector&&container.querySelector('#tabs .tab'));
  const visible=!!(container&&container.isConnected&&!container.closest('.hidden'));
  const keepY=(wasMounted&&visible&&typeof window!=='undefined')?window.scrollY:0;
  const keepTab=curTab, keepMine=mineSub, keepInvest=investSub;
  rootEl=container; ctxRef=ctx||{};
  var data=(ctxRef&&typeof ctxRef.getData==='function')?ctxRef.getData():null;
  S=normalizeData(data||emptyData());
  lastSent=JSON.stringify(S);
  normalizeInPlace();
  container.classList.add('mod-asset');
  container.innerHTML=TEMPLATE;
  qsa('#tabs .tab').forEach(function(t){ t.addEventListener('click',function(){ switchTab(t.dataset.t); }); });
  container.addEventListener('click',function(e){
    var b=byId('symSug'), i=byId('pSymbol');
    if(b&&i&&!b.contains(e.target)&&e.target!==i) b.style.display='none';
    var g=byId('gfSug'), gi=byId('gfContract');
    if(g&&gi&&!g.contains(e.target)&&e.target!==gi) g.style.display='none';
  });
  var pad=byId('qPad');
  if(pad){
    pad.addEventListener('pointerdown',function(ev){ var b=ev.target.closest('.q-k'); if(!b) return; ev.preventDefault(); qPress(b.dataset.k); });
    pad.addEventListener('click',function(ev){ if(ev.detail===0){ var b=ev.target.closest('.q-k'); if(b) qPress(b.dataset.k); } });
  }
  var cats=byId('qCats');
  if(cats) cats.addEventListener('click',function(ev){ var b=ev.target.closest('.q-cat'); if(b) qSave(b.dataset.c); });
  var note=byId('qNote');
  if(note) note.addEventListener('keydown',function(ev){ if(ev.key==='Enter') ev.target.blur(); });
  var ld=byId('ledDate'); if(ld) ld.value=today();
  renderAll(); renderAutoU();
  /* 后台同步/导入触发的重挂载不得把用户踢回今日页：
     恢复重挂载前的页签、子页签与滚动位置（模板默认今日页）。 */
  mineSub=keepMine; investSub=keepInvest;
  switchTab(keepTab);
  setInvestSub(keepInvest);
  if(keepY&&typeof window!=='undefined'){
    window.scrollTo(0,keepY);
    if(typeof requestAnimationFrame==='function') requestAnimationFrame(function(){ window.scrollTo(0,keepY); });
  }
  if(!mountedOnce){
    mountedOnce=true;
    document.addEventListener('visibilitychange',function(){
      if(document.visibilityState==='visible'&&rootEl&&rootEl.isConnected){ autoDailyClose(); syncFx(); refreshQuotes(false); gfSyncIfDue('visible'); }
    });
    setInterval(function(){ if(rootEl&&rootEl.isConnected) autoDailyClose(); },10*60e3);
    gfStartPoll();
  }
  if(hasAnyData(S)){
    setTimeout(function(){ gfPollQuotes(); },900);
    fetchRates().then(function(){ save('cache'); renderRates(); renderGateFunding(); renderAll(); });
    setTimeout(function(){ autoDailyClose(); },2500);
    setTimeout(function(){ syncFx(); },800);
    setTimeout(function(){ refreshQuotes(false); },500);
  }
}
function openQuick(container,ctx){
  mount(container,ctx);
  openQuickUI();
}
var api={mount:mount,summary:summary,importLegacy:importLegacy,emptyData:emptyData,openQuick:openQuick};
if(typeof window!=='undefined'){
  window.WBModules=window.WBModules||{};
  window.WBModules.asset=api;
  window.WBAssetAct={bindFx:bindFx,calNav:calNav,clearAll:clearAll,closeM:closeM,closeQuickUI:closeQuickUI,delAcc:delAcc,delDca:delDca,delDebt:delDebt,delPos:delPos,delTrade:delTrade,delTransfer:delTransfer,editAcc:editAcc,editDebt:editDebt,editPos:editPos,exportAll:exportAll,fabAction:fabAction,fxSetFlowAcc:fxSetFlowAcc,gfDeleteClose:gfDeleteClose,gfDeleteFee:gfDeleteFee,gfDeleteLeg:gfDeleteLeg,gfOpenAdd:gfOpenAdd,gfAddPreview:gfAddPreview,gfOpenChange:gfOpenChange,gfOpenClose:gfOpenClose,gfOpenFee:gfOpenFee,gfOpenLeg:gfOpenLeg,gfPaintBreak:gfPaintBreak,gfPick:gfPick,gfPreview:gfPreview,gfRefresh:gfRefresh,gfSaveModal:gfSaveModal,gfSearch:gfSearch,gfSetActual:gfSetActual,gfSetMark:gfSetMark,gfToggleMore:gfToggleMore,gfToggleRow:gfToggleRow,importAll:importAll,onManualCur:onManualCur,onManualType:onManualType,onSymbolInput:onSymbolInput,onTradeDateChange:onTradeDateChange,onXferAcc:onXferAcc,openAccModal:openAccModal,openDcaModal:openDcaModal,openDebtModal:openDebtModal,openPosModal:openPosModal,openPrice:openPrice,openQuickUI:openQuickUI,openTrade:openTrade,openTransfer:openTransfer,pickSym:pickSym,qReset:qReset,qSetType:qSetType,qUndo:qUndo,refreshQuotes:refreshQuotes,renderInvest:renderInvest,runDca:runDca,saveAcc:saveAcc,saveDca:saveDca,saveDebt:saveDebt,saveLedger:saveLedger,savePos:savePos,savePrice:savePrice,saveTrade:saveTrade,saveTransfer:saveTransfer,selDay:selDay,setBookFilter:setBookFilter,setCutoff:setCutoff,setGfView:setGfView,setGoalAmount:setGoalAmount,setGoalAuto:setGoalAuto,setGoalCustom:setGoalCustom,setInvestSub:setInvestSub,setPosView:setPosView,setQuickAcc:setQuickAcc,spendNav:spendNav,spendPick:spendPick,switchTab:switchTab,symSearch:symSearch,syncAccForm:syncAccForm,syncFx:syncFx,syncXferFx:syncXferFx,toggleBookExpand:toggleBookExpand,toggleHistGroup:toggleHistGroup,toggleManual:toggleManual,tradePreview:tradePreview,setXferInTouched:function(v){xferInTouched=v;},setNameAuto:function(v){nameAuto=v;}};
}
if(typeof module!=='undefined'&&module.exports){
  module.exports={mount:mount,summary:summary,importLegacy:importLegacy,emptyData:emptyData,openQuick:openQuick,_uiState:function(){ return {tab:curTab,mineSub:mineSub,investSub:investSub}; },
    _pure:{normalizeData:normalizeData,Quick:Quick,
      withData:function(data,fn){ var prev=S; try{ S=normalizeData(data); normalizeInPlace(); return fn({assetTotals:assetTotals,calcPos:calcPos,convertAmt:convertAmt,toCNY:toCNY,effDateOf:effDateOf,confirmDateOf:confirmDateOf,pendingInfo:pendingInfo,currencyForCode:currencyForCode,classifyLocal:classifyLocal,runDca:runDca,transferCore:transferCore,delTransfer:delTransfer,getData:function(){ return S; }}); }finally{ S=prev; } }}};
}
})();
