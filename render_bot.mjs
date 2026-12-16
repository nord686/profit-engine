// ProfitEngine — 24/7 off-device core (Render Web Service, free plan)
// Multi-source radar: DexScreener profiles + GeckoTerminal trending/top pools + CoinPaprika movers + opportunity feeds.
import http from 'node:http';
import fs from 'node:fs';

const PORT = process.env.PORT || 3000;
const SCAN_EVERY_MS = 10 * 60 * 1000;

const DEX_PROFILES = 'https://api.dexscreener.com/token-profiles/latest/v1';
const DEX_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';
const RUG = 'https://api.rugcheck.xyz/v1/tokens/';
const GT = 'https://api.geckoterminal.com/api/v2/networks/solana/';
const CP = 'https://api.coinpaprika.com/v1/tickers?limit=250';
const ST = 'https://earn.superteam.fun/api/listings?take=100';
const GH_BOUNTY = 'https://api.github.com/search/issues?q=label%3Abounty+state%3Aopen&sort=updated&order=desc&per_page=20';
const YIELDS = 'https://yields.llama.fi/pools';
const AIRDROPS_RSS = 'https://airdrops.io/feed/';

const CFG = {
  minLiq: 10000, minVol: 25000, minMcap: 50000, maxMcap: 5000000, maxTop10: 50, minAgeMin: 15,
  // Structure gate (paper evidence 2026-12-15): insider transfer networks >15% and pool-adjusted top10 >45% underperform.
  maxInsiderNetworksPct: 15, maxTop10NonPoolPct: 45,
  // Non-meme (major/LST/infra) tier: same 1% risk budget, stricter liquidity/volume/age.
  altMinLiq: 250000, altMinVol: 5000000, altMinAgeMin: 10080,
};

const state = {
  startedAt: new Date().toISOString(),
  scans: 0, lastScanAt: null, lastError: null,
  latest: { total: 0, passed: 0, candidates: [] },
  market: { at: null, gtTrending: [], movers1h: [], movers24h: [], majors: [] },
  feeds: { at: null, superteam: [], github: [], yields: [], airdrops: [] },
};

const DANGER = /unlocked|not locked|not burned|mint authority|freeze authority|low liquidity|copycat|honeypot|transfer fee|blacklist/i;

async function jget(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

function structMetrics(rj) {
  const supplyRaw = +(rj?.token?.supply || 0);
  const nets = rj?.insiderNetworks || [];
  const insiderNetworksPct = supplyRaw > 0 ? +((nets.reduce((a, n) => a + (n.currentHolding || 0), 0) / supplyRaw) * 100).toFixed(2) : 0;
  const known = rj?.knownAccounts || {};
  const pools = new Set();
  for (const [k, v] of Object.entries(known)) {
    if (/pool|amm|vault|liquidity|market|program/i.test(`${v?.type || ''} ${v?.name || ''}`)) pools.add(k);
  }
  for (const m of (rj?.markets || [])) {
    if (m?.liquidityAAccount) pools.add(m.liquidityAAccount);
    if (m?.liquidityBAccount) pools.add(m.liquidityBAccount);
  }
  const holders = (rj?.topHolders || []).filter(h => !pools.has(h.owner) && h.owner !== '11111111111111111111111111111111');
  const top10NonPoolPct = +holders.slice(0, 10).reduce((a, h) => a + (h.pct || 0), 0).toFixed(2);
  return { insiderNetworksPct, top10NonPoolPct, totalHolders: rj?.totalHolders ?? null };
}

async function analyzeToken(address, hint = {}) {
  try {
    const d = await jget(DEX_TOKENS + address);
    const pairs = (d.pairs || []).filter(x => x.chainId === 'solana');
    if (!pairs.length) return null;
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const top = pairs[0];
    const liq = +top.liquidity?.usd || 0;
    const vol = +top.volume?.h24 || 0;
    const mcap = +top.marketCap || +top.fdv || 0;
    const price = +top.priceUsd || 0;
    const created = +top.pairCreatedAt || 0;
    const ageMin = created ? Math.round((Date.now() - created) / 60000) : -1;
    let rug = { score: null, top10: null, risks: '' };
    let stats = { insiderNetworksPct: null, top10NonPoolPct: null, totalHolders: null };
    try {
      const rj = await jget(RUG + address + '/report', 10000);
      const top10 = (rj.topHolders || []).slice(0, 10).reduce((a, x) => a + (x.pct || 0), 0);
      rug = { score: rj.score, top10: +top10.toFixed(1), risks: (rj.risks || []).map(x => x.name).join(', ') };
      stats = structMetrics(rj);
    } catch {}
    const danger = DANGER.test(rug.risks || '');
    const structPass = stats.insiderNetworksPct !== null && stats.insiderNetworksPct <= CFG.maxInsiderNetworksPct &&
      stats.top10NonPoolPct !== null && stats.top10NonPoolPct <= CFG.maxTop10NonPoolPct;
    // Wash-trade proxy (mirrors structure_analyzer.mjs, 2026-12-16): tiny avg trade over many trades,
    // or turnover >> liquidity with small tickets. Evidence: PUMPGO rug -104% and Zach -27.5% (avgTrade $6.14) both wash=true.
    const volH1 = Math.round(+top.volume?.h1 || 0);
    const n1 = +(top.txns?.h1?.buys || 0) + +(top.txns?.h1?.sells || 0);
    const avgTradeH1 = n1 > 0 ? +(volH1 / n1).toFixed(2) : null;
    const liqTurnover = liq > 0 ? +(vol / liq).toFixed(1) : null;
    const washSuspect = (avgTradeH1 !== null && n1 >= 50 && avgTradeH1 < 10) || ((liqTurnover ?? 0) > 100 && (avgTradeH1 ?? 99) < 25);
    const pass = liq >= CFG.minLiq && vol >= CFG.minVol && mcap >= CFG.minMcap && mcap <= CFG.maxMcap &&
      ageMin >= CFG.minAgeMin && rug.top10 !== null && rug.top10 <= CFG.maxTop10 && !danger && structPass && !washSuspect;
    return {
      symbol: top.baseToken?.symbol || '?', name: top.baseToken?.name || '',
      address, price, liq: Math.round(liq), vol: Math.round(vol), mcap: Math.round(mcap),
      volH1, avgTradeH1, liqTurnover, washSuspect,
      pc: { m5: +top.priceChange?.m5 || 0, h1: +top.priceChange?.h1 || 0, h6: +top.priceChange?.h6 || 0, h24: +top.priceChange?.h24 || 0 },
      ageMin, rug, ...stats, pass, assetClass: 'meme', source: hint.source || 'dexscreener_profiles',
      priority: +(Math.max(0, +top.priceChange?.h1 || 0) + 0.5 * Math.max(0, +top.priceChange?.h6 || 0)).toFixed(2),
    };
  } catch { return null; }
}

async function marketOnce(prefetchedTrending) {
  const out = { at: new Date().toISOString(), gtTrending: [], movers1h: [], movers24h: [], majors: [] };
  try {
    let gtData = prefetchedTrending;
    if (!gtData) { const gt = await jget(GT + 'trending_pools?page=1', 15000); gtData = gt.data; }
    out.gtTrending = (gtData || []).slice(0, 15).map(pool => {
      const a = pool.attributes || {};
      return {
        name: a.name, pool: a.address,
        baseAddr: (pool.relationships?.base_token?.data?.id || '').replace(/^solana_/, ''),
        price: +a.base_token_price_usd || null,
        liq: Math.round(+a.reserve_in_usd || 0), fdv: Math.round(+a.fdv_usd || 0),
        ch: { m5: +a.price_change_percentage?.m5 || 0, m15: +a.price_change_percentage?.m15 || 0, h1: +a.price_change_percentage?.h1 || 0, h6: +a.price_change_percentage?.h6 || 0, h24: +a.price_change_percentage?.h24 || 0 },
        vol: { h1: Math.round(+a.volume_usd?.h1 || 0), h24: Math.round(+a.volume_usd?.h24 || 0) },
      };
    });
  } catch (e) { out.gtError = String(e?.message || e); }
  if (!out.gtTrending.length) {
    out.gtTrending = (state.latest.candidates || []).slice(0, 15).map(c => ({
      name: c.symbol + '/USD', pool: null, baseAddr: c.address, price: c.price, liq: c.liq, fdv: c.mcap,
      ch: { m5: c.pc?.m5 || 0, m15: 0, h1: c.pc?.h1 || 0, h6: c.pc?.h6 || 0, h24: c.pc?.h24 || 0 },
      vol: { h1: c.volH1 || 0, h24: c.vol || 0 }, source: 'dexscreener_fallback',
    }));
    out.gtFallbackFromDex = out.gtTrending.length > 0;
  }
  try {
    const cp = await jget(CP, 20000);
    const rows = (Array.isArray(cp) ? cp : []).map(x => {
      const q = x?.quotes?.USD || {};
      return { symbol: x.symbol, name: x.name, rank: x.rank, price: q.price, vol24: q.volume_24h, ch1h: q.percent_change_1h, ch6h: q.percent_change_6h, ch24: q.percent_change_24h };
    }).filter(x => x.price && x.vol24 > 1e6 && !/^(USD|USDT|USDC|DAI|BUSD|FDUSD|TUSD|USDE|USDS)/i.test(x.symbol));
    out.majors = rows.filter(x => ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE'].includes(x.symbol)).map(x => ({ symbol: x.symbol, price: +(+x.price).toFixed(6), ch1h: x.ch1h, ch6h: x.ch6h, ch24: x.ch24 }));
    const slim = (x) => ({ symbol: x.symbol, price: +(+x.price).toFixed(6), ch1h: +(x.ch1h || 0).toFixed(1), ch6h: +(x.ch6h || 0).toFixed(1), ch24: +(x.ch24 || 0).toFixed(1), vol24: Math.round(x.vol24) });
    out.movers1h = [...rows].sort((a, b) => (b.ch1h || 0) - (a.ch1h || 0)).slice(0, 10).map(slim);
    out.movers24h = [...rows].sort((a, b) => (b.ch24 || 0) - (a.ch24 || 0)).slice(0, 10).map(slim);
  } catch (e) { out.cpError = String(e?.message || e); }
  state.market = out;
}

function classifyAlt(symbol, fdv) {
  const sym = String(symbol || '').toUpperCase();
  if (['SOL', 'BTC', 'ETH', 'USDC', 'USDT', 'BNB', 'XRP'].includes(sym) || fdv >= 50e6) return 'major';
  if (/SOL$/.test(sym) || /STAKED|STAKE/i.test(sym)) return 'lst';
  return 'infra';
}

async function analyzeAlt(address, hint = {}) {
  try {
    const d = await jget(DEX_TOKENS + address);
    const pairs = (d.pairs || []).filter(x => x.chainId === 'solana');
    if (!pairs.length) return null;
    pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
    const top = pairs[0];
    const liq = +top.liquidity?.usd || 0, vol = +top.volume?.h24 || 0;
    const fdv = +top.marketCap || +top.fdv || 0, price = +top.priceUsd || 0;
    const created = +top.pairCreatedAt || 0;
    const ageMin = created ? Math.round((Date.now() - created) / 60000) : -1;
    const symbol = top.baseToken?.symbol || '?';
    const assetClass = classifyAlt(symbol, fdv);
    if (liq < CFG.altMinLiq || vol < CFG.altMinVol || ageMin < CFG.altMinAgeMin || price <= 0) return null;
    let rug = { score: null, top10: null, risks: '' };
    let stats = { insiderNetworksPct: null, top10NonPoolPct: null, totalHolders: null };
    try {
      const rj = await jget(RUG + address + '/report', 10000);
      const top10 = (rj.topHolders || []).slice(0, 10).reduce((a, x) => a + (x.pct || 0), 0);
      rug = { score: rj.score, top10: +top10.toFixed(1), risks: (rj.risks || []).map(x => x.name).join(', ') };
      stats = structMetrics(rj);
    } catch {}
    if (DANGER.test(rug.risks || '')) return null;
    if (assetClass !== 'major' && stats.insiderNetworksPct !== null && stats.insiderNetworksPct > CFG.maxInsiderNetworksPct) return null;
    if (assetClass !== 'major' && stats.top10NonPoolPct !== null && stats.top10NonPoolPct > CFG.maxTop10NonPoolPct) return null;
    return {
      symbol, name: top.baseToken?.name || '', address, price, liq: Math.round(liq), vol: Math.round(vol),
      mcap: Math.round(fdv), ageMin, rug, ...stats, pass: true, assetClass, source: hint.source || 'geckoterminal_top_pools',
      pc: { m5: +top.priceChange?.m5 || 0, h1: +top.priceChange?.h1 || 0, h6: +top.priceChange?.h6 || 0, h24: +top.priceChange?.h24 || 0 },
      priority: +(Math.max(0, +top.priceChange?.h1 || 0) + 0.5 * Math.max(0, +top.priceChange?.h6 || 0)).toFixed(2),
    };
  } catch { return null; }
}

// Off-device opportunity feeds for ProfitEngine (public sources, no auth).
async function feedOnce() {
  const out = { at: new Date().toISOString(), superteam: [], github: [], yields: [], airdrops: [] };
  try {
    const st = await jget(ST, 15000);
    const now = Date.now();
    out.superteam = (Array.isArray(st) ? st : [])
      .filter(x => x && x.status === 'OPEN' && x.deadline && Date.parse(x.deadline) > now)
      .map(x => ({ id: x.id, title: x.title, type: x.type, reward: x.rewardAmount, token: x.token, deadline: x.deadline, slug: x.slug, url: 'https://earn.superteam.fun/listing/' + x.slug }))
      .sort((a, b) => (b.reward || 0) - (a.reward || 0));
  } catch (e) { out.superteamError = String(e?.message || e); }
  try {
    const gh = await jget(GH_BOUNTY, 15000);
    out.github = (gh.items || []).map(x => ({
      title: x.title, url: x.html_url, repo: (x.repository_url || '').split('/repos/')[1],
      labels: (x.labels || []).map(l => l.name), comments: x.comments, updated: x.updated_at,
    }));
  } catch (e) { out.githubError = String(e?.message || e); }
  try {
    const yl = await jget(YIELDS, 45000);
    out.yields = (yl.data || [])
      .filter(p => p.stablecoin && p.tvlUsd >= 1e6 && p.apy >= 4 && p.apy <= 40 && p.apyMean30d > 0)
      .sort((a, b) => (b.apy || 0) - (a.apy || 0)).slice(0, 10)
      .map(p => ({ project: p.project, chain: p.chain, symbol: p.symbol, apy: +(+p.apy).toFixed(2), apyMean30d: +(+p.apyMean30d).toFixed(2), tvlUsd: Math.round(p.tvlUsd) }));
  } catch (e) { out.yieldsError = String(e?.message || e); }
  try {
    const r = await fetch(AIRDROPS_RSS, { headers: { accept: 'application/rss+xml,text/xml,*/*' }, signal: AbortSignal.timeout(15000) });
    const txt = await r.text();
    out.airdrops = [...txt.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 15).map(m => {
      const b = m[1];
      const g = (re) => { const x = b.match(re); return x ? x[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
      return { title: g(/<title>([\s\S]*?)<\/title>/), link: g(/<link>([\s\S]*?)<\/link>/), date: g(/<pubDate>([\s\S]*?)<\/pubDate>/) };
    });
  } catch (e) { out.airdropsError = String(e?.message || e); }
  state.feeds = out;
}

async function scanOnce() {
  const candidates = [];
  let gtTrendingData = null;
  try {
    const seen = new Set();
    const profiles = ((await jget(DEX_PROFILES)) || []).filter(p => p.chainId === 'solana').slice(0, 25);
    for (const p of profiles) {
      if (seen.has(p.tokenAddress)) continue;
      seen.add(p.tokenAddress);
      const c = await analyzeToken(p.tokenAddress, { source: 'dexscreener_profiles' });
      if (c) candidates.push(c);
    }
    try {
      const gt = await jget(GT + 'trending_pools?page=1', 15000);
      gtTrendingData = gt.data || [];
      for (const pool of gtTrendingData.slice(0, 20)) {
        const addr = (pool?.relationships?.base_token?.data?.id || '').replace(/^solana_/, '');
        if (!addr || seen.has(addr)) continue;
        seen.add(addr);
        const c = await analyzeToken(addr, { source: 'geckoterminal_trending' });
        if (c) candidates.push(c);
      }
    } catch {}
    try {
      const top = await jget(GT + 'pools?page=1&sort=h24_volume_usd_desc', 15000);
      for (const pool of (top.data || []).slice(0, 20)) {
        const addr = (pool?.relationships?.base_token?.data?.id || '').replace(/^solana_/, '');
        if (!addr || seen.has(addr)) continue;
        seen.add(addr);
        const c = await analyzeAlt(addr, { source: 'geckoterminal_top_pools' });
        if (c) candidates.push(c);
      }
    } catch {}
    state.scans++;
    state.lastScanAt = new Date().toISOString();
    state.latest = {
      total: candidates.length,
      passed: candidates.filter(c => c.pass).length,
      candidates: candidates.sort((a, b) => (b.pass - a.pass) || (b.vol - a.vol)).slice(0, 25),
    };
    state.lastError = null;
  } catch (e) {
    state.lastError = String(e?.message || e);
  }
  try { await marketOnce(gtTrendingData); } catch {}
  feedOnce().catch(() => {});
}

const USD_STABLES = new Set(['USDC', 'USDT', 'USD', 'USDS', 'USD1', 'FDUSD', 'DAI', 'PYUSD', 'TUSD']);
const SOL_QUOTES = new Set(['SOL', 'WSOL']);
const SOL_MINT_ADDR = 'So11111111111111111111111111111111111111112';
function quoteRank(x) {
  const sym = String(x.quoteToken?.symbol || '').toUpperCase();
  const qa = x.quoteToken?.address;
  if (USD_STABLES.has(sym)) return 3;
  if (SOL_QUOTES.has(sym) || qa === SOL_MINT_ADDR) return 2;
  return 1;
}
function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  if (!a.length) return 0;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
async function prices(addrs) {
  const out = {};
  if (!addrs.length) return out;
  try {
    const j = await jget(DEX_TOKENS + addrs.slice(0, 30).join(','));
    const byBase = {};
    for (const x of (j.pairs || [])) {
      if (x.chainId !== 'solana') continue;
      const a = x.baseToken?.address;
      if (!a) continue;
      const price = +x.priceUsd || 0, l = +x.liquidity?.usd || 0;
      if (!(price > 0) || !(l > 0)) continue;
      (byBase[a] = byBase[a] || []).push({ price, liq: l, vol: +x.volume?.h24 || 0, qr: quoteRank(x) });
    }
    for (const a of addrs) {
      const cands = byBase[a];
      if (!cands || !cands.length) { out[a] = null; continue; }
      // Prefer USD-stable-quote pairs (SOL-quote next); prevents a thin exotic-quote pool
      // (e.g. TWO/MM with $23M headline liq and bogus priceUsd) from winning by liquidity.
      const maxQr = Math.max(...cands.map(c => c.qr));
      const pool = cands.filter(c => c.qr === maxQr);
      const med = median(pool.map(c => c.price));
      pool.sort((x, y) => y.liq - x.liq);
      let pick = pool[0];
      if (pool.length >= 2 && med > 0 && (pick.price > med * 3 || pick.price < med / 3)) {
        const sane = pool.filter(c => c.price <= med * 3 && c.price >= med / 3);
        if (sane.length) pick = sane[0];
      }
      out[a] = { price: pick.price, liq: Math.round(pick.liq), vol: Math.round(pick.vol) };
    }
  } catch (e) { out._error = String(e?.message || e); }
  return out;
}

async function cgProbe() {
  const out = {};
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/ping', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    out.ping = { status: r.status, body: (await r.text()).slice(0, 120) };
  } catch (e) { out.ping = { error: String(e?.message || e) }; }
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
    out.simple = { status: r.status, body: (await r.text()).slice(0, 160) };
  } catch (e) { out.simple = { error: String(e?.message || e) }; }
  try {
    const r = await fetch('https://api.coingecko.com/api/v3/coins/solana/contract/DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    const t = await r.text();
    out.contract = { status: r.status, body: t.slice(0, 220) };
  } catch (e) { out.contract = { error: String(e?.message || e) }; }
  return out;
}


// ===================== CoinGecko Risk Desk (Long Tail hackathon, Trading & Financial Markets) =====================
const CG = 'https://api.coingecko.com/api/v3';
const CG_VIA = 'https://r.jina.ai/';
const CG_CACHE = new Map();
const CG_TTL_MS = 120000;
const SOL_RPC_URL = 'https://api.mainnet-beta.solana.com';
const SOL_RPC_HELIUS = () => process.env.HELIUS_API_KEY ? 'https://mainnet.helius-rpc.com/?api-key=' + encodeURIComponent(process.env.HELIUS_API_KEY) : null;
const sleepMs = (ms) => new Promise(r => setTimeout(r, ms));

async function cgJson(url, headers = {}, ms = 14000) {
  const r = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(ms) });
  const txt = await r.text();
  if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
  return JSON.parse(txt);
}

async function cgViaJina(url) {
  const r = await fetch(CG_VIA + url, { headers: { accept: 'text/plain' }, signal: AbortSignal.timeout(32000) });
  const txt = await r.text();
  if (!r.ok) { const e = new Error('via HTTP ' + r.status); e.status = r.status; throw e; }
  let out = txt;
  const mi = out.indexOf('Markdown Content:');
  if (mi >= 0) out = out.slice(mi + 'Markdown Content:'.length);
  out = out.trim();
  if (out.startsWith('```')) out = out.replace(/^```[a-z]*\n?/, '').replace(/```\s*$/, '').trim();
  return JSON.parse(out);
}

async function cgGet(path, { ttl = CG_TTL_MS } = {}) {
  const hit = CG_CACHE.get(path);
  if (hit && Date.now() - hit.t < ttl) return { data: hit.data, meta: { ...hit.meta, cached: true, cachedAt: new Date(hit.t).toISOString() } };
  const hdr = {};
  let base = CG;
  if (process.env.COINGECKO_API_KEY) hdr['x-cg-demo-api-key'] = process.env.COINGECKO_API_KEY;
  if (process.env.COINGECKO_PRO_API_KEY) { hdr['x-cg-pro-api-key'] = process.env.COINGECKO_PRO_API_KEY; base = 'https://pro-api.coingecko.com/api/v3'; }
  const srcUrl = base + path;
  let lastErr = null;
  for (let i = 0; i < 2; i++) {
    try {
      const data = await cgJson(srcUrl, hdr, 13000);
      const meta = { api: 'CoinGecko REST API v3', url: srcUrl, via: 'direct', fetchedAt: new Date().toISOString() };
      CG_CACHE.set(path, { t: Date.now(), data, meta });
      return { data, meta };
    } catch (e) {
      lastErr = e;
      if (e.status === 404) throw e;
      if (!e.status || e.status === 429 || e.status >= 500) { await sleepMs(450); continue; }
      break;
    }
  }
  try {
    const data = await cgViaJina(srcUrl);
    const meta = { api: 'CoinGecko REST API v3', url: srcUrl, via: 'r.jina.ai pass-through (api.coingecko.com returned ' + (lastErr?.status || lastErr?.message || 'error') + ' from this shared cloud IP)', fetchedAt: new Date().toISOString() };
    CG_CACHE.set(path, { t: Date.now(), data, meta });
    return { data, meta };
  } catch (e) {
    const err = new Error('CoinGecko API unavailable');
    err.code = 'cg_unavailable';
    err.detail = (lastErr?.status || lastErr?.message || '') + ' / ' + (e?.status || e?.message || '');
    throw err;
  }
}

async function solRpc(method, params) {
  const helius = SOL_RPC_HELIUS();
  const endpoints = helius ? [helius, SOL_RPC_URL] : [SOL_RPC_URL];
  let lastErr = null;
  for (const url of endpoints) {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(12000) });
        const d = await r.json();
        if (d.error) throw new Error(d.error.message || 'rpc error');
        return d.result;
      } catch (e) { lastErr = e; await sleepMs(400); }
    }
  }
  throw lastErr || new Error('rpc failed');
}

async function solMintInfo(mint) {
  const ai = await solRpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }]);
  const info = ai?.value?.data?.parsed?.info;
  if (!info) return null;
  const decimals = +info.decimals || 0;
  return {
    mint, program: ai.value.data.program || 'spl-token', decimals,
    supplyUi: +info.supply / 10 ** decimals,
    mintAuthority: info.mintAuthority || null,
    freezeAuthority: info.freezeAuthority || null,
    isInitialized: !!info.isInitialized,
    slot: ai?.context?.slot ?? null,
    explorer: 'https://solscan.io/token/' + mint,
  };
}

function resampleHourly(prices) {
  const byHour = new Map();
  for (const p of prices || []) {
    if (!Array.isArray(p) || !(p[1] > 0)) continue;
    const h = Math.floor(p[0] / 3600000);
    byHour.set(h, p[1]);
  }
  return [...byHour.entries()].sort((a, b) => a[0] - b[0]).map(([h, v]) => [h * 3600000, v]);
}

function dailyVolPct(prices) {
  if (!prices || prices.length < 24) return null;
  const rets = [];
  for (let i = 1; i < prices.length; i++) { const a = prices[i - 1][1], b = prices[i][1]; if (a > 0 && b > 0) rets.push(Math.log(b / a)); }
  if (rets.length < 12) return null;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1);
  return +(Math.sqrt(variance) * Math.sqrt(24) * 100).toFixed(2);
}

function replayPlan(prices, stopPct, tpPct) {
  if (!prices || prices.length < 48) return { available: false, note: 'Less than 48 hourly points of CoinGecko history — replay skipped.' };
  const step = 24, horizon = 72, out = [];
  for (let i = 0; i + horizon < prices.length; i += step) {
    const e = prices[i][1], s = e * (1 - stopPct / 100), t = e * (1 + tpPct / 100);
    let o = null;
    for (let j = i + 1; j <= i + horizon; j++) {
      const p = prices[j][1];
      if (p <= s) { o = { outcome: 'stop', r: -1 }; break; }
      if (p >= t) { o = { outcome: 'target', r: +(tpPct / stopPct).toFixed(2) }; break; }
    }
    if (!o) o = { outcome: 'open', r: +(((prices[i + horizon][1] / e) - 1) / (stopPct / 100)).toFixed(2) };
    out.push(o);
  }
  if (!out.length) return { available: false, note: 'Not enough history for a 72h forward window.' };
  const targets = out.filter(x => x.outcome === 'target').length;
  const stops = out.filter(x => x.outcome === 'stop').length;
  const opens = out.filter(x => x.outcome === 'open').length;
  const totalR = +out.reduce((a, x) => a + x.r, 0).toFixed(2);
  const resolved = targets + stops;
  return {
    available: true, entries: out.length, targets, stops, opens,
    winRatePct: resolved ? +(targets / resolved * 100).toFixed(1) : null,
    avgR: +(totalR / out.length).toFixed(2), totalR,
    buyHold7dPct: +((prices[prices.length - 1][1] / prices[0][1] - 1) * 100).toFixed(2),
    horizonHours: horizon, stepHours: step,
    note: 'Blind rule: open at every 24h close in the 7-day CoinGecko hourly series, exit at first +target / −stop within 72h (hourly closes, no intrabar high/low, fees excluded). Tiny sample — a sanity check, not a backtest.',
  };
}

function num(x, d = 2) { return typeof x === 'number' && isFinite(x) ? +x.toFixed(d) : null; }

async function buildPlan(u) {
  const mintRaw = (u.searchParams.get('mint') || '').trim();
  const idParam = (u.searchParams.get('id') || '').trim();
  const bankroll = Math.min(1e6, Math.max(10, +(u.searchParams.get('bankroll') || 1000)));
  const riskPct = Math.min(5, Math.max(0.1, +(u.searchParams.get('riskPct') || 1)));
  if (!mintRaw) return { ok: false, code: 'bad_input', message: 'Pass ?mint=<Solana mint address> (or ?id=<CoinGecko id>, e.g. bonk).' };
  const isMint = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mintRaw);
  const mint = isMint ? mintRaw : null;
  const cgIdParam = idParam || (!isMint ? mintRaw : null);

  const contractQuery = '?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false';
  const coinPromise = (mint
    ? cgGet(`/coins/solana/contract/${mint}${contractQuery}`)
    : cgGet(`/coins/${encodeURIComponent(cgIdParam)}${contractQuery}`));
  const [coinRes, dex, onchain] = await Promise.all([
    coinPromise.catch(e => ({ error: e })),
    mint ? analyzeToken(mint, { source: 'risk_desk' }).catch(() => null) : Promise.resolve(null),
    mint ? solMintInfo(mint).catch(e => ({ error: String(e?.message || e) })) : Promise.resolve(null),
  ]);
  if (coinRes.error) {
    const e = coinRes.error;
    if (e.status === 404) return { ok: false, code: 'not_indexed', message: 'CoinGecko has not indexed this token yet. The Risk Desk refuses to size a position without CoinGecko market data.', onchain: onchain && !onchain.error ? onchain : null };
    return { ok: false, code: e.code || 'cg_error', message: 'CoinGecko API unavailable right now (' + (e.detail || e.message || '') + '). Try again in a minute.', onchain: onchain && !onchain.error ? onchain : null };
  }
  const coin = coinRes.data;
  const md = coin?.market_data || {};
  const id = coin?.id || cgIdParam;
  if (!coin || !coin.id) {
    return { ok: false, code: 'not_indexed', message: 'CoinGecko returned no token record for this address — it is not indexed yet. The Risk Desk refuses to size a position without CoinGecko market data.', onchain: onchain && !onchain.error ? onchain : null };
  }
  if (!md.current_price || !(md.current_price.usd > 0)) {
    return { ok: false, code: 'no_market_data', message: 'CoinGecko has no market price for this token yet. No plan without a price.', onchain: onchain && !onchain.error ? onchain : null };
  }
  const historyPromise = id ? cgGet(`/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=7`, { ttl: 300000 }).catch(e => ({ error: e })) : Promise.resolve({ error: new Error('no id') });
  const trendPromise = cgGet('/search/trending', { ttl: 300000 }).catch(() => null);
  const [histRes, trendRes] = await Promise.all([historyPromise, trendPromise]);

  const pricesRaw = histRes?.data?.prices || [];
  const prices = resampleHourly(pricesRaw);
  const sigmaDailyPct = dailyVolPct(prices);
  const stopPct = sigmaDailyPct == null ? 15 : Math.min(30, Math.max(8, Math.round(2.2 * sigmaDailyPct)));
  const tpPct = +(stopPct * 1.5).toFixed(1);

  const price = num(md.current_price?.usd, 10) ?? 0;
  const ch24 = num(md.price_change_percentage_24h, 2);
  const ch7 = num(md.price_change_percentage_7d, 2);
  const ch30 = num(md.price_change_percentage_30d, 2);
  const mcap = num(md.market_cap?.usd, 0);
  const fdv = num(md.fully_diluted_valuation?.usd, 0);
  const vol24 = num(md.total_volume?.usd, 0);
  const ath = num(md.ath?.usd, 10);
  const athChg = num(md.ath_change_percentage?.usd, 1);
  const circ = num(md.circulating_supply, 0);
  const totalSup = num(md.total_supply, 0);
  const turnover = mcap && vol24 ? +(vol24 / mcap).toFixed(3) : null;

  const flags = [];
  const addFlag = (severity, code, message) => flags.push({ severity, code, message });
  const dexLiq = dex?.liq || 0;
  const dexVol = dex?.vol || 0;
  const rugRisks = dex?.rug?.risks || '';
  const rugScore = dex?.rug?.score ?? null;
  const top10np = dex?.top10NonPoolPct ?? null;
  const insider = dex?.insiderNetworksPct ?? null;
  if (!dex || dexLiq < 25000) addFlag('hard', 'liquidity', 'DEX liquidity below $25,000 (or no pair found) — not enough depth to exit a position safely.');
  if (rugRisks && DANGER.test(rugRisks)) addFlag('hard', 'rugcheck_flag', 'RugCheck danger string: ' + rugRisks);
  if (top10np != null && top10np > 45) addFlag('hard', 'top10', 'Top-10 non-pool holders own ' + top10np + '% (>45% limit).');
  if (insider != null && insider > 15) addFlag('hard', 'insider_networks', 'Insider transfer networks hold ' + insider + '% (>15% limit).');
  if (top10np == null && dex) addFlag('soft', 'top10_unknown', 'Top-10 holder concentration unavailable — treat size as speculative.');
  if (onchain && onchain.mintAuthority) addFlag('soft', 'mint_authority', 'Mint authority is still active (' + String(onchain.mintAuthority).slice(0, 12) + '…) — supply can inflate.');
  if (onchain && onchain.freezeAuthority) addFlag('soft', 'freeze_authority', 'Freeze authority is still active — transfers can be frozen.');
  if (rugScore != null && rugScore > 100) addFlag('soft', 'rug_score', 'RugCheck score ' + rugScore + ' is elevated.');
  if (athChg != null && athChg < -80) addFlag('soft', 'ath_drawdown', (athChg).toFixed(1) + '% from all-time high — falling-knife regime.');
  if (turnover != null && turnover < 0.05) addFlag('soft', 'turnover', '24h volume / market cap is ' + (turnover * 100).toFixed(1) + '% — thin turnover.');
  if (sigmaDailyPct != null && sigmaDailyPct > 25) addFlag('soft', 'volatility', 'Daily volatility ' + sigmaDailyPct + '% — stop capped at 30%.');
  if (histRes?.error || !prices.length) addFlag('soft', 'history', '7-day hourly price history unavailable — volatility fallback stop 15% used.');

  const riskBudget = +(bankroll * riskPct / 100).toFixed(2);
  const rawPosition = +(riskBudget / (stopPct / 100)).toFixed(2);
  const capLiq = +(dexLiq * 0.05).toFixed(2);
  const capBank = +(bankroll * 0.25).toFixed(2);
  let position = Math.min(rawPosition, capLiq, capBank);
  let binding = 'risk budget (' + riskPct + '% of bankroll)';
  if (capLiq <= position && capLiq < rawPosition) binding = '5% of DEX liquidity cap';
  if (capBank <= position && capBank < rawPosition && capBank <= capLiq) binding = '25% of bankroll single-position cap';
  position = +Math.max(0, position).toFixed(2);
  const slippagePct = dexLiq > 0 ? +(2 * (position / (dexLiq + position)) * 100).toFixed(3) : null;
  const feePct = 2.0;
  const totalCostPct = slippagePct == null ? null : +(feePct + slippagePct).toFixed(3);
  const totalCostUsd = totalCostPct == null ? null : +(position * totalCostPct / 100).toFixed(2);
  if (totalCostPct != null && totalCostPct > 5) addFlag('hard', 'costs', 'Round-trip cost ' + totalCostPct + '% (fee+slippage proxy) eats too much of the expected move.');
  if (totalCostPct != null && totalCostPct > 3.5 && totalCostPct <= 5) addFlag('soft', 'costs_high', 'Round-trip cost ' + totalCostPct + '% is high.');

  const hard = flags.some(f => f.severity === 'hard');
  const decision = hard ? 'NO_TRADE' : 'SIZEABLE';
  const planOut = {
    decision,
    reason: hard ? flags.filter(f => f.severity === 'hard').map(f => f.message).join(' ') : 'Passed hard gates; sized to a ' + riskPct + '% risk budget.',
    entryUsd: price || null,
    stopPct, stopUsd: price ? +(price * (1 - stopPct / 100)).toFixed(10) : null,
    targetPct: tpPct, targetUsd: price ? +(price * (1 + tpPct / 100)).toFixed(10) : null,
    riskBudgetUsd: riskBudget, rawPositionUsd: rawPosition,
    positionUsd: decision === 'NO_TRADE' ? 0 : position,
    maxLossUsd: decision === 'NO_TRADE' ? 0 : +(position * stopPct / 100).toFixed(2),
    maxGainUsd: decision === 'NO_TRADE' ? 0 : +(position * tpPct / 100).toFixed(2),
    feeRoundTripPct: feePct, slippageRoundTripPct: slippagePct, totalCostPct, totalCostUsd,
    riskReward: +(tpPct / stopPct).toFixed(2),
    bindingConstraint: binding,
    assumptions: '1% DEX fee per side (2% round trip) + linear slippage proxy 2 × size / (liquidity + size). Intrabar fills not modelled. Paper plan, not an order.',
  };
  const replay = replayPlan(prices, stopPct, tpPct);

  const trending = Array.isArray(trendRes?.data?.coins) ? trendRes.data.coins.map(c => c?.item?.id).filter(Boolean) : [];
  const isTrending = id && trending.includes(id);
  const sources = [
    coinRes.meta && { label: 'CoinGecko — token market data', url: coinRes.meta.url, via: coinRes.meta.via, cached: !!coinRes.meta.cached },
    histRes?.meta && { label: 'CoinGecko — 7-day hourly prices', url: histRes.meta.url, via: histRes.meta.via, cached: !!histRes.meta.cached },
    trendRes?.meta && isTrending && { label: 'CoinGecko — trending (token is trending)', url: trendRes.meta.url, via: trendRes.meta.via },
    mint && { label: 'Solana RPC — getAccountInfo (jsonParsed)', url: process.env.HELIUS_API_KEY ? 'https://mainnet.helius-rpc.com' : SOL_RPC_URL, via: process.env.HELIUS_API_KEY ? 'helius' : 'public', note: 'mint authority, freeze authority, supply, decimals; Helius primary with public fallback when HELIUS_API_KEY is set' },
    mint && { label: 'Solscan — token page', url: 'https://solscan.io/token/' + mint },
    dex && { label: 'DexScreener — pairs/liquidity', url: 'https://api.dexscreener.com/latest/dex/tokens/' + mint },
    dex && { label: 'RugCheck — structure report', url: 'https://api.rugcheck.xyz/v1/tokens/' + mint + '/report' },
    { label: 'CoinGecko API attribution', url: 'https://www.coingecko.com/en/api' },
  ].filter(Boolean);

  return {
    ok: true, generatedAt: new Date().toISOString(),
    track: 'Long Tail — Trading & Financial Markets (CoinGecko API × Superteam)',
    input: { mint: mint || null, coingeckoId: id || null, bankrollUsd: bankroll, riskPct },
    token: { name: coin?.name || null, symbol: coin?.symbol || null, coinGeckoId: id || null, mint: mint || (coin?.platforms?.solana || null), categories: (coin?.categories || []).filter(Boolean).slice(0, 6), image: coin?.image?.small || null },
    market: {
      priceUsd: price || null, change24hPct: ch24, change7dPct: ch7, change30dPct: ch30,
      marketCapUsd: mcap, fdvUsd: fdv, volume24hUsd: vol24, turnover,
      athUsd: ath, athDrawdownPct: athChg, circulatingSupply: circ, totalSupply: totalSup,
      rank: coin?.market_cap_rank ?? null, lastUpdated: coin?.last_updated || null, isTrending,
      source: coinRes.meta,
    },
    history: { pointsHourly: prices.length, from: prices[0] ? new Date(prices[0][0]).toISOString() : null, to: prices[prices.length - 1] ? new Date(prices[prices.length - 1][0]).toISOString() : null, sigmaDailyPct, source: histRes?.meta || null },
    onchain: onchain && !onchain.error ? { ...onchain, source: 'Solana mainnet JSON-RPC · getAccountInfo (jsonParsed)' } : { error: onchain?.error || 'not fetched', source: 'Solana mainnet JSON-RPC' },
    dex: dex ? { liquidityUsd: dex.liq, volume24hUsd: dex.vol, mcapUsd: dex.mcap, ageMin: dex.ageMin, rugScore, rugRisks, top10NonPoolPct: top10np, insiderNetworksPct: insider, totalHolders: dex.totalHolders, source: 'DexScreener pairs + RugCheck structure report' } : null,
    risk: { volatilityDailyPct: sigmaDailyPct, flags },
    plan: planOut,
    replay,
    sources,
    attribution: 'Market data powered by CoinGecko API (api.coingecko.com). On-chain data via Solana mainnet JSON-RPC; DexScreener/RugCheck are supplementary context. Not financial advice. Paper plan only — no orders are placed.',
  };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/slides' || u.pathname === '/slides/') {
    try {
      const html = fs.readFileSync(new URL('./docs/slides.html', import.meta.url), 'utf8');
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(html);
    } catch (e) { res.statusCode = 500; return res.end('slides missing'); }
  }
  if (u.pathname === '/desk' || u.pathname === '/desk/') {
    try {
      let html = fs.readFileSync(new URL('./docs/desk.html', import.meta.url), 'utf8');
      const pre = (u.searchParams.get('preload') || '').trim();
      if (pre) {
        try {
          const out = await buildPlan(new URL('http://x/plan?mint=' + encodeURIComponent(pre)));
          if (out && out.ok) {
            const safe = JSON.stringify(out).replace(/</g, '\\u003c');
            html = html.replace('<script>\nconst API', '<script>window.__PLAN__=' + safe + ';</script>\n<script>\nconst API');
          }
        } catch (e) { /* fall back to live fetch */ }
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(html);
    } catch (e) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: 'desk.html missing' })); }
  }
  if (u.pathname === '/plan') {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('cache-control', 'no-store');
    try {
      const out = await buildPlan(u);
      res.statusCode = out && out.ok ? 200 : (out && out.code === 'not_indexed' ? 404 : 503);
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.statusCode = 500;
      return res.end(JSON.stringify({ ok: false, code: 'internal', message: String(e?.message || e) }));
    }
  }
  if (req.method === 'OPTIONS') { res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-methods', 'GET,OPTIONS'); return res.end(); }
  if (u.pathname === '/health') return res.end(JSON.stringify({ ok: true, scans: state.scans, lastScanAt: state.lastScanAt }));
  if (u.pathname === '/cgtest') { res.setHeader('access-control-allow-origin','*'); return res.end(JSON.stringify(await cgProbe())); }
  if (u.pathname === '/latest') return res.end(JSON.stringify(state));
  if (u.pathname === '/market') return res.end(JSON.stringify(state.market));
  if (u.pathname === '/feeds' || u.pathname === '/opps') return res.end(JSON.stringify(state.feeds));
  if (u.pathname === '/scan') { await scanOnce(); return res.end(JSON.stringify(state)); }
  if (u.pathname === '/prices') {
    const addrs = (u.searchParams.get('addrs') || '').split(',').map(s => s.trim()).filter(Boolean);
    return res.end(JSON.stringify(await prices(addrs)));
  }
  res.end(JSON.stringify({ service: 'profit-engine', ok: true, scans: state.scans, lastScanAt: state.lastScanAt }));
});

server.listen(PORT, () => {
  console.log('profit-engine listening on', PORT);
  scanOnce().catch(() => {});
  feedOnce().catch(() => {});
  const loop = async () => { try { await scanOnce(); } catch {} setTimeout(loop, SCAN_EVERY_MS); };
  setTimeout(loop, SCAN_EVERY_MS);
});
