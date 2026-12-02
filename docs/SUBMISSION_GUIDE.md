# Superteam × CoinGecko Long Tail Hackathon — AI Agents Track Submission

- **Track**: AI Agents with CoinGecko Data
- **Listing URL**: https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data/
- **Deadline**: December 15, 2026, 23:59 UTC (Results: December 22, 2026)
- **Prizes**: 1st $3,000 USDC + Lite API ($5,988) · 2nd $2,000 USDC + Lite API · 3rd $1,250 USDC + Lite API

## 1-Command Cloud Run Deploy
```bash
gcloud run deploy geckoguard-solana \
  --source . \
  --region us-central1 \
  --allow-unauthenticated \
  --set-env-vars="COINGECKO_API_TIER=pro,COINGECKO_API_KEY=<YOUR_ANALYST_KEY>,SOLANA_RPC_URL=https://api.mainnet-beta.solana.com"
```

## 2.5-Minute Demo Script
1. **0:00–0:25 — Problem**: Autonomous Solana trading agents get wrecked by sandwiched quotes, active SPL freeze/mint authorities, spoofed TVL pools, and hallucinated market data. **GeckoGuard** is a native MCP server + deterministic policy engine grounded in CoinGecko API + Solana Mainnet RPC.
2. **0:25–1:05 — Pre-Trade 7-Gate Guardrail**: Trigger Scenario 1 (Clean JUP swap -> `ALLOW 0/100`), then Scenario 2 (+9.2% sandwiched quote -> immediate `BLOCK` with exact bps deviation, Solana slot, SHA-256 policy receipt, and live CoinGecko/RPC citations).
3. **1:05–1:40 — Grounded Due Diligence & Squads Treasury Watchdog**: Generate a citation-backed `JUP` memo, then switch to Squads Treasury Watchdog to inspect live SOL/SPL holdings and liquidity-sized TWAP rebalance legs.
4. **1:40–2:15 — Autonomous New-Pool Scout**: Run the live scout over newly created Solana pools, showing thin/authority traps automatically dropped vs. clean survivors.
5. **2:15–2:40 — Native MCP Server + Live Decision Audit Log**: Show the MCP JSON-RPC 2.0 config, SHA-256 decision log, and `npm test` (7/7 passing).
