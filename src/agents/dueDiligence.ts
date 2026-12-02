import { COINGECKO_ATTRIBUTION, CoinGeckoAgentClient } from '../clients/coingecko.js';
import {
  isValidSolanaAddress,
  SolanaGuardRpcClient,
  STABLECOIN_MINTS,
} from '../clients/solana.js';
import { fingerprintPayload } from '../decisionLog.js';
import type {
  ApiTier,
  DataCitation,
  GuardGateResult,
  GuardVerdict,
  PoolRecord,
  TokenDueDiligenceReport,
} from '../types.js';

export async function runTokenDueDiligence(
  queryOrMint: string,
  cg: CoinGeckoAgentClient,
  solana: SolanaGuardRpcClient,
  override?: { apiKey?: string; tier?: ApiTier }
): Promise<TokenDueDiligenceReport> {
  const query = queryOrMint.trim();
  if (!query) throw new Error('Token symbol or Solana mint address is required.');

  const citations: DataCitation[] = [];
  let tokenAddress = query;
  let pools: PoolRecord[] = [];

  if (isValidSolanaAddress(query)) {
    const res = await cg.getTokenPools(query, override);
    pools = res.pools;
    citations.push(res.citation);
  } else {
    const search = await cg.searchPools(query, override);
    citations.push(search.citation);
    const nonSuspect = search.pools.filter((p) => !p.reserveSuspect);
    const best = (nonSuspect.length > 0 ? nonSuspect : search.pools)[0];
    if (!best || !best.baseTokenAddress) {
      throw new Error(`No Solana token pools found on CoinGecko for "${query}".`);
    }
    tokenAddress = best.baseTokenAddress;
    const tokenPools = await cg.getTokenPools(tokenAddress, override).catch(() => ({
      pools: search.pools.filter((p) => p.baseTokenAddress === tokenAddress),
      citation: search.citation,
    }));
    pools = tokenPools.pools.length > 0 ? tokenPools.pools : search.pools.slice(0, 6);
    if (tokenPools.citation !== search.citation) citations.push(tokenPools.citation);
  }

  const [priceRes, secRes] = await Promise.all([
    cg.getSimplePrices([tokenAddress], override),
    solana.inspectMintSecurity(tokenAddress, true),
  ]);
  citations.push(priceRes.citation, ...secRes.citations);

  const cleanPools = pools.filter((p) => !p.reserveSuspect).sort((a, b) => b.volume24hUsd - a.volume24hUsd);
  const topPools = (cleanPools.length > 0 ? cleanPools : pools).slice(0, 6);
  const primary = topPools[0];
  const symbol = primary?.baseTokenAddress === tokenAddress ? primary.baseSymbol : query.toUpperCase();
  const priceUsd = priceRes.prices[tokenAddress] ?? primary?.basePriceUsd ?? 0;
  const totalLiquidTvlUsd = cleanPools.reduce((acc, p) => acc + p.reserveUsd, 0);
  const totalVolume24hUsd = cleanPools.reduce((acc, p) => acc + p.volume24hUsd, 0);

  const sec = secRes.security;
  const gates: GuardGateResult[] = [];
  let riskScore = 0;

  // 1. Mint authority
  if (!sec.verifiedOnChain) {
    gates.push({
      id: 'mint_verified',
      name: 'On-Chain Mint Account',
      status: 'FAIL',
      measured: 'Unverified',
      threshold: 'Valid SPL/Token-2022 Mint',
      reason: sec.error ?? 'Could not parse SPL mint on Solana mainnet.',
    });
    riskScore += 30;
  } else if (sec.mintAuthority && !STABLECOIN_MINTS.has(tokenAddress)) {
    gates.push({
      id: 'mint_authority',
      name: 'Mint Authority',
      status: 'FAIL',
      measured: `ACTIVE (${sec.mintAuthority.slice(0, 8)}...)`,
      threshold: 'Revoked (null)',
      reason: 'Supply can be inflated unilaterally.',
    });
    riskScore += 30;
  } else {
    gates.push({
      id: 'mint_authority',
      name: 'Mint Authority',
      status: 'PASS',
      measured: sec.mintAuthority ? 'Authorized Stablecoin' : 'Revoked (null)',
      threshold: 'Revoked (null)',
      reason: 'Fixed / non-inflatable supply verified on Solana mainnet.',
    });
  }

  // 2. Freeze authority
  if (sec.verifiedOnChain && sec.freezeAuthority && !STABLECOIN_MINTS.has(tokenAddress)) {
    gates.push({
      id: 'freeze_authority',
      name: 'Freeze Authority',
      status: 'FAIL',
      measured: `ACTIVE (${sec.freezeAuthority.slice(0, 8)}...)`,
      threshold: 'Revoked (null)',
      reason: 'Issuer can freeze holder token accounts.',
    });
    riskScore += 30;
  } else if (sec.verifiedOnChain) {
    gates.push({
      id: 'freeze_authority',
      name: 'Freeze Authority',
      status: 'PASS',
      measured: sec.freezeAuthority ? 'Regulated Issuer' : 'Revoked (null)',
      threshold: 'Revoked (null)',
      reason: 'No arbitrary wallet freeze authority.',
    });
  }

  // 3. Holder concentration
  if (sec.top10HoldersPct !== null) {
    const high = sec.top10HoldersPct > 65;
    gates.push({
      id: 'holders',
      name: 'Top-10 Concentration',
      status: high ? 'WARN' : 'PASS',
      measured: `Top-1 ${sec.top1HolderPct?.toFixed(1)}% · Top-10 ${sec.top10HoldersPct.toFixed(1)}%`,
      threshold: '<= 65%',
      reason: high
        ? 'Concentrated top accounts; inspect whether largest holders are DEX vaults or insider wallets.'
        : 'Healthy top-10 distribution on Solana mainnet.',
    });
    if (high) riskScore += 18;
  }

  // 4. Liquidity depth
  if (totalLiquidTvlUsd < 25_000) {
    gates.push({
      id: 'liquidity',
      name: 'Clean Solana Liquidity',
      status: totalLiquidTvlUsd < 5_000 ? 'FAIL' : 'WARN',
      measured: `$${Math.round(totalLiquidTvlUsd).toLocaleString('en-US')} across ${cleanPools.length} clean pool(s)`,
      threshold: '>= $25,000',
      reason: 'Shallow on-chain liquidity increases slippage and exit risk.',
    });
    riskScore += totalLiquidTvlUsd < 5_000 ? 25 : 15;
  } else {
    gates.push({
      id: 'liquidity',
      name: 'Clean Solana Liquidity',
      status: 'PASS',
      measured: `$${Math.round(totalLiquidTvlUsd).toLocaleString('en-US')} across ${cleanPools.length} clean pool(s)`,
      threshold: '>= $25,000',
      reason: 'Substantial verifiable DEX depth indexed by CoinGecko.',
    });
  }

  // 5. Suspect pools warning
  const suspectCount = pools.filter((p) => p.reserveSuspect).length;
  if (suspectCount > 0) {
    gates.push({
      id: 'suspect_pools',
      name: 'Spoofed Reserve Filter',
      status: 'WARN',
      measured: `${suspectCount} suspect pool(s) excluded`,
      threshold: '0 spoofed pools',
      reason: 'Excluded pools with abnormal TVL-to-volume ratios from liquidity totals.',
    });
    riskScore += 8;
  }

  riskScore = Math.min(100, riskScore);
  const verdict: GuardVerdict =
    gates.some((g) => g.status === 'FAIL') || riskScore >= 55
      ? 'BLOCK'
      : gates.some((g) => g.status === 'WARN') || riskScore >= 20
        ? 'WARN'
        : 'ALLOW';

  const timestamp = new Date().toISOString();
  const groundedMemoMarkdown = [
    `# Grounded Token Due-Diligence Memo: ${symbol}`,
    `- **Verdict**: \`${verdict}\` (Risk Score: **${riskScore}/100**) · Generated ${timestamp}`,
    `- **Solana Mint**: \`${tokenAddress}\` (${sec.tokenProgram}, decimals: ${sec.decimals}, Solana slot: ${sec.slot ?? 'N/A'})`,
    `- **Live Spot Price**: $${priceUsd >= 1 ? priceUsd.toFixed(4) : priceUsd.toPrecision(5)} *(Source: CoinGecko Onchain API)*`,
    `- **Clean Solana TVL**: $${Math.round(totalLiquidTvlUsd).toLocaleString('en-US')} across ${cleanPools.length} pool(s) | **24h Volume**: $${Math.round(totalVolume24hUsd).toLocaleString('en-US')}`,
    `- **On-Chain Authorities**: Mint Authority = \`${sec.mintAuthority ?? 'REVOKED (null)'}\` | Freeze Authority = \`${sec.freezeAuthority ?? 'REVOKED (null)'}\``,
    sec.top10HoldersPct !== null
      ? `- **Holder Concentration (Solana RPC)**: Top-1 = **${sec.top1HolderPct?.toFixed(2)}%** | Top-10 = **${sec.top10HoldersPct.toFixed(2)}%**`
      : `- **Holder Concentration**: Canonical high-holder asset`,
    ``,
    `## Top Clean Solana Venues`,
    ...topPools.slice(0, 4).map(
      (p) =>
        `- **${p.name}** (\`${p.dexId}\`): TVL $${Math.round(p.reserveUsd).toLocaleString('en-US')} · 24h Vol $${Math.round(p.volume24hUsd).toLocaleString('en-US')} · 24h Δ ${p.priceChange24hPct >= 0 ? '+' : ''}${p.priceChange24hPct.toFixed(2)}%`
    ),
    ``,
    `> ${COINGECKO_ATTRIBUTION} · Verified on-chain via Solana Mainnet JSON-RPC.`,
  ].join('\n');

  const baseBody = {
    timestamp,
    query,
    tokenAddress,
    symbol,
    priceUsd,
    totalLiquidTvlUsd,
    totalVolume24hUsd,
    poolCount: pools.length,
    verdict,
    riskScore,
    mintSecurity: sec,
    topPools,
    gates,
    groundedMemoMarkdown,
    citations,
    attribution: COINGECKO_ATTRIBUTION,
  };
  const { receiptId, sha256 } = fingerprintPayload(baseBody);
  return { receiptId, sha256, ...baseBody };
}
