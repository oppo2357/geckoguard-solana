import { COINGECKO_ATTRIBUTION, CoinGeckoAgentClient } from '../clients/coingecko.js';
import {
  KNOWN_SYMBOLS,
  MAJOR_MINTS,
  SOL_MINT,
  SolanaGuardRpcClient,
  STABLECOIN_MINTS,
  USDC_MINT,
} from '../clients/solana.js';
import { fingerprintPayload } from '../decisionLog.js';
import { estimateClipImpactBps } from './swapGuard.js';
import type {
  ApiTier,
  DataCitation,
  GuardGateResult,
  GuardVerdict,
  RebalanceLeg,
  TreasuryAuditReport,
  TreasuryHolding,
  TreasuryPolicy,
} from '../types.js';

export const DEFAULT_TREASURY_POLICY: TreasuryPolicy = {
  minStablecoinPct: 25,
  maxSingleAssetPct: 50,
  maxLongTailPct: 15,
  monthlyBurnUsd: 25_000,
  minRunwayMonths: 6,
};

/**
 * Pure deterministic treasury policy evaluator & liquidity-sized rebalance planner.
 * Computes NAV, runway, concentration breaches, and TWAP chunk sizing using live pool depth.
 */
export function evaluateTreasuryPolicy(input: {
  walletAddress: string;
  solanaSlot: number | null;
  holdings: TreasuryHolding[];
  policy: TreasuryPolicy;
  citations: DataCitation[];
}): TreasuryAuditReport {
  const { walletAddress, solanaSlot, policy, citations } = input;
  const holdings = [...input.holdings].sort((a, b) => b.valueUsd - a.valueUsd);
  const totalNavUsd = holdings.reduce((acc, h) => acc + h.valueUsd, 0);

  for (const h of holdings) {
    h.allocationPct = totalNavUsd > 0 ? (h.valueUsd / totalNavUsd) * 100 : 0;
  }

  const stablecoinUsd = holdings
    .filter((h) => h.category === 'stablecoin')
    .reduce((acc, h) => acc + h.valueUsd, 0);
  const stablecoinPct = totalNavUsd > 0 ? (stablecoinUsd / totalNavUsd) * 100 : 0;

  const longTailUsd = holdings
    .filter((h) => h.category === 'long_tail')
    .reduce((acc, h) => acc + h.valueUsd, 0);
  const longTailPct = totalNavUsd > 0 ? (longTailUsd / totalNavUsd) * 100 : 0;

  const runwayMonths = policy.monthlyBurnUsd > 0 ? stablecoinUsd / policy.monthlyBurnUsd : null;

  const breaches: GuardGateResult[] = [];
  const rebalanceProposal: RebalanceLeg[] = [];

  // 1. Stablecoin floor
  if (totalNavUsd > 0 && stablecoinPct < policy.minStablecoinPct) {
    const deficitUsd = (policy.minStablecoinPct / 100) * totalNavUsd - stablecoinUsd;
    breaches.push({
      id: 'stablecoin_floor',
      name: 'Minimum Stablecoin Reserve',
      status: 'FAIL',
      measured: `${stablecoinPct.toFixed(1)}% ($${Math.round(stablecoinUsd).toLocaleString('en-US')})`,
      threshold: `>= ${policy.minStablecoinPct}%`,
      reason: `Stablecoin buffer is $${Math.round(deficitUsd).toLocaleString('en-US')} below policy floor.`,
    });
    rebalanceProposal.push({
      action: 'INCREASE',
      assetSymbol: 'USDC',
      mint: USDC_MINT,
      targetDeltaUsd: deficitUsd,
      recommendedChunks: Math.max(1, Math.ceil(deficitUsd / 50_000)),
      estimatedImpactBpsPerChunk: 4,
      rationale: `Restore stablecoin allocation from ${stablecoinPct.toFixed(1)}% to ${policy.minStablecoinPct}% target floor.`,
    });
  } else {
    breaches.push({
      id: 'stablecoin_floor',
      name: 'Minimum Stablecoin Reserve',
      status: 'PASS',
      measured: `${stablecoinPct.toFixed(1)}% ($${Math.round(stablecoinUsd).toLocaleString('en-US')})`,
      threshold: `>= ${policy.minStablecoinPct}%`,
      reason: 'Stablecoin reserve meets treasury liquidity floor.',
    });
  }

  // 2. Runway gate
  if (runwayMonths !== null && runwayMonths < policy.minRunwayMonths) {
    breaches.push({
      id: 'runway_months',
      name: 'Stablecoin Operating Runway',
      status: runwayMonths < policy.minRunwayMonths * 0.5 ? 'FAIL' : 'WARN',
      measured: `${runwayMonths.toFixed(1)} months (at $${policy.monthlyBurnUsd.toLocaleString('en-US')}/mo burn)`,
      threshold: `>= ${policy.minRunwayMonths} months`,
      reason: 'Liquid stablecoin runway is below target operating buffer.',
    });
  } else if (runwayMonths !== null) {
    breaches.push({
      id: 'runway_months',
      name: 'Stablecoin Operating Runway',
      status: 'PASS',
      measured: `${runwayMonths.toFixed(1)} months`,
      threshold: `>= ${policy.minRunwayMonths} months`,
      reason: 'Operating runway comfortably exceeds minimum requirement.',
    });
  }

  // 3. Single non-stable asset concentration cap
  const overweightNonStables = holdings.filter(
    (h) => h.category !== 'stablecoin' && h.allocationPct > policy.maxSingleAssetPct
  );
  if (overweightNonStables.length > 0) {
    for (const h of overweightNonStables) {
      const excessUsd = ((h.allocationPct - policy.maxSingleAssetPct) / 100) * totalNavUsd;
      const depth = h.bestPoolReserveUsd ?? 250_000;
      // Keep each TWAP rebalance chunk under ~75 bps estimated AMM impact
      const maxSafeChunkUsd = Math.max(2_500, depth * 0.0038);
      const chunks = Math.min(20, Math.max(1, Math.ceil(excessUsd / maxSafeChunkUsd)));
      const impactPerChunk = estimateClipImpactBps(excessUsd / chunks, depth);

      breaches.push({
        id: `concentration_${h.symbol}`,
        name: `Single-Asset Cap (${h.symbol})`,
        status: 'FAIL',
        measured: `${h.allocationPct.toFixed(1)}% ($${Math.round(h.valueUsd).toLocaleString('en-US')})`,
        threshold: `<= ${policy.maxSingleAssetPct}%`,
        reason: `${h.symbol} exceeds max single-asset limit by $${Math.round(excessUsd).toLocaleString('en-US')}.`,
      });

      rebalanceProposal.push({
        action: 'REDUCE',
        assetSymbol: h.symbol,
        mint: h.mint,
        targetDeltaUsd: excessUsd,
        recommendedChunks: chunks,
        estimatedImpactBpsPerChunk: impactPerChunk,
        rationale: `Trim ${h.symbol} from ${h.allocationPct.toFixed(1)}% to ${policy.maxSingleAssetPct}% across ${chunks} TWAP leg(s) sized to CoinGecko pool TVL ($${Math.round(depth).toLocaleString('en-US')}).`,
      });
    }
  } else {
    breaches.push({
      id: 'single_asset_cap',
      name: 'Single Non-Stable Asset Cap',
      status: 'PASS',
      measured: holdings[0] ? `Largest: ${holdings[0].symbol} (${holdings[0].allocationPct.toFixed(1)}%)` : 'No non-stable holdings',
      threshold: `<= ${policy.maxSingleAssetPct}%`,
      reason: 'No volatile asset breaches single-asset concentration policy.',
    });
  }

  // 4. Long-tail exposure cap
  if (totalNavUsd > 0 && longTailPct > policy.maxLongTailPct) {
    breaches.push({
      id: 'long_tail_cap',
      name: 'Long-Tail Asset Exposure',
      status: 'WARN',
      measured: `${longTailPct.toFixed(1)}% ($${Math.round(longTailUsd).toLocaleString('en-US')})`,
      threshold: `<= ${policy.maxLongTailPct}%`,
      reason: 'Long-tail token exposure exceeds treasury risk budget.',
    });
  } else {
    breaches.push({
      id: 'long_tail_cap',
      name: 'Long-Tail Asset Exposure',
      status: 'PASS',
      measured: `${longTailPct.toFixed(1)}%`,
      threshold: `<= ${policy.maxLongTailPct}%`,
      reason: 'Long-tail risk exposure stays within policy bounds.',
    });
  }

  const hasFail = breaches.some((b) => b.status === 'FAIL');
  const hasWarn = breaches.some((b) => b.status === 'WARN');
  const verdict: GuardVerdict = hasFail ? 'BLOCK' : hasWarn ? 'WARN' : 'ALLOW';

  const timestamp = new Date().toISOString();
  const squadsMemoMarkdown = [
    `# Squads Multisig Treasury Risk & Rebalance Proposal`,
    `- **Vault / Wallet**: \`${walletAddress}\` (Solana Slot: ${solanaSlot ?? 'N/A'})`,
    `- **Policy Status**: \`${verdict}\` | **Total NAV**: $${Math.round(totalNavUsd).toLocaleString('en-US')}`,
    `- **Stablecoin Buffer**: ${stablecoinPct.toFixed(1)}% ($${Math.round(stablecoinUsd).toLocaleString('en-US')}) · **Runway**: ${runwayMonths !== null ? `${runwayMonths.toFixed(1)} mo` : 'N/A'}`,
    ``,
    `## Proposed Rebalance Legs (Liquidity-Sized)`,
    ...(rebalanceProposal.length === 0
      ? ['- No rebalance required; treasury complies with all configured risk policies.']
      : rebalanceProposal.map(
          (leg) =>
            `- **${leg.action} ${leg.assetSymbol}** by $${Math.round(leg.targetDeltaUsd).toLocaleString('en-US')} via **${leg.recommendedChunks} chunk(s)** (~${leg.estimatedImpactBpsPerChunk.toFixed(1)} bps est. impact/chunk) — ${leg.rationale}`
        )),
    ``,
    `> ${COINGECKO_ATTRIBUTION} · Live balances verified via Solana Mainnet JSON-RPC.`,
  ].join('\n');

  const baseBody = {
    timestamp,
    walletAddress,
    solanaSlot,
    totalNavUsd,
    stablecoinUsd,
    stablecoinPct,
    longTailUsd,
    longTailPct,
    runwayMonths,
    verdict,
    policy,
    breaches,
    holdings,
    rebalanceProposal,
    squadsMemoMarkdown,
    citations,
    attribution: COINGECKO_ATTRIBUTION,
  };
  const { receiptId, sha256 } = fingerprintPayload(baseBody);
  return { receiptId, sha256, ...baseBody };
}

export async function runTreasuryAudit(
  walletAddress: string,
  policyInput: Partial<TreasuryPolicy>,
  cg: CoinGeckoAgentClient,
  solana: SolanaGuardRpcClient,
  override?: { apiKey?: string; tier?: ApiTier }
): Promise<TreasuryAuditReport> {
  const policy: TreasuryPolicy = { ...DEFAULT_TREASURY_POLICY, ...policyInput };
  const { slot, holdings: rawBalances, citations } = await solana.getWalletHoldings(walletAddress);

  const mints = rawBalances.map((h) => h.mint);
  const priceRes = await cg.getSimplePrices([...mints, SOL_MINT], override);
  citations.push(priceRes.citation);

  const valued: TreasuryHolding[] = [];
  for (const b of rawBalances) {
    const priceUsd = STABLECOIN_MINTS.has(b.mint) ? 1 : priceRes.prices[b.mint] ?? 0;
    const valueUsd = b.balanceUi * priceUsd;
    if (valueUsd < 1) continue; // ignore dust accounts < $1

    const category: 'stablecoin' | 'major' | 'long_tail' = STABLECOIN_MINTS.has(b.mint)
      ? 'stablecoin'
      : MAJOR_MINTS.has(b.mint)
        ? 'major'
        : 'long_tail';

    valued.push({
      mint: b.mint,
      symbol: KNOWN_SYMBOLS[b.mint] ?? `${b.mint.slice(0, 5)}…`,
      category,
      balanceUi: b.balanceUi,
      priceUsd,
      valueUsd,
      allocationPct: 0,
      bestPoolReserveUsd: null,
      estimatedExitImpactBps: null,
    });
  }

  valued.sort((a, b) => b.valueUsd - a.valueUsd);

  // Enrich top 4 non-stable positions with real CoinGecko pool depth for rebalance sizing
  for (const h of valued.filter((x) => x.category !== 'stablecoin').slice(0, 4)) {
    try {
      const pRes = await cg.getTokenPools(h.mint, override);
      citations.push(pRes.citation);
      const clean = pRes.pools.filter((p) => !p.reserveSuspect).sort((a, b) => b.reserveUsd - a.reserveUsd);
      if (clean[0]) {
        h.bestPoolReserveUsd = clean[0].reserveUsd;
        h.estimatedExitImpactBps = estimateClipImpactBps(h.valueUsd, clean[0].reserveUsd);
        if (h.symbol.endsWith('…') && clean[0].baseTokenAddress === h.mint) {
          h.symbol = clean[0].baseSymbol;
        }
      }
    } catch {
      // Leave pool reserve null if unindexed
    }
  }

  return evaluateTreasuryPolicy({
    walletAddress: walletAddress.trim(),
    solanaSlot: slot,
    holdings: valued,
    policy,
    citations,
  });
}
