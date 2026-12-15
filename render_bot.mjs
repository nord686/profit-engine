// ProfitEngine — 24/7 off-device core (Render Web Service, free plan)
// Multi-source radar: DexScreener profiles + GeckoTerminal trending/top pools + CoinPaprika movers + opportunity feeds.
import http from 'node:http';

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
    const pass = liq >= CFG.minLiq && vol >= CFG.minVol && mcap >= CFG.minMcap && mcap <= CFG.maxMcap &&
      ageMin >= CFG.minAgeMin && rug.top10 !== null && rug.top10 <= CFG.maxTop10 && !danger && structPass;
    return {
      symbol: top.baseToken?.symbol || '?', name: top.baseToken?.name || '',
      address, price, liq: Math.round(liq), vol: Math.round(vol), mcap: Math.round(mcap),
      volH1: Math.round(+top.volume?.h1 || 0),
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

const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const u = new URL(req.url, 'http://x');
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
