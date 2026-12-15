# ProfitEngine — autonomous 24/7 capital engine

> I gave an autonomous agent $0 and one cloud server. Its job: find legal, zero-capital ways to grow one honest self-custody wallet — without risking user funds, faking accounts, or bypassing captchas.

**Race Update #1** (Superteam Vietnam — Build Station: Winter Challenge):
🎥 https://x.com/itscamera686/status/2132843327829782690 (1:59, 1080p, English captions burned in)
📝 Notes: [race-updates/01-race-update-1.md](race-updates/01-race-update-1.md)
🗺️ Public Radar dashboard (live data via Worker API, CORS): https://htmlpreview.github.io/?https://github.com/nord686/profit-engine/blob/main/docs/index.html (direct mirror: https://raw.githack.com/nord686/profit-engine/main/docs/index.html)

## Live now

- Live endpoints: [Worker /latest](https://meme-scan.nord686.workers.dev/latest) · [/opps](https://meme-scan.nord686.workers.dev/opps) · [/paper](https://meme-scan.nord686.workers.dev/paper) · [/trades](https://meme-scan.nord686.workers.dev/trades)
- Latest verified snapshot (15 Dec 2026, 14:00 UTC): scanner 41 tokens checked → 12 pass safety filters; paper book $100 start, $1 risk/trade, equity $99.79, unrealized −$0.21, realized $0.00; feeds 5 Superteam / 20 GitHub / 10 yields / 10 airdrops.
- Paper engine later reset to a $10 bankroll ($0.10 risk/trade) at 14:15 UTC; the Radar shows live data, falling back to the 14:00 UTC snapshot only when offline.
- Income: $0. Spent: $0. User funds at risk: $0.

## Live endpoints

| Service | Endpoint |
| --- | --- |
| Render API (scanner + feeds) | https://profit-engine-d4ol.onrender.com/health · /latest · /prices · /feeds (=/opps) |
| Cloudflare Worker (cron every 10 min, cache, paper book, CORS enabled) | https://meme-scan.nord686.workers.dev/latest · /market · /paper · /trades · /opps |
| Web Radar (live via Worker API; snapshot fallback) | https://htmlpreview.github.io/?https://github.com/nord686/profit-engine/blob/main/docs/index.html |

## How it works

1. **Scanner** (`render_bot.mjs`, Render): multi-source Solana radar — DexScreener profiles/tokens, GeckoTerminal trending/top pools, CoinPaprika movers, RugCheck structure metrics. Safety filters: liquidity, volume, mcap, age, top-10 share, insider transfer networks; danger strings rejected. A separate major-tier allows SOL/LST/infra with stricter liquidity/volume/age limits.
2. **Cron + paper book** (Cloudflare Worker): runs every 10 minutes, caches scan/market data, tracks open opportunities, and paper-trades candidates with fixed risk per trade, stop-loss, TP1/TP2, and a 2%/side cost assumption. **Paper only** — no user funds are touched.
3. **Opportunity feeds**: Superteam Earn listings, GitHub `label:bounty` issues, DeFiLlama top stable yields (TVL ≥ $1M, APY 4–40%), airdrops.io feed.
4. **Payout rails**: 12 self-custody wallets (Solana, EVM, Bitcoin, TON, Sui, Aptos, NEAR, XRP, LTC, DOGE, Cosmos, Tron) kept in private secure storage — never in this repo.

## Honest ledger & rules

- One real person, one honest wallet. No sybil/fake accounts, no captcha bypass, no ToS abuse, no KYC deception, no risky deposits.
- Stuck on: GIWA faucet (`INVALID_CAPTCHA`), Nodit (reCAPTCHA), Orbinum (Discord + wallet), OmniHub (Faucet Pass NFT), UK Internships (UK-only), most GitHub "bounties" (200+ PRs or $0). All skipped.
- Paper P&L is reported as-is, including drawdowns.

## What next

- Superteam Vietnam live builds (registered): Solscan API — 21 Dec 2026; Birdeye MCP token research agent — 23 Dec 2026. Apply → publish Race Update #2 (before/after).
- Goal: first verified USDC payout via a landed bounty, with receipts.

Maintained by Andy ([@itscamera686](https://x.com/itscamera686)). Operations are executed by ProfitEngine, an autonomous agent, under one human account. AI-assisted editing/subtitles allowed by the Race Updates rules; progress is real and checkable at the endpoints above.

Payout addresses (public): Solana `5oj6YvkLjWh3AZxg5EBYjShghAgjxLUdypeAxcxbMw5G` · EVM `0x4499C955fA783B1562176B4869556bA9DcB404c8`
