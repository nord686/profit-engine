// ProfitEngine — 24/7 opportunity monitor (Render Web Service, free plan)
// Node 18+ (global fetch). No dependencies.
import http from 'node:http';

const PORT = process.env.PORT || 3000;
const SCAN_INTERVAL_MS = 10 * 60 * 1000;

const DEX_PROFILES = 'https://api.dexscreener.com/token-profiles/latest/v1';
const DEX_TOKENS = 'https://api.dexscreener.com/latest/dex/tokens/';
const RUG = 'https://api.rugcheck.xyz/v1/tokens/';

const state = { startedAt: new Date().toISOString(), scans: 0, lastScanAt: null, lastError: null, latest: { total: 0, passed: 0, candidates: [] } };

async function scanOnce() {
  const candidates = [];
  try {
    const res = await fetch(DEX_PROFILES, { headers: { accept: 'application/json' } });
    const profiles = ((await res.json()) || []).filter(p => p.chainId === 'solana').slice(0, 25);
    for (const p of profiles) {
      try {
        const d = await (await fetch(DEX_TOKENS + p.tokenAddress)).json();
        const pairs = (d.pairs || []).filter(x => x.chainId === 'solana');
        if (!pairs.length) continue;
        pairs.sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0));
        const top = pairs[0];
        const liq = +top.liquidity?.usd || 0, vol = +top.volume?.h24 || 0, mcap = +top.marketCap || +top.fdv || 0, price = +top.priceUsd || 0;
        let rug = { score: null, top10: null, risks: '' };
        try {
          const rj = await (await fetch(RUG + p.tokenAddress + '/report')).json();
          const top10 = (rj.topHolders || []).slice(0, 10).reduce((a, x) => a + (x.pct || 0), 0);
          rug = { score: rj.score, top10: +top10.toFixed(1), risks: (rj.risks || []).map(x => x.name).join(', ') };
        } catch {}
        const danger = /unlocked|not locked|not burned|mint authority|freeze authority|low liquidity/i.test(rug.risks || '');
        const pass = liq >= 10000 && vol >= 25000 && mcap >= 50000 && rug.top10 !== null && rug.top10 <= 50 && !danger;
        candidates.push({ symbol: top.baseToken?.symbol || '?', address: p.tokenAddress, price, liq: Math.round(liq), vol: Math.round(vol), mcap: Math.round(mcap), rug, pass });
      } catch {}
    }
    state.scans++; state.lastScanAt = new Date().toISOString();
    state.latest = { total: candidates.length, passed: candidates.filter(c => c.pass).length, candidates: candidates.sort((a, b) => (b.pass - a.pass) || (b.vol - a.vol)).slice(0, 20) };
    state.lastError = null;
  } catch (e) { state.lastError = String(e?.message || e); }
}

const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/health') return res.end(JSON.stringify({ ok: true, scans: state.scans, lastScanAt: state.lastScanAt }));
  if (req.url === '/latest') return res.end(JSON.stringify(state));
  if (req.url === '/scan') { await scanOnce(); return res.end(JSON.stringify(state)); }
  res.end(JSON.stringify({ service: 'profit-engine', ok: true, scans: state.scans, lastScanAt: state.lastScanAt }));
});

server.listen(PORT, () => { console.log('profit-engine listening on', PORT); scanOnce().catch(() => {}); setInterval(() => scanOnce().catch(() => {}), SCAN_INTERVAL_MS); });
