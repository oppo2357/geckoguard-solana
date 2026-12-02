#!/usr/bin/env node
import { CoinGeckoAgentClient } from './clients/coingecko.js';
import { SolanaGuardRpcClient, USDC_MINT } from './clients/solana.js';
import { runSwapGuard } from './agents/swapGuard.js';
import { runTokenDueDiligence } from './agents/dueDiligence.js';
import { runTreasuryAudit } from './agents/treasuryWatchdog.js';
import { runNewPoolScout } from './agents/newPoolScout.js';

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const cmd = argv[0] ?? 'help';
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = 'true';
      }
    }
  }
  return { cmd, flags };
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const cg = new CoinGeckoAgentClient();
  const solana = new SolanaGuardRpcClient();

  if (cmd === 'guard') {
    const res = await runSwapGuard(
      {
        inputMint: flags.in ?? USDC_MINT,
        outputMint: flags.out ?? 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
        inputAmount: Number(flags.amount ?? 1000),
        quotedOutAmount: Number(flags.quote ?? 1000),
        maxPriceGapBps: flags.maxGap ? Number(flags.maxGap) : 150,
      },
      cg,
      solana
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'dd') {
    const res = await runTokenDueDiligence(flags.token ?? 'JUP', cg, solana);
    console.log(res.groundedMemoMarkdown);
    return;
  }

  if (cmd === 'treasury') {
    if (!flags.wallet) {
      console.error('Error: --wallet <solana_pubkey> is required.');
      process.exit(1);
    }
    const res = await runTreasuryAudit(flags.wallet, {}, cg, solana);
    console.log(res.squadsMemoMarkdown);
    return;
  }

  if (cmd === 'scout') {
    const res = await runNewPoolScout(
      { minReserveUsd: flags.minTvl ? Number(flags.minTvl) : 15_000 },
      cg,
      solana
    );
    console.log(res.digestMarkdown);
    return;
  }

  console.log(`GeckoGuard Solana Autonomous Risk Agent CLI — Data by CoinGecko API + Solana RPC

Usage:
  npm run cli -- guard --out <mint> --amount <usdc_in> --quote <out_qty> [--maxGap 150]
  npm run cli -- dd --token <symbol_or_mint>
  npm run cli -- treasury --wallet <solana_multisig_or_wallet>
  npm run cli -- scout [--minTvl 15000]
  npm run mcp                                   # Start stdio JSON-RPC 2.0 MCP Server
`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
