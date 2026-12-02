import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSwapGuardGates } from '../src/agents/swapGuard.js';
import { DEFAULT_TREASURY_POLICY, evaluateTreasuryPolicy } from '../src/agents/treasuryWatchdog.js';
import { DEFAULT_SCOUT_RULES, evaluatePoolForScout } from '../src/agents/newPoolScout.js';
import { handleMcpJsonRpc, MCP_PROTOCOL_VERSION, MCP_TOOLS } from '../src/mcp.js';
import { CoinGeckoAgentClient } from '../src/clients/coingecko.js';
import { SOL_MINT, SolanaGuardRpcClient, USDC_MINT } from '../src/clients/solana.js';
import type { OnChainMintSecurity, PoolRecord, TreasuryHolding } from '../src/types.js';

function cleanMint(overrides: Partial<OnChainMintSecurity> = {}): OnChainMintSecurity {
  return {
    mintAddress: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    verifiedOnChain: true,
    slot: 476_430_000,
    tokenProgram: 'SPL Token',
    decimals: 6,
    totalSupplyUi: 10_000_000_000,
    mintAuthority: null,
    freezeAuthority: null,
    top1HolderPct: 14.2,
    top10HoldersPct: 48.5,
    largestAccountsCount: 20,
    ...overrides,
  };
}

function cleanPool(overrides: Partial<PoolRecord> = {}): PoolRecord {
  return {
    address: 'poolAddr123',
    name: 'JUP / USDC',
    dexId: 'orca',
    baseSymbol: 'JUP',
    quoteSymbol: 'USDC',
    baseTokenAddress: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    quoteTokenAddress: USDC_MINT,
    basePriceUsd: 1.0,
    reserveUsd: 5_000_000,
    volume24hUsd: 8_000_000,
    priceChange24hPct: 3.1,
    txBuys24h: 1200,
    txSells24h: 1100,
    poolCreatedAt: '2025-01-01T00:00:00Z',
    ageMinutes: 100_000,
    turnover24h: 1.6,
    reserveSuspect: false,
    ...overrides,
  };
}

describe('Pre-Trade Swap Guardrail 7-Gate Policy Engine', () => {
  it('returns ALLOW for a clean quote on a verified non-honeypot deep pool', () => {
    const res = evaluateSwapGuardGates({
      req: {
        inputMint: USDC_MINT,
        outputMint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
        inputAmount: 1000,
        quotedOutAmount: 998, // +20 bps gap
      },
      inputPriceUsd: 1,
      outputMarketPriceUsd: 1.0,
      primaryPool: cleanPool(),
      mintSecurity: cleanMint(),
      citations: [],
    });
    assert.equal(res.verdict, 'ALLOW');
    assert.equal(res.riskScore, 0);
    assert.ok(res.receiptId.startsWith('gg_'));
    assert.equal(res.sha256.length, 64);
  });

  it('BLOCKS a sandwiched / stale quote exceeding maxPriceGapBps', () => {
    const res = evaluateSwapGuardGates({
      req: {
        inputMint: USDC_MINT,
        outputMint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
        inputAmount: 1000,
        quotedOutAmount: 920, // implied $1.087 vs $1.00 = +870 bps overpayment!
        maxPriceGapBps: 150,
      },
      inputPriceUsd: 1,
      outputMarketPriceUsd: 1.0,
      primaryPool: cleanPool(),
      mintSecurity: cleanMint(),
      citations: [],
    });
    assert.equal(res.verdict, 'BLOCK');
    assert.ok(res.priceGapBps > 800);
    assert.equal(res.gates.find((g) => g.id === 'price_integrity')?.status, 'FAIL');
  });

  it('BLOCKS honeypot tokens with active freezeAuthority or mintAuthority', () => {
    const res = evaluateSwapGuardGates({
      req: {
        inputMint: USDC_MINT,
        outputMint: 'FakeHoneypotMint111111111111111111111111111',
        inputAmount: 500,
        quotedOutAmount: 500,
      },
      inputPriceUsd: 1,
      outputMarketPriceUsd: 1.0,
      primaryPool: cleanPool(),
      mintSecurity: cleanMint({
        mintAuthority: 'BadActorAuth111111111111111111111111111111',
        freezeAuthority: 'BadActorFreeze1111111111111111111111111111',
      }),
      citations: [],
    });
    assert.equal(res.verdict, 'BLOCK');
    assert.ok(res.riskScore >= 70);
    assert.equal(res.gates.find((g) => g.id === 'mint_authority')?.status, 'FAIL');
    assert.equal(res.gates.find((g) => g.id === 'freeze_authority')?.status, 'FAIL');
  });

  it('BLOCKS pools exhibiting spoofed/inflated reserve anomalies', () => {
    const res = evaluateSwapGuardGates({
      req: {
        inputMint: USDC_MINT,
        outputMint: 'SpoofedMint11111111111111111111111111111111',
        inputAmount: 2000,
        quotedOutAmount: 2000,
      },
      inputPriceUsd: 1,
      outputMarketPriceUsd: 1.0,
      primaryPool: cleanPool({ reserveUsd: 2_300_000_000, volume24hUsd: 500_000, reserveSuspect: true }),
      mintSecurity: cleanMint(),
      citations: [],
    });
    assert.equal(res.verdict, 'BLOCK');
    assert.equal(res.gates.find((g) => g.id === 'pool_sanity')?.status, 'FAIL');
  });
});

describe('Squads Treasury Policy Watchdog', () => {
  it('flags stablecoin floor + single-asset concentration breaches and computes liquidity-sized TWAP rebalance chunks', () => {
    const holdings: TreasuryHolding[] = [
      {
        mint: SOL_MINT,
        symbol: 'SOL',
        category: 'major',
        balanceUi: 2000,
        priceUsd: 75,
        valueUsd: 150_000,
        allocationPct: 0,
        bestPoolReserveUsd: 10_000_000,
        estimatedExitImpactBps: 290,
      },
      {
        mint: USDC_MINT,
        symbol: 'USDC',
        category: 'stablecoin',
        balanceUi: 20_000,
        priceUsd: 1,
        valueUsd: 20_000,
        allocationPct: 0,
        bestPoolReserveUsd: null,
        estimatedExitImpactBps: null,
      },
    ];

    const report = evaluateTreasuryPolicy({
      walletAddress: 'SquadsVault11111111111111111111111111111111',
      solanaSlot: 476_430_123,
      holdings,
      policy: DEFAULT_TREASURY_POLICY,
      citations: [],
    });

    assert.equal(report.verdict, 'BLOCK');
    assert.ok(report.stablecoinPct < 25);
    assert.ok(report.rebalanceProposal.some((leg) => leg.action === 'REDUCE' && leg.assetSymbol === 'SOL'));
    assert.ok(report.rebalanceProposal.some((leg) => leg.action === 'INCREASE' && leg.assetSymbol === 'USDC'));
    assert.ok(report.squadsMemoMarkdown.includes('Data by CoinGecko API'));
  });
});

describe('New-Pool Scout Screener', () => {
  it('blocks thin pump pools and passes verified liquid pools', () => {
    const thinTrap = evaluatePoolForScout(
      cleanPool({ name: 'RUG / SOL', reserveUsd: 1200, volume24hUsd: 80 }),
      null,
      DEFAULT_SCOUT_RULES
    );
    assert.equal(thinTrap.verdict, 'BLOCK');

    const healthy = evaluatePoolForScout(cleanPool(), cleanMint(), DEFAULT_SCOUT_RULES);
    assert.equal(healthy.verdict, 'ALLOW');
    assert.equal(healthy.riskScore, 0);
  });
});

describe('MCP JSON-RPC 2.0 Protocol Server', () => {
  it('handles initialize and tools/list cleanly per MCP 2024-11-05 spec', async () => {
    const deps = { cg: new CoinGeckoAgentClient(), solana: new SolanaGuardRpcClient() };
    const initReply = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, deps);
    assert.equal(initReply.result.protocolVersion, MCP_PROTOCOL_VERSION);
    assert.equal(initReply.result.serverInfo.name, 'geckoguard-solana');

    const listReply = await handleMcpJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps);
    assert.equal(listReply.result.tools.length, MCP_TOOLS.length);
    assert.ok(listReply.result.tools.some((t: any) => t.name === 'guard_solana_swap'));

    const notifReply = await handleMcpJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps);
    assert.equal(notifReply, null);
  });
});
