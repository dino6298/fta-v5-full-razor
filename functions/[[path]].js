// FTA v5 Full Razor — Cloudflare Worker API
// Deploy as a Cloudflare Worker or Pages Function adapter.
// Endpoints:
// GET  /api/health
// GET  /api/market/tickers
// GET  /api/market/safe-universe?limit=50
// GET  /api/market/klines?symbol=BTCUSDT&interval=1m&limit=500&startTime=...
// GET  /api/engine/analyze?symbol=BTCUSDT
// POST /api/forward/recheck  { signal }
// POST /api/sync/push       { syncKey, backup }   requires KV binding FTA_V5_SYNC
// GET  /api/sync/pull?syncKey=...                 requires KV binding FTA_V5_SYNC

const BINANCE = 'https://fapi.binance.com';
const CORE = ['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','XRPUSDT','DOGEUSDT','LINKUSDT','AVAXUSDT','ADAUSDT','NEARUSDT','OPUSDT','ARBUSDT'];
const BLACKLIST = new Set(['USDCUSDT','TUSDUSDT','FDUSDUSDT','BUSDUSDT']);
const ALLOWED_INTERVALS = new Set(['1m','3m','5m','15m','30m','1h','4h']);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function json(data, status=200, extraHeaders={}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...cors,...extraHeaders},
  });
}
function num(v, d=0){ const n=Number(v); return Number.isFinite(n)?n:d; }
function avg(a){ return a.length ? a.reduce((s,v)=>s+v,0)/a.length : 0; }
function clamp(v,min,max){ return Math.max(min, Math.min(max, v)); }
function roundPrice(v){ if(v>1000)return Number(v.toFixed(1)); if(v>100)return Number(v.toFixed(2)); if(v>1)return Number(v.toFixed(4)); return Number(v.toFixed(6)); }
function sma(values, p){ return avg(values.slice(-p)); }
function std(values){ const m=avg(values); return Math.sqrt(avg(values.map(v=>(v-m)*(v-m)))); }
async function bfetch(path, ttl=10, timeout=8000) {
  const url = BINANCE + path;
  const cacheKey = new Request(url);
  const cache = caches.default;
  if (ttl > 0) {
    const hit = await cache.match(cacheKey);
    if (hit) return {ok:true, data:await hit.json(), cache:'HIT'};
  }
  const controller = new AbortController();
  const id = setTimeout(()=>controller.abort(), timeout);
  try {
    const r = await fetch(url, {signal:controller.signal, headers:{Accept:'application/json','User-Agent':'FTA-v5-Full-Razor'}});
    if (!r.ok) return {ok:false, status:r.status, error:`Binance HTTP ${r.status}`, cache:'MISS'};
    const data = await r.json();
    if (ttl > 0) {
      const resp = new Response(JSON.stringify(data), {'headers': {'Content-Type':'application/json','Cache-Control':`public, max-age=${ttl}`}});
      await cache.put(cacheKey, resp);
    }
    return {ok:true, data, cache:'MISS'};
  } catch(e) {
    return {ok:false, error:e.name==='AbortError'?'Binance request timeout':(e.message||'Binance request failed'), cache:'MISS'};
  } finally { clearTimeout(id); }
}
function normalizeTicker(t) {
  if (!t?.symbol?.endsWith('USDT')) return null;
  if (BLACKLIST.has(t.symbol) || t.symbol.includes('_')) return null;
  return {
    symbol:t.symbol,lastPrice:num(t.lastPrice),priceChangePercent24h:num(t.priceChangePercent),
    quoteVolume24h:num(t.quoteVolume),volume24h:num(t.volume),high24h:num(t.highPrice),
    low24h:num(t.lowPrice),tradeCount24h:num(t.count)
  };
}
function scoreTicker(t) {
  const reasons=[], warnings=[];
  const q=t.quoteVolume24h, abs=Math.abs(t.priceChangePercent24h);
  const range=t.low24h>0?((t.high24h-t.low24h)/t.low24h)*100:0;
  let liquidityScore=q>=1e9?95:q>=4e8?85:q>=1.5e8?75:q>=5e7?62:q>=2e7?48:25;
  let volatilityScore=(abs>=0.6&&abs<=6)?82:(abs>6&&abs<=10)?65:abs>10?38:42;
  let stabilityScore=(range>=1.2&&range<=9)?80:(range>9&&range<=14)?60:range>14?35:45;
  let riskPenalty=0;
  if(q<2e7){riskPenalty+=18;warnings.push('Thanh khoản thấp')}
  if(abs>10){riskPenalty+=18;warnings.push('Biến động 24h quá mạnh')}
  if(range>14){riskPenalty+=15;warnings.push('Range 24h quá rộng')}
  if(t.tradeCount24h<80000){riskPenalty+=8;warnings.push('Trade count thấp')}
  const scannerScore=clamp(Math.round(liquidityScore*.45+volatilityScore*.28+stabilityScore*.22-riskPenalty*.55),0,100);
  let label='IGNORE';
  if(scannerScore>=78&&q>=1e8&&warnings.length<=1) label='DEEP_SCAN_PRIORITY';
  else if(scannerScore>=65&&q>=5e7) label='CANDIDATE';
  else if(scannerScore>=52&&q>=2e7) label='WATCH_ONLY';
  if(liquidityScore>=75) reasons.push('Thanh khoản tốt');
  if(volatilityScore>=65) reasons.push('Biến động phù hợp futures');
  if(stabilityScore>=65) reasons.push('Range 24h ổn định');
  return {...t, scannerScore, liquidityScore, volatilityScore, stabilityScore, riskPenalty, label, reasons, warnings};
}
function normalizeKlines(raw) {
  return (raw||[]).map(k=>({openTime:num(k[0]),open:num(k[1]),high:num(k[2]),low:num(k[3]),close:num(k[4]),volume:num(k[5]),closeTime:num(k[6]),quoteAssetVolume:num(k[7]),numberOfTrades:num(k[8])}))
    .filter(k=>Number.isFinite(k.openTime)&&Number.isFinite(k.close)&&k.close>0);
}
function qualityKlines(data, interval='1m') {
  const warnings=[]; if(!data.length) warnings.push('Không có dữ liệu nến');
  const ms = interval==='1m'?60000:interval==='3m'?180000:interval==='5m'?300000:interval==='15m'?900000:interval==='30m'?1800000:interval==='1h'?3600000:14400000;
  for(let i=1;i<data.length;i++){ if(Math.abs((data[i].openTime-data[i-1].openTime)-ms)>ms*.35){warnings.push(`Gap nến index ${i}`); break;} }
  const z=data.filter(k=>k.volume===0).length; if(z>3) warnings.push(`${z} nến volume=0`);
  return {ok:warnings.length===0,warnings};
}
function calcATR(candles,p=14){ const s=candles.slice(-p); if(s.length<3) return 0; const trs=s.map((c,i)=>{const pc=i?s[i-1].close:c.close; return Math.max(c.high-c.low, Math.abs(c.high-pc), Math.abs(c.low-pc));}); return avg(trs); }
function calcRSI(candles,p=14){ const closes=candles.map(c=>c.close).slice(-(p+1)); if(closes.length<p+1)return 50; let g=0,l=0; for(let i=1;i<closes.length;i++){const d=closes[i]-closes[i-1]; if(d>=0)g+=d; else l-=d;} if(l===0)return 100; const rs=(g/p)/(l/p); return 100-(100/(1+rs)); }
function calcVWAP(candles,p=48){ const s=candles.slice(-p); const vol=s.reduce((a,c)=>a+c.volume,0); if(!vol)return s.at(-1)?.close||0; return s.reduce((a,c)=>a+(((c.high+c.low+c.close)/3)*c.volume),0)/vol; }
function calcBB(candles,p=20){ const closes=candles.map(c=>c.close).slice(-p); const mid=avg(closes), sd=std(closes); return {mid, upper:mid+2*sd, lower:mid-2*sd, width: mid?((4*sd)/mid)*100:0}; }
function calcADX(candles,p=14){ const s=candles.slice(-(p+1)); if(s.length<p+1) return 20; let trs=[], pdm=[], ndm=[]; for(let i=1;i<s.length;i++){ const up=s[i].high-s[i-1].high, down=s[i-1].low-s[i].low; pdm.push(up>down&&up>0?up:0); ndm.push(down>up&&down>0?down:0); const tr=Math.max(s[i].high-s[i].low, Math.abs(s[i].high-s[i-1].close), Math.abs(s[i].low-s[i-1].close)); trs.push(tr); } const atr=avg(trs)||1; const pdi=100*avg(pdm)/atr, ndi=100*avg(ndm)/atr; return (pdi+ndi)?100*Math.abs(pdi-ndi)/(pdi+ndi):20; }
function candleQuality(candles){ const r=candles.slice(-12); if(r.length<5)return 40; return Math.round(avg(r.map(c=>{const range=Math.max(c.high-c.low,0); const body=Math.abs(c.close-c.open); if(range<=0)return 20; const br=body/range; if(br>=.45&&br<=.85)return 80; if(br>=.25)return 65; if(br>.85)return 55; return 40;}))); }
function marketStructure(candles){ const r=candles.slice(-30); const highs=r.map(c=>c.high), lows=r.map(c=>c.low); const h1=Math.max(...highs.slice(0,15)), h2=Math.max(...highs.slice(15)); const l1=Math.min(...lows.slice(0,15)), l2=Math.min(...lows.slice(15)); if(h2>h1&&l2>l1)return 'UP'; if(h2<h1&&l2<l1)return 'DOWN'; return 'RANGE'; }
async function getKlines(symbol, interval='1m', limit=500, startTime, endTime) {
  const q=new URLSearchParams({symbol, interval, limit:String(limit)});
  if(startTime)q.set('startTime',String(startTime)); if(endTime)q.set('endTime',String(endTime));
  const res=await bfetch(`/fapi/v1/klines?${q}`, interval==='1m'?10:30, 9000);
  if(!res.ok) return {...res, data:[]};
  return {...res, data:normalizeKlines(res.data), dataQuality:qualityKlines(normalizeKlines(res.data), interval)};
}
function analyze(symbol, k1, k5, btc5=null) {
  const candles=k5.length>=50?k5:k1; if(candles.length<50) return {ok:false,message:'Không đủ nến để phân tích'};
  const last=candles.at(-1), price=last.close, closes=candles.map(c=>c.close);
  const sma9=sma(closes,9), sma21=sma(closes,21), sma50=sma(closes,50);
  const atr=calcATR(candles,14), atrPct=price?atr/price*100:0, rsi=calcRSI(candles,14), vwap=calcVWAP(candles,48), bb=calcBB(candles,20), adx=calcADX(candles,14), cq=candleQuality(candles), structure=marketStructure(candles);
  const btcTrend = btc5&&btc5.length>=50 ? (()=>{const c=btc5.map(x=>x.close); return sma(c,21)>=sma(c,50)?'UP':'DOWN';})() : 'UNKNOWN';
  const bullish=sma9>sma21 && sma21>=sma50*.998 && price>=sma21 && structure!=='DOWN';
  const bearish=sma9<sma21 && sma21<=sma50*1.002 && price<=sma21 && structure!=='UP';
  const side=bullish?'LONG':bearish?'SHORT':price>=vwap?'LONG':'SHORT';
  const trendScore=(bullish||bearish)?78:structure==='RANGE'?55:62;
  const momentumScore=side==='LONG'?clamp(Math.round(50+(rsi-45)*1.1),35,85):clamp(Math.round(50+(55-rsi)*1.1),35,85);
  const volatilityScore=(atrPct>=0.12&&atrPct<=0.8)?80:(atrPct>0.8&&atrPct<=1.4)?64:atrPct>1.4?42:50;
  const adxScore=adx>=18&&adx<=45?78:adx>45?62:50;
  const vwapScore=side==='LONG'?(price>=vwap?74:55):(price<=vwap?74:55);
  const bbScore=bb.width>=0.35&&bb.width<=3.2?75:bb.width>3.2?56:48;
  const btcScore=symbol==='BTCUSDT'||btcTrend==='UNKNOWN'?65:(side==='LONG'&&btcTrend==='UP')||(side==='SHORT'&&btcTrend==='DOWN')?76:48;
  const pull=side==='LONG'?Math.max(sma9,sma21,vwap):Math.min(sma9,sma21,vwap);
  const distPct=price?Math.abs(price-pull)/price*100:99; const distanceScore=distPct<=.35?84:distPct<=.7?68:distPct<=1.2?52:35;
  let score=Math.round(trendScore*.19+momentumScore*.14+volatilityScore*.12+cq*.10+distanceScore*.13+adxScore*.11+vwapScore*.09+bbScore*.07+btcScore*.05);
  let confidence=clamp(Math.round(score-(atrPct>1.4?10:0)-(cq<55?5:0)),0,100);
  const entryRange=Math.max(price*.0015, atr*.35);
  const slDist=Math.max(price*.0045, atr*1.4);
  const tpDist=Math.max(price*.008, slDist*1.65);
  const entryCenter=side==='LONG'?Math.min(price,pull+entryRange*.5):Math.max(price,pull-entryRange*.5);
  const entryBestPosition=side==='LONG'?0.42:0.58;
  const entryMin=roundPrice(entryCenter-entryRange), entryMax=roundPrice(entryCenter+entryRange);
  const entryBest=roundPrice(entryMin+(entryMax-entryMin)*entryBestPosition);
  const stopLoss=roundPrice(side==='LONG'?entryBest-slDist:entryBest+slDist);
  const takeProfit1=roundPrice(side==='LONG'?entryBest+tpDist*.6:entryBest-tpDist*.6);
  const takeProfit2=roundPrice(side==='LONG'?entryBest+tpDist:entryBest-tpDist);
  const takeProfit3=roundPrice(side==='LONG'?entryBest+tpDist*1.6:entryBest-tpDist*1.6);
  const warnings=[];
  if(score<62) warnings.push('Score chưa cao, chỉ nên watch hoặc bỏ qua');
  if(atrPct>1.4) warnings.push('ATR cao, dễ quét SL');
  if(distPct>1.2) warnings.push('Giá xa vùng entry tối ưu, không đuổi lệnh');
  if(cq<55) warnings.push('Candle quality yếu');
  if(symbol!=='BTCUSDT' && ((side==='LONG'&&btcTrend==='DOWN')||(side==='SHORT'&&btcTrend==='UP'))) warnings.push('BTC trend ngược hướng signal');
  return {
    ok:score>=62&&confidence>=52,
    signal:{symbol,side,setupType:side==='LONG'?'FULL_RAZOR_PULLBACK_LONG':'FULL_RAZOR_REJECT_SHORT',score,confidence,entryMin,entryMax,entryBest,entryBestPosition,stopLoss,takeProfit1,takeProfit2,takeProfit3,rr:2.1,reasons:[`${side} bias từ SMA/structure`, `ADX ${adx.toFixed(1)}`, `VWAP ${roundPrice(vwap)}`, `BB width ${bb.width.toFixed(2)}%`, `ATR ${atrPct.toFixed(2)}%`, `BTC trend ${btcTrend}`],warnings,indicators:{sma9,sma21,sma50,rsi,atrPct,vwap,bbWidth:bb.width,adx,candleQuality:cq,structure,btcTrend,lastPrice:price}}
  };
}
function entryTouched(c,s){ return c.low<=s.entryMax && c.high>=s.entryMin; }
function evalSignal(signal, candles) {
  let s={...signal, trackingNotes:[...(signal.trackingNotes||[])]}; let changed=false; const warnings=[];
  for(const c of candles.sort((a,b)=>a.openTime-b.openTime)){
    if(c.openTime < new Date(signal.createdAt).getTime()-60000) continue;
    const iso=new Date(c.openTime).toISOString(); s.lastCheckedAt=iso;
    if(!s.entryHitAt && ['WATCH','READY','TRIGGERED'].includes(s.status) && entryTouched(c,s)){ s.status='TRACKING'; s.entryHitAt=iso; s.entryFilledPrice=s.entryBest||((s.entryMin+s.entryMax)/2); s.trackingNotes.push(`Entry hit ${new Date(c.openTime).toLocaleTimeString('vi-VN')}`); changed=true; }
    const tracking=!!s.entryHitAt || ['TRACKING','TP1_HIT','TP2_HIT'].includes(s.status); if(!tracking) continue;
    const sl=s.side==='LONG'?c.low<=s.stopLoss:c.high>=s.stopLoss;
    const tp1=s.side==='LONG'?c.high>=s.takeProfit1:c.low<=s.takeProfit1;
    const tp2=s.takeProfit2 ? (s.side==='LONG'?c.high>=s.takeProfit2:c.low<=s.takeProfit2) : false;
    const tp3=s.takeProfit3 ? (s.side==='LONG'?c.high>=s.takeProfit3:c.low<=s.takeProfit3) : false;
    if(sl&&(tp1||tp2||tp3)){ s.ambiguous=true; s.ambiguousReason='TP/SL cùng nến 1m, conservative SL'; s.status='SL_HIT'; s.slHitAt=iso; s.trackingNotes.push('Ambiguous → SL'); changed=true; warnings.push(s.ambiguousReason); break; }
    if(sl){ s.status='SL_HIT'; s.slHitAt=iso; s.trackingNotes.push('SL hit'); changed=true; break; }
    if(tp3){ s.status='TP3_HIT'; s.tp3HitAt=iso; s.trackingNotes.push('TP3 hit'); changed=true; break; }
    if(tp2&&!s.tp2HitAt){ s.status='TP2_HIT'; s.tp2HitAt=iso; s.trackingNotes.push('TP2 hit'); changed=true; }
    if(tp1&&!s.tp1HitAt){ s.status=s.status==='TP2_HIT'?'TP2_HIT':'TP1_HIT'; s.tp1HitAt=iso; s.trackingNotes.push('TP1 hit'); changed=true; }
  }
  const age=(Date.now()-new Date(s.createdAt).getTime())/60000;
  if(age>90 && ['WATCH','READY','TRIGGERED'].includes(s.status)){ s.status='EXPIRED'; s.expiredAt=new Date().toISOString(); s.trackingNotes.push('Expired before entry'); changed=true; }
  s.updatedAt=changed?new Date().toISOString():s.updatedAt;
  return {ok:true, signal:s, changed, warnings, candlesChecked:candles.length};
}
async function keyFor(syncKey){ const enc=new TextEncoder().encode(syncKey); const dig=await crypto.subtle.digest('SHA-256', enc); return 'fta:v5:sync:'+Array.from(new Uint8Array(dig)).map(b=>b.toString(16).padStart(2,'0')).join(''); }

const app = {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:cors});
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/health') {
        const t=Date.now(); const r=await bfetch('/fapi/v1/time',5,5000);
        return json({ok:r.ok, worker:'OK', binance:r.ok?'OK':'ERROR', cache:r.cache, latencyMs:Date.now()-t, message:r.ok?'Worker and Binance OK':r.error, checkedAt:new Date().toISOString(), serverTime:r.data?.serverTime});
      }
      if (url.pathname === '/api/market/tickers') {
        const r=await bfetch('/fapi/v1/ticker/24hr',20,9000);
        if(!r.ok) return json({ok:false,message:r.error,cache:r.cache,data:[]});
        const data=r.data.map(normalizeTicker).filter(Boolean).sort((a,b)=>b.quoteVolume24h-a.quoteVolume24h);
        return json({ok:true,source:'binance_futures',cache:r.cache,count:data.length,data,fetchedAt:new Date().toISOString()},{}, {'Cache-Control':'public, max-age=20'});
      }
      if (url.pathname === '/api/market/safe-universe') {
        const limit=clamp(Math.floor(num(url.searchParams.get('limit'),50)),10,120);
        const r=await bfetch('/fapi/v1/ticker/24hr',300,10000);
        if(!r.ok) return json({ok:false,source:'binance_futures',cache:r.cache,message:r.error,coreSymbols:CORE,dynamicSymbols:[],finalSymbols:CORE,count:CORE.length,data:[],fetchedAt:new Date().toISOString()});
        const scored=r.data.map(normalizeTicker).filter(Boolean).map(scoreTicker).filter(x=>x.label!=='IGNORE').sort((a,b)=>b.scannerScore-a.scannerScore||b.quoteVolume24h-a.quoteVolume24h);
        const dynamic=scored.filter(x=>x.label==='DEEP_SCAN_PRIORITY'||x.label==='CANDIDATE').slice(0,limit).map(x=>x.symbol);
        const finalSymbols=Array.from(new Set([...CORE,...dynamic])).slice(0,limit);
        return json({ok:true,source:'binance_futures',cache:r.cache,strategy:'FULL_RAZOR_DYNAMIC_UNIVERSE',coreSymbols:CORE,dynamicSymbols:dynamic,finalSymbols,count:finalSymbols.length,data:scored.slice(0,limit),fetchedAt:new Date().toISOString()});
      }
      if (url.pathname === '/api/market/klines') {
        const symbol=(url.searchParams.get('symbol')||'BTCUSDT').toUpperCase();
        const interval=url.searchParams.get('interval')||'1m';
        const limit=clamp(Math.floor(num(url.searchParams.get('limit'),500)),1,1000);
        if(!/^[A-Z0-9]{3,20}USDT$/.test(symbol)) return json({ok:false,message:'Invalid symbol',data:[]},400);
        if(!ALLOWED_INTERVALS.has(interval)) return json({ok:false,message:'Invalid interval',data:[]},400);
        const out=await getKlines(symbol, interval, limit, url.searchParams.get('startTime'), url.searchParams.get('endTime'));
        return json({ok:out.ok,source:'binance_futures',cache:out.cache,symbol,interval,count:out.data.length,dataQuality:out.dataQuality||{ok:false,warnings:[out.error||'fetch failed']},data:out.data,message:out.error,fetchedAt:new Date().toISOString()});
      }
      if (url.pathname === '/api/engine/analyze') {
        const symbol=(url.searchParams.get('symbol')||'BTCUSDT').toUpperCase();
        const [k1,k5,btc]=await Promise.all([getKlines(symbol,'1m',180),getKlines(symbol,'5m',180),symbol==='BTCUSDT'?Promise.resolve({data:[]}):getKlines('BTCUSDT','5m',180)]);
        if(!k1.ok||!k5.ok) return json({ok:false,message:k1.error||k5.error||'Klines failed',signal:null});
        const a=analyze(symbol,k1.data,k5.data,btc.data);
        return json({...a,symbol,fetchedAt:new Date().toISOString(),dataQuality:{k1:k1.dataQuality,k5:k5.dataQuality}});
      }
      if (url.pathname === '/api/forward/recheck' && request.method === 'POST') {
        const body=await request.json(); const signal=body.signal;
        if(!signal?.symbol) return json({ok:false,message:'Missing signal'},400);
        const start=signal.lastCheckedAt?new Date(signal.lastCheckedAt).getTime()-60000:new Date(signal.createdAt).getTime();
        const k=await getKlines(signal.symbol,'1m',1000,start);
        if(!k.ok) return json({ok:false,message:k.error,signal});
        return json({...evalSignal(signal,k.data),dataQuality:k.dataQuality,fetchedAt:new Date().toISOString()});
      }
      if (url.pathname === '/api/sync/push' && request.method === 'POST') {
        if(!env.FTA_V5_SYNC) return json({ok:false,message:'Missing KV binding FTA_V5_SYNC'},500);
        const body=await request.json(); const syncKey=String(body.syncKey||'').trim();
        if(syncKey.length<8) return json({ok:false,message:'syncKey quá ngắn'},400);
        const updatedAt=new Date().toISOString(); await env.FTA_V5_SYNC.put(await keyFor(syncKey), JSON.stringify({updatedAt, backup:body.backup}));
        return json({ok:true,updatedAt,message:'KV push OK'});
      }
      if (url.pathname === '/api/sync/pull') {
        if(!env.FTA_V5_SYNC) return json({ok:false,message:'Missing KV binding FTA_V5_SYNC'},500);
        const syncKey=String(url.searchParams.get('syncKey')||'').trim();
        if(syncKey.length<8) return json({ok:false,message:'syncKey quá ngắn'},400);
        const raw=await env.FTA_V5_SYNC.get(await keyFor(syncKey));
        if(!raw) return json({ok:false,message:'Chưa có backup cho Sync Key này'},404);
        const parsed=JSON.parse(raw); return json({ok:true,updatedAt:parsed.updatedAt,backup:parsed.backup,message:'KV pull OK'});
      }
      return json({ok:false,message:'Not found',path:url.pathname},404);
    } catch(e) {
      return json({ok:false,message:e.message||'Worker error',path:url.pathname},500);
    }
  }
};

// Cloudflare Pages Functions catch-all route.
// Static index.html is served by Pages. Only /api/* is handled here.
// Non-API paths fall through to static assets.
export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (!url.pathname.startsWith('/api/')) {
    return context.next();
  }
  return app.fetch(context.request, context.env, context);
}
