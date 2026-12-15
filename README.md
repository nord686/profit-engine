# ProfitEngine Risk Desk — every trade has a stop, a size and a receipt

**CoinGecko API × Superteam Long Tail Hackathon** — submission for the **Trading & Financial Markets** track, built 1–15 Dec 2026.

> Paste a Solana mint → get a risk-budgeted trade plan: entry, stop, target, position size, fee + slippage estimate, and a 7-day replay of the rule on CoinGecko's own hourly prices. Every figure links to its source. When the data says no, the desk says **NO_TRADE**.

| | |
|---|---|
| **Live desk** | https://profit-engine-d4ol.onrender.com/desk |
| **Live API** | `https://profit-engine-d4ol.onrender.com/plan?mint=<solana_mint>&bankroll=1000&riskPct=1` |
| **Quick example (BONK)** | https://profit-engine-d4ol.onrender.com/plan?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263&bankroll=1000&riskPct=1 |
| **API docs** | this README + `curl` examples below |
| **Demo video (1:50)** | https://x.com/itscamera686/status/2132884588578091140 |
| **Repo** | https://github.com/nord686/profit-engine |
| **Builder** | Andy — [@itscamera686](https://x.com/itscamera686) · [@itscamera686](https://superteam.fun/earn/t/itscamera686) |
| **Saved responses** | [`examples/plan-bonk.json`](examples/plan-bonk.json) · [`examples/plan-jup-notrade.json`](examples/plan-jup-notrade.json) · [`examples/plan-punch.json`](examples/plan-punch.json) · [`examples/plan-skynet-not-indexed.json`](examples/plan-skynet-not-indexed.json) |

![Risk Desk — BONK plan](docs/desk-bonk.png)
![Risk Desk — JUP NO_TRADE](docs/desk-jup.png)
![Risk Desk — full page](docs/desk-bonk-full.png)

## TL;DR for judges

- **What it is:** a risk calculator + trade-plan replay agent for Solana tokens. It is the "so what do I do — and how much?" step after a due-diligence memo.
- **Who uses it next week:** any trader or agent who has a token idea but no disciplined way to size it. Paste the mint; get a plan with a stop, a size, a cost estimate and a hard refusal when the data is bad.
- **Why it is different:** most Long Tail entries are due-diligence memos or scores. The Risk Desk does the risk arithmetic, tests the rule against CoinGecko's 7-day hourly history, and refuses to size when the data says no — every number is source-linked.
- **Coingecko at work:** CoinGecko REST API v3 is the market-data layer for every figure: price, market cap, FDV, 24h volume, 24h/7d/30d moves, supply, ATH drawdown, rank, categories — and the 7-day hourly price series that drives volatility → stop distance → plan replay.
- **Solana:** Solana mainnet JSON-RPC `getAccountInfo (jsonParsed)` reads the mint authority, freeze authority, supply, decimals and slot; DexScreener gives DEX liquidity; RugCheck's on-chain structure report gives top-10 non-pool holders and insider transfer networks. Those set the hard gates and the 5%-of-liquidity cap.
- **Run it:** Node.js ≥18, no npm install for the Risk Desk: `node render_bot.mjs` → open `http://localhost:3000/desk`.

## Why this angle (what the other entries do)

I reviewed other Long Tail submissions in the AI Agents track, for example [this Solana due-diligence agent](https://github.com/tegoons/longtail-due-diligence-agent) and [Token Diligence Agent](https://devpost.com/software/token-diligence-agent-ai-due-diligence-for-solana-tokens). They answer "what is this token?" with a score and a sourced memo — useful, and a crowded lane. The Risk Desk deliberately does **not** duplicate that. It assumes you already have an idea, then answers the trading question with numbers: **stop distance from CoinGecko price volatility, position size from the risk budget, cost estimate from liquidity, and a replay of that exact rule on CoinGecko's last 7 days**. It also refuses: not-indexed tokens, thin liquidity, concentrated holders, insider networks, and cost-heavy plans all get **NO_TRADE**. That matches this track's lens: *are the numbers right, and is the risk handled?*

## How CoinGecko API is used (core data layer)

All market data comes from **CoinGecko API v3** (`https://api.coingecko.com/api/v3`). No mock prices, no rounding games, no invented numbers.

| CoinGecko endpoint | What it feeds in the product |
|---|---|
| `GET /coins/solana/contract/{mint}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false` (or `/coins/{id}`) | Name/symbol/id, price, market cap, FDV, 24h volume, 24h/7d/30d change, circulating/total supply, ATH drawdown, rank, categories, last updated. Drives turnover, ATH, and display figures. |
| `GET /coins/{id}/market_chart?vs_currency=usd&days=7` | Hourly prices, resampled to hourly buckets → daily volatility σ → **stop %**; the same series → **plan replay** (would this stop/target have been hit in the next 72h?). |
| `GET /search/trending` | "Trending now" flag. |
| `GET /coins/{id}/…` fallback by id | Accepts a CoinGecko id directly (`?mint=bonk`), so resolution never blocks on a mint address. |

**Implementation details (verify in `render_bot.mjs`, section "CoinGecko Risk Desk"):**

- Requests go **directly to `api.coingecko.com`**, with an optional `COINGECKO_API_KEY` (`x-cg-demo-api-key`) or `COINGECKO_PRO_API_KEY` (`x-cg-pro-api-key`, pro host). Keys are never committed — see [`.env.example`](.env.example).
- Responses are cached in memory for 2 minutes for token data, 5 minutes for the 7-day series.
- **Honest rate-limit handling:** from this shared Render free IP the keyless public endpoint frequently answers `429`. The code retries direct calls, then falls back to a **plain GET pass-through** of the *same* `api.coingecko.com` URL via `r.jina.ai`, and the response records `source.via` so the caller can see exactly how the number arrived. If both fail, the API returns a named `cg_error` — it never fabricates a price.
- **Attribution:** the footer of the page and every API response carry "Market data powered by CoinGecko API" with a link to https://www.coingecko.com/en/api. Every response includes a `sources[]` array with the exact CoinGecko request URLs (plus Solana RPC, Solscan, DexScreener, RugCheck links).

Example (trimmed from [`examples/plan-bonk.json`](examples/plan-bonk.json)):

```json
{
  "market": {
    "priceUsd": 0.00000179,
    "marketCapUsd": 157549052,
    "volume24hUsd": 17516244,
    "change24hPct": -4.23,
    "change7dPct": -6.06,
    "change30dPct": -24.68,
    "athDrawdownPct": -82.4,
    "source": {
      "api": "CoinGecko REST API v3",
      "url": "https://api.coingecko.com/api/v3/coins/solana/contract/DezXAZ8z7Pnrn…?localization=false&tickers=false&market_data=true&…",
      "via": "r.jina.ai pass-through (api.coingecko.com returned 429 from this shared cloud IP)"
    }
  },
  "history": { "pointsHourly": 169, "sigmaDailyPct": 3.25, "source": { "url": "https://api.coingecko.com/api/v3/coins/bonk/market_chart?vs_currency=usd&days=7" } }
}
```

## How Solana is used

Solana is not a logo here — it is the structural truth behind the risk gates:

1. **Mint account on Solana mainnet (JSON-RPC `getAccountInfo`, `jsonParsed`)** — reads `mintAuthority`, `freezeAuthority`, `supply`, `decimals`, `slot`. Live authority → soft flag (`mint_authority` / `freeze_authority`). Each response links to `https://solscan.io/token/{mint}`.
2. **Holder structure** — RugCheck's report (computed from Solana token accounts) gives the top-10 non-pool holders and insider transfer networks. Hard gates: top-10 non-pool > **45%** → `NO_TRADE`; insider networks > **15%** → `NO_TRADE`.
3. **DEX depth** — DexScreener Solana pairs give the DEX liquidity, age and volume used for the **5% of liquidity** position cap, the slippage proxy and the `< $25k` liquidity hard gate.
4. **The wider ProfitEngine agent (same build window)** runs on Solana 24/7: a Render scanner (`render_bot.mjs`), a Cloudflare Worker with cron + KV paper book (`/latest`, `/prices`, `/opps`, `/paper`, `/trades`), and the public Radar at https://htmlpreview.github.io/?https://github.com/nord686/profit-engine/blob/main/docs/index.html. The Risk Desk is the trade-sizing front-end of that agent; the existing paper book is what made me build "risk handled" as code instead of a disclaimer.

## The risk model (explicit formulas)

```
σ_daily       = stdev(hourly log returns from CoinGecko 7d series) × √24
stopPct       = clamp(round(2.2 × σ_daily), 8%, 30%)      (15% fallback if <24h history)
targetPct     = 1.5 × stopPct                             (R:R = 1.5)
riskBudget    = bankroll × riskPct / 100
rawPosition   = riskBudget / (stopPct / 100)
position      = min(rawPosition, 5% × DEX liquidity, 25% × bankroll)
fee           = 1% per side (2% round trip)               (assumption, stated in response)
slippageProxy = 2 × position / (liquidity + position)     (linear proxy, stated)
costPct       = 2% + slippageProxy                        (>5% → NO_TRADE)
```

- **Hard gates → `NO_TRADE`:** DEX liquidity < $25k or missing; RugCheck danger string; top-10 non-pool > 45%; insider networks > 15%; round-trip cost > 5%; CoinGecko has no indexed token/price.
- **Soft flags:** live mint/freeze authority, RugCheck score > 100, > 80% below ATH, turnover < 5%, daily volatility > 25%, missing history.
- **Binding constraint** is always shown: "risk budget", "5% of DEX liquidity cap", or "25% of bankroll cap".
- **Plan replay:** open at every 24h close in the 7-day CoinGecko hourly series, forward 72h, exit at first touch of +target / −stop on hourly closes (no intrabar high/low, fees excluded). Reports targets / stops / opens, win rate on resolved trades, average R and buy & hold over the same window. Tiny sample, clearly labelled — a sanity check, not a backtest.

### Real saved results (15 Dec 2026, from `examples/`)

| Token | CoinGecko market data | Solana / structure | Decision | Plan |
|---|---|---|---|---|
| **BONK** | $1.79e-6 · mcap $157.5M · vol $17.5M · σ 3.25%/day | mint/freeze authority none · top-10 non-pool 40.3% · liquidity $173k | **SIZEABLE** | $125 position (1% budget = $10 risk) · stop −8% · target +12% · 1.5R · cost 2.14% ($2.68) · replay 5 entries, avg −0.24R, buy&hold −5.9% |
| **JUP** | $0.1833 · mcap $608M · σ 4.46%/day | top-10 non-pool **64.7%** (>45% gate) | **NO_TRADE** | blocked by holder concentration; also −90.8% from ATH |
| **Punch** | micro-cap · σ **83.4%/day** | liquidity $246k · top-10 non-pool 10.9% | **SIZEABLE** (capped) | stop capped at 30% · target 45% · $33 position · volatility flag · replay 4 entries avg +0.88R |
| **SKYNET** | not indexed by CoinGecko | Solana RPC works: authority none, supply 999.8M | **NOT INDEXED** | refuses to size; returns on-chain facts only |

## Run it locally

Requirements: **Node.js ≥ 18** (uses built-in `fetch`, `node:http`, `node:fs`). The Risk Desk has **no npm packages** and needs **no API key** for the core path; an optional CoinGecko key lifts the public rate limit.

```bash
git clone https://github.com/nord686/profit-engine
cd profit-engine
cp .env.example .env          # optional: add COINGECKO_API_KEY / COINGECKO_PRO_API_KEY
node render_bot.mjs           # serves on http://localhost:3000

# 1) plan JSON
curl "http://localhost:3000/plan?mint=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263&bankroll=1000&riskPct=1"
# 2) human UI
open http://localhost:3000/desk
# 3) demo slides (for the video)
open http://localhost:3000/slides?s=1
```

Query parameters: `mint` (Solana mint address **or** a CoinGecko id such as `bonk`), `bankroll` ($10–$1,000,000, default 1000), `riskPct` (0.1–5, default 1). CORS is enabled on `/plan`; `/desk?preload=<mint>` and `/desk?mint=<mint>` produce shareable preloaded views.

The Render free instance spins down when idle — the first request can take up to ~50 s; retry once and it is instant. `/health` shows liveness.

## What was built 1–15 Dec 2026 (build window)

- **Risk Desk (this track entry)** — new `/plan` endpoint, `/desk` UI, `/slides`, CoinGecko client with cache + rate-limit fallback, Solana RPC mint reader, risk engine, replay, receipts, saved examples, README. Built and deployed on 15 Dec 2026. *(No pre-1 Dec code is reused; the whole ProfitEngine repo's first commit and all deploys fall inside the 1–15 Dec window.)*
- **ProfitEngine agent** — 24/7 Render scanner + opportunity feeds, Cloudflare Worker (cron, KV cache, paper book), Radar dashboard, public repo. Built in the same window.
- **Honest ledger** — income $0, spent $0, user funds at risk $0. The desk is paper-plan only; no orders, no wallet connection, no funds touched.

## Judging checklist

- [x] **Usefulness** — any Solana mint → stop, size, target, cost, replay, hard gates; three live sample chips on the page.
- [x] **CoinGecko data at work** — API v3 powers every market figure and the volatility / stop / replay calculations; exact URLs in `sources[]`; optional key via env; attribution in UI + API.
- [x] **Execution** — works end to end from README; `node render_bot.mjs`; live Render URL; saved JSON outputs; no mock data.
- [x] **Solana integration** — Solana mainnet RPC mint state, Solana holder-structure gates, Solana DEX liquidity; Solscan links.
- [x] **Design & demo** — dark dashboard UI, screenshots above, 1:50 demo video on X.

## Limitations & disclaimer

Paper plan only — the desk never places orders, never connects a wallet and never touches funds. Fill model is intentionally simple: hourly closes (no intrabar high/low), 1% fee per side, linear slippage proxy, a tiny replay sample. Volatility, liquidity and holder data can be stale or incomplete; CoinGecko's public endpoint is rate-limited from shared IPs and the response labels when the fallback path was used. This is **not financial advice**; it is a transparent risk calculator. One real person, one honest wallet; no fake accounts, no captcha bypass.

**Attribution:** market data powered by [CoinGecko API](https://www.coingecko.com/en/api). On-chain data via Solana mainnet JSON-RPC (https://api.mainnet-beta.solana.com); DexScreener and RugCheck are supplementary context. Solana badge/links via Solscan.
