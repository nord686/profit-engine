// ProfitEngine — 24/7 off-device core (Render Web Service, free plan)
// Node 18+ (global fetch). No dependencies. No secrets stored here.
import http from 'node:http';

const PORT = process.env.PORT || 3000;
const SCAN_EVERY_MS = 10 * 60 * 1000;

const DEX_PROFILES = 'https://api.dexscreener.com/token-profiles/latest/v1';
const DEX_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';
const RUG = 'https://api.rugcheck.xyz/v1/tokens/';

const CFG = {
  minLiq: 10000,
  minVol: 25000,
  minMcap: 50000,
  maxMcap: 5000000,
  maxTop10: 50,
  minAgeMin: 15,
};

const state = {
  startedAt: new Date().toISOString(),
  scans: 0,
  lastScanAt: null,
  lastError: null,
  latest: { total: 0, passed: 0, candidates: [] },
};

const DANGER = /unlocked|not locked|not burned|mint authority|freeze authority|low liquidity|copycat|honeypot|transfer fee|blacklist/i;

async function jget(url, ms = 12000) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function scanOnce() {
  const candidates = [];
  try {
    const profiles = ((await jget(DEX_PROFILES)) || []).filter(p => p.chainId === 'solana').slice(0, 25);
    for (const p of profiles) {
      try {
        const d = await jget(DEX_TOKENS + p.tokenAddress);
        const pairs = (d.pairs || []).filter(x => x.chainId === 'solana');
        if (!pairs.length) continue;
        pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
        const top = pairs[0];
        const liq = +top.liquidity?.usd || 0;
        const vol = +top.volume?.h24 || 0;
        const mcap = +top.marketCap || +top.fdv || 0;
        const price = +top.priceUsd || 0;
        const created = +top.pairCreatedAt || 0;
        const ageMin = created ? Math.round((Date.now() - created) / 60000) : -1;
        let rug = { score: null, top10: null, risks: '' };
        try {
          const rj = await jget(RUG + p.tokenAddress + '/report', 10000);
          const top10 = (rj.topHolders || []).slice(0, 10).reduce((a, x) => a + (x.pct || 0), 0);
          rug = { score: rj.score, top10: +top10.toFixed(1), risks: (rj.risks || []).map(x => x.name).join(', ') };
        } catch {}
        const danger = DANGER.test(rug.risks || '');
        const pass = liq >= CFG.minLiq && vol >= CFG.minVol && mcap >= CFG.minMcap && mcap <= CFG.maxMcap &&
          ageMin >= CFG.minAgeMin && rug.top10 !== null && rug.top10 <= CFG.maxTop10 && !danger;
        candidates.push({
          symbol: top.baseToken?.symbol || '?',
          name: top.baseToken?.name || '',
          address: p.tokenAddress,
          price, liq: Math.round(liq), vol: Math.round(vol), mcap: Math.round(mcap),
          ageMin, rug, pass,
        });
      } catch {}
    }
    state.scans++;
    state.lastScanAt = new Date().toISOString();
    state.latest = {
      total: candidates.length,
      passed: candidates.filter(c => c.pass).length,
      candidates: candidates.sort((a, b) => (b.pass - a.pass) || (b.vol - a.vol)).slice(0, 20),
    };
    state.lastError = null;
  } catch (e) {
    state.lastError = String(e?.message || e);
  }
}

// Current prices for a watchlist (open paper positions).
async function prices(addrs) {
  const out = {};
  if (!addrs.length) return out;
  try {
    const j = await jget(DEX_TOKENS + addrs.slice(0, 30).join(','));
    const best = {};
    for (const x of (j.pairs || [])) {
      if (x.chainId !== 'solana') continue;
      const a = x.baseToken?.address;
      if (!a) continue;
      const l = +x.liquidity?.usd || 0;
      if (!best[a] || l > best[a].liq) best[a] = { price: +x.priceUsd || 0, liq: Math.round(l), vol: Math.round(+x.volume?.h24 || 0) };
    }
    for (const a of addrs) out[a] = best[a] || null;
  } catch (e) {
    out._error = String(e?.message || e);
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/health') return res.end(JSON.stringify({ ok: true, scans: state.scans, lastScanAt: state.lastScanAt }));
  if (u.pathname === '/latest') return res.end(JSON.stringify(state));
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
  // next scan 10 min after previous one finishes
  const loop = async () => { try { await scanOnce(); } catch {} setTimeout(loop, SCAN_EVERY_MS); };
  setTimeout(loop, SCAN_EVERY_MS);
});
