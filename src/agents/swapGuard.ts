import { COINGECKO_ATTRIBUTION, CoinGeckoAgentClient } from '../clients/coingecko.js';
import {
  SOL_MINT,
  SolanaGuardRpcClient,
  STABLECOIN_MINTS,
  USDC_MINT,
} from '../clients/solana.js';
import { fingerprintPayload } from '../decisionLog.js';
import type {
  ApiTier,
  DataCitation,
  GuardGateResult,
  GuardVerdict,
  OnChainMintSecurity,
  PoolRecord,
  SwapGuardReceipt,
  SwapGuardRequest,
} from '../types.js';

export function estimateClipImpactBps(notionalUsd: number, reserveUsd: number): number {
  if (!(notionalUsd > 0)) return 0;
  if (!(reserveUsd > 0)) return 9500;
  const oneSided = reserveUsd / 2;
  return Math.min(9500, (notionalUsd / (oneSided + notionalUsd)) * 10_000);
}

/**
 * Pure deterministic 7-gate pre-trade policy engine.
 * Given live CoinGecko prices/pools + live Solana RPC mint security, produces an exact
 * ALLOW / WARN / BLOCK verdict with risk score (0-100) and zero hallucinated metrics.
 */
export function evaluateSwapGuardGates(input: {
  req: SwapGuardRequest;
  inputPriceUsd: number;
  outputMarketPriceUsd: number;
  primaryPool: PoolRecord | null;
  mintSecurity: OnChainMintSecurity;
  citations: DataCitation[];
}): SwapGuardReceipt {
  const { req, inputPriceUsd, outputMarketPriceUsd, primaryPool, mintSecurity, citations } = input;
  const maxPriceGapBps = req.maxPriceGapBps ?? 150;
  const maxClipImpactBps = req.maxClipImpactBps ?? 250;
  const maxTop10HoldersPct = req.maxTop10HoldersPct ?? 65;

  const notionalUsd = req.inputAmount * inputPriceUsd;
  const impliedOutputPriceUsd = req.quotedOutAmount > 0 ? notionalUsd / req.quotedOutAmount : 0;
  const priceGapBps =
    outputMarketPriceUsd > 0 && impliedOutputPriceUsd > 0
      ? ((impliedOutputPriceUsd - outputMarketPriceUsd) / outputMarketPriceUsd) * 10_000
      : 0;

  const effectiveReserve = primaryPool
    ? primaryPool.reserveSuspect
      ? Math.max(primaryPool.volume24hUsd * 0.5, 2_000)
      : primaryPool.reserveUsd
    : 0;
  const estimatedAmmImpactBps = estimateClipImpactBps(notionalUsd, effectiveReserve);

  const gates: GuardGateResult[] = [];
  let riskScore = 0;

  // Gate 1: Price Integrity (Quote vs CoinGecko Market Price)
  if (!(outputMarketPriceUsd > 0)) {
    gates.push({
      id: 'price_integrity',
      name: 'Quote vs. CoinGecko Market Price',
      status: 'FAIL',
      measured: 'No CoinGecko USD reference',
      threshold: `<= +${maxPriceGapBps} bps`,
      reason: 'Output token has no verifiable CoinGecko price feed; refusing blind execution.',
    });
    riskScore += 40;
  } else if (priceGapBps > maxPriceGapBps) {
    gates.push({
      id: 'price_integrity',
      name: 'Quote vs. CoinGecko Market Price',
      status: 'FAIL',
      measured: `+${priceGapBps.toFixed(1)} bps ($${impliedOutputPriceUsd.toPrecision(5)} vs $${outputMarketPriceUsd.toPrecision(5)})`,
      threshold: `<= +${maxPriceGapBps} bps`,
      reason: `Quoted fill overpays CoinGecko market price by ${priceGapBps.toFixed(1)} bps (sandwich, stale quote, or routing failure risk).`,
    });
    riskScore += Math.min(45, 25 + Math.round((priceGapBps - maxPriceGapBps) / 25));
  } else if (priceGapBps > maxPriceGapBps * 0.6) {
    gates.push({
      id: 'price_integrity',
      name: 'Quote vs. CoinGecko Market Price',
      status: 'WARN',
      measured: `+${priceGapBps.toFixed(1)} bps`,
      threshold: `<= +${maxPriceGapBps} bps`,
      reason: 'Quote sits within hard cap but shows elevated spread over CoinGecko spot.',
    });
    riskScore += 12;
  } else {
    gates.push({
      id: 'price_integrity',
      name: 'Quote vs. CoinGecko Market Price',
      status: 'PASS',
      measured: `${priceGapBps >= 0 ? '+' : ''}${priceGapBps.toFixed(1)} bps`,
      threshold: `<= +${maxPriceGapBps} bps`,
      reason: 'Quoted execution price aligns cleanly with live CoinGecko market reference.',
    });
  }

  // Gate 2: Solana Mint Authority (Supply Inflation Risk)
  if (!mintSecurity.verifiedOnChain) {
    gates.push({
      id: 'mint_authority',
      name: 'Solana On-Chain Mint Authority',
      status: 'FAIL',
      measured: 'Unverified account',
      threshold: 'Revoked (null)',
      reason: mintSecurity.error ?? 'Could not verify SPL Mint account on Solana mainnet.',
    });
    riskScore += 30;
  } else if (mintSecurity.mintAuthority && !req.allowMintAuthority && !STABLECOIN_MINTS.has(req.outputMint)) {
    gates.push({
      id: 'mint_authority',
      name: 'Solana On-Chain Mint Authority',
      status: 'FAIL',
      measured: `ACTIVE (${mintSecurity.mintAuthority.slice(0, 8)}...)`,
      threshold: 'Revoked (null)',
      reason: 'Active SPL mintAuthority can mint arbitrary supply and drain pool liquidity.',
    });
    riskScore += 35;
  } else {
    gates.push({
      id: 'mint_authority',
      name: 'Solana On-Chain Mint Authority',
      status: 'PASS',
      measured: mintSecurity.mintAuthority ? 'Authorized Stablecoin Issuer' : 'Revoked (null)',
      threshold: 'Revoked (null)',
      reason: 'No unexpected mint inflation authority detected on Solana mainnet.',
    });
  }

  // Gate 3: Solana Freeze Authority (Honeypot / Account Lock Risk)
  if (mintSecurity.verifiedOnChain && mintSecurity.freezeAuthority && !req.allowFreezeAuthority && !STABLECOIN_MINTS.has(req.outputMint)) {
    gates.push({
      id: 'freeze_authority',
      name: 'Solana On-Chain Freeze Authority',
      status: 'FAIL',
      measured: `ACTIVE (${mintSecurity.freezeAuthority.slice(0, 8)}...)`,
      threshold: 'Revoked (null)',
      reason: 'Active freezeAuthority allows token issuer to freeze buyer wallets (honeypot risk).',
    });
    riskScore += 35;
  } else if (mintSecurity.verifiedOnChain) {
    gates.push({
      id: 'freeze_authority',
      name: 'Solana On-Chain Freeze Authority',
      status: 'PASS',
      measured: mintSecurity.freezeAuthority ? 'Regulated Stablecoin Issuer' : 'Revoked (null)',
      threshold: 'Revoked (null)',
      reason: 'Buyer token accounts cannot be arbitrarily frozen.',
    });
  }

  // Gate 4: Top-10 Holder Concentration (Solana RPC getTokenLargestAccounts)
  if (mintSecurity.top10HoldersPct !== null) {
    if (mintSecurity.top10HoldersPct > maxTop10HoldersPct) {
      gates.push({
        id: 'holder_concentration',
        name: 'Top-10 Holder Concentration',
        status: 'WARN',
        measured: `Top-1: ${mintSecurity.top1HolderPct?.toFixed(1)}% | Top-10: ${mintSecurity.top10HoldersPct.toFixed(1)}%`,
        threshold: `<= ${maxTop10HoldersPct}%`,
        reason: 'High top-wallet supply concentration increases dump / single-holder exit risk.',
      });
      riskScore += 16;
    } else {
      gates.push({
        id: 'holder_concentration',
        name: 'Top-10 Holder Concentration',
        status: 'PASS',
        measured: `Top-1: ${mintSecurity.top1HolderPct?.toFixed(1)}% | Top-10: ${mintSecurity.top10HoldersPct.toFixed(1)}%`,
        threshold: `<= ${maxTop10HoldersPct}%`,
        reason: 'Holder distribution is within concentration threshold.',
      });
    }
  } else {
    gates.push({
      id: 'holder_concentration',
      name: 'Top-10 Holder Concentration',
      status: 'PASS',
      measured: 'High-holder / Native mint',
      threshold: `<= ${maxTop10HoldersPct}%`,
      reason: 'Canonical high-holder mint (e.g. SOL/USDC); exempt from micro-cap holder concentration trap.',
    });
  }

  // Gate 5: Pool Reserve Sanity & Spoof Detection
  if (!primaryPool) {
    gates.push({
      id: 'pool_sanity',
      name: 'CoinGecko Pool Reserve Sanity',
      status: 'WARN',
      measured: 'No indexed pool',
      threshold: 'Reserve >= $25k & clean turnover',
      reason: 'No deep Solana pool indexed for output token.',
    });
    riskScore += 18;
  } else if (primaryPool.reserveSuspect) {
    gates.push({
      id: 'pool_sanity',
      name: 'CoinGecko Pool Reserve Sanity',
      status: 'FAIL',
      measured: `TVL $${(primaryPool.reserveUsd / 1e6).toFixed(1)}M vs Vol $${(primaryPool.volume24hUsd / 1e6).toFixed(2)}M`,
      threshold: 'No spoofed/inflated reserve anomaly',
      reason: 'Pool exhibits classic inflated-reserve spoofing pattern (huge TVL with near-zero turnover).',
    });
    riskScore += 30;
  } else if (primaryPool.reserveUsd < 25_000) {
    gates.push({
      id: 'pool_sanity',
      name: 'CoinGecko Pool Reserve Sanity',
      status: 'WARN',
      measured: `TVL $${primaryPool.reserveUsd.toFixed(0)}`,
      threshold: '>= $25,000',
      reason: 'Thin pool liquidity — exit slippage may spike rapidly.',
    });
    riskScore += 15;
  } else {
    gates.push({
      id: 'pool_sanity',
      name: 'CoinGecko Pool Reserve Sanity',
      status: 'PASS',
      measured: `TVL $${Math.round(primaryPool.reserveUsd).toLocaleString('en-US')} (${primaryPool.dexId})`,
      threshold: '>= $25,000 & clean',
      reason: 'Primary Solana pool depth and turnover look healthy.',
    });
  }

  // Gate 6: Clip-Size AMM Price Impact
  if (estimatedAmmImpactBps > maxClipImpactBps) {
    gates.push({
      id: 'clip_impact',
      name: 'Estimated Clip-Size AMM Impact',
      status: 'FAIL',
      measured: `${estimatedAmmImpactBps.toFixed(1)} bps on $${notionalUsd.toFixed(0)} clip`,
      threshold: `<= ${maxClipImpactBps} bps`,
      reason: `Order size exceeds safe liquidity depth; split into ${Math.max(2, Math.ceil(estimatedAmmImpactBps / maxClipImpactBps))} smaller TWAP legs.`,
    });
    riskScore += 22;
  } else if (estimatedAmmImpactBps > maxClipImpactBps * 0.5) {
    gates.push({
      id: 'clip_impact',
      name: 'Estimated Clip-Size AMM Impact',
      status: 'WARN',
      measured: `${estimatedAmmImpactBps.toFixed(1)} bps on $${notionalUsd.toFixed(0)} clip`,
      threshold: `<= ${maxClipImpactBps} bps`,
      reason: 'Noticeable price impact for clip size; consider routing across multiple venues.',
    });
    riskScore += 8;
  } else {
    gates.push({
      id: 'clip_impact',
      name: 'Estimated Clip-Size AMM Impact',
      status: 'PASS',
      measured: `${estimatedAmmImpactBps.toFixed(1)} bps on $${notionalUsd.toFixed(0)} clip`,
      threshold: `<= ${maxClipImpactBps} bps`,
      reason: 'Clip size comfortably absorbed by primary pool depth.',
    });
  }

  // Gate 7: 24h Order-Flow Activity
  const totalTx = primaryPool ? primaryPool.txBuys24h + primaryPool.txSells24h : 0;
  if (primaryPool && (primaryPool.volume24hUsd < 1_000 || totalTx < 10)) {
    gates.push({
      id: 'order_flow',
      name: '24h On-Chain Order Flow',
      status: 'WARN',
      measured: `$${primaryPool.volume24hUsd.toFixed(0)} vol / ${totalTx} txs`,
      threshold: '>= $1,000 vol & >= 10 txs',
      reason: 'Near-dormant pool activity; quotes may be stale or manipulated.',
    });
    riskScore += 10;
  } else {
    gates.push({
      id: 'order_flow',
      name: '24h On-Chain Order Flow',
      status: 'PASS',
      measured: primaryPool
        ? `$${Math.round(primaryPool.volume24hUsd).toLocaleString('en-US')} vol / ${totalTx} txs`
        : 'N/A',
      threshold: '>= $1,000 vol & >= 10 txs',
      reason: 'Active two-sided trading activity verified on CoinGecko.',
    });
  }

  riskScore = Math.min(100, Math.max(0, riskScore));
  const hasFail = gates.some((g) => g.status === 'FAIL');
  const hasWarn = gates.some((g) => g.status === 'WARN');
  const verdict: GuardVerdict = hasFail || riskScore >= 55 ? 'BLOCK' : hasWarn || riskScore >= 20 ? 'WARN' : 'ALLOW';

  const recommendedAction =
    verdict === 'BLOCK'
      ? `BLOCK TRANSACTION: Do not sign. Failed gates: ${gates
          .filter((g) => g.status === 'FAIL')
          .map((g) => g.name)
          .join(', ')}.`
      : verdict === 'WARN'
        ? `PROCEED WITH CAUTION: Reduce clip size or confirm warnings (${gates
            .filter((g) => g.status === 'WARN')
            .map((g) => g.name)
            .join(', ')}).`
        : 'ALLOW TRANSACTION: Quote integrity, Solana on-chain authorities, and pool liquidity passed all 7 guardrails.';

  const timestamp = new Date().toISOString();
  const baseBody = {
    timestamp,
    verdict,
    riskScore,
    inputMint: req.inputMint,
    outputMint: req.outputMint,
    inputAmount: req.inputAmount,
    quotedOutAmount: req.quotedOutAmount,
    notionalUsd,
    impliedOutputPriceUsd,
    coingeckoMarketPriceUsd: outputMarketPriceUsd,
    priceGapBps,
    estimatedAmmImpactBps,
    primaryPool,
    mintSecurity,
    gates,
    recommendedAction,
    citations,
    attribution: COINGECKO_ATTRIBUTION,
  };
  const { receiptId, sha256 } = fingerprintPayload(baseBody);

  return { receiptId, sha256, ...baseBody };
}

export async function runSwapGuard(
  req: SwapGuardRequest,
  cg: CoinGeckoAgentClient,
  solana: SolanaGuardRpcClient,
  override?: { apiKey?: string; tier?: ApiTier }
): Promise<SwapGuardReceipt> {
  const inputMint = req.inputMint.trim() || USDC_MINT;
  const outputMint = req.outputMint.trim();

  const [priceRes, poolsRes, secRes] = await Promise.all([
    cg.getSimplePrices([inputMint, outputMint, SOL_MINT], override),
    cg.getTokenPools(outputMint, override).catch(() => ({
      pools: [] as PoolRecord[],
      citation: {
        source: 'coingecko_api' as const,
        endpointOrMethod: `/networks/solana/tokens/${outputMint}/pools`,
        fetchedAt: new Date().toISOString(),
        detail: 'No Solana pools indexed',
      },
    })),
    solana.inspectMintSecurity(outputMint, true),
  ]);

  const inputPriceUsd = STABLECOIN_MINTS.has(inputMint)
    ? 1
    : priceRes.prices[inputMint] ?? 0;

  const cleanPools = poolsRes.pools.filter((p) => !p.reserveSuspect);
  const primaryPool =
    cleanPools.sort((a, b) => b.volume24hUsd - a.volume24hUsd)[0] ??
    poolsRes.pools[0] ??
    null;

  const outputMarketPriceUsd =
    priceRes.prices[outputMint] ??
    (primaryPool && primaryPool.baseTokenAddress === outputMint ? primaryPool.basePriceUsd : 0);

  const citations: DataCitation[] = [priceRes.citation, poolsRes.citation, ...secRes.citations];

  return evaluateSwapGuardGates({
    req: { ...req, inputMint, outputMint },
    inputPriceUsd,
    outputMarketPriceUsd,
    primaryPool,
    mintSecurity: secRes.security,
    citations,
  });
}
