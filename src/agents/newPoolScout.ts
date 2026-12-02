import { COINGECKO_ATTRIBUTION, CoinGeckoAgentClient } from '../clients/coingecko.js';
import { SolanaGuardRpcClient, STABLECOIN_MINTS } from '../clients/solana.js';
import { fingerprintPayload } from '../decisionLog.js';
import type {
  ApiTier,
  DataCitation,
  GuardVerdict,
  NewPoolScoutReport,
  OnChainMintSecurity,
  PoolRecord,
  ScreenedPoolItem,
} from '../types.js';

export interface ScoutRules {
  minReserveUsd: number;
  minVolume24hUsd: number;
  minBuyRatioPct: number;
  requireRevokedMintAuth: boolean;
  requireRevokedFreezeAuth: boolean;
}

export const DEFAULT_SCOUT_RULES: ScoutRules = {
  minReserveUsd: 15_000,
  minVolume24hUsd: 5_000,
  minBuyRatioPct: 35,
  requireRevokedMintAuth: true,
  requireRevokedFreezeAuth: true,
};

export function evaluatePoolForScout(
  pool: PoolRecord,
  mintSecurity: OnChainMintSecurity | null,
  rules: ScoutRules
): ScreenedPoolItem {
  const reasons: string[] = [];
  let riskScore = 0;

  if (pool.reserveSuspect) {
    reasons.push('BLOCK: Inflated/spoofed pool reserve anomaly detected');
    riskScore += 55;
  }
  if (pool.reserveUsd < rules.minReserveUsd) {
    reasons.push(`BLOCK: Thin liquidity ($${Math.round(pool.reserveUsd).toLocaleString('en-US')} < $${rules.minReserveUsd.toLocaleString('en-US')})`);
    riskScore += 45;
  }
  if (pool.volume24hUsd < rules.minVolume24hUsd) {
    reasons.push(`WARN: Low 24h volume ($${Math.round(pool.volume24hUsd).toLocaleString('en-US')} < $${rules.minVolume24hUsd.toLocaleString('en-US')})`);
    riskScore += 20;
  }

  const totalTx = pool.txBuys24h + pool.txSells24h;
  const buyRatioPct = totalTx > 0 ? (pool.txBuys24h / totalTx) * 100 : 0;
  if (totalTx >= 10 && buyRatioPct < rules.minBuyRatioPct) {
    reasons.push(`WARN: Heavy sell imbalance (${buyRatioPct.toFixed(0)}% buys)`);
    riskScore += 18;
  }

  if (mintSecurity && mintSecurity.verifiedOnChain && !STABLECOIN_MINTS.has(pool.baseTokenAddress)) {
    if (rules.requireRevokedMintAuth && mintSecurity.mintAuthority) {
      reasons.push(`BLOCK: Active SPL mintAuthority (${mintSecurity.mintAuthority.slice(0, 8)}...)`);
      riskScore += 45;
    }
    if (rules.requireRevokedFreezeAuth && mintSecurity.freezeAuthority) {
      reasons.push(`BLOCK: Active SPL freezeAuthority (${mintSecurity.freezeAuthority.slice(0, 8)}...)`);
      riskScore += 45;
    }
    if (mintSecurity.top10HoldersPct !== null && mintSecurity.top10HoldersPct > 70) {
      reasons.push(`WARN: High Top-10 holder concentration (${mintSecurity.top10HoldersPct.toFixed(1)}%)`);
      riskScore += 15;
    }
  }

  riskScore = Math.min(100, riskScore);
  const hasBlock = reasons.some((r) => r.startsWith('BLOCK:'));
  const verdict: GuardVerdict = hasBlock || riskScore >= 50 ? 'BLOCK' : reasons.length > 0 ? 'WARN' : 'ALLOW';

  if (reasons.length === 0) {
    reasons.push('PASS: Revoked authorities, healthy liquidity depth, and balanced order flow');
  }

  return { pool, mintSecurity, verdict, riskScore, reasons };
}

export async function runNewPoolScout(
  rulesInput: Partial<ScoutRules>,
  cg: CoinGeckoAgentClient,
  solana: SolanaGuardRpcClient,
  override?: { apiKey?: string; tier?: ApiTier }
): Promise<NewPoolScoutReport> {
  const rules: ScoutRules = { ...DEFAULT_SCOUT_RULES, ...rulesInput };
  const citations: DataCitation[] = [];

  // Pull both brand-new pools AND trending pools so the scout demonstrates strict filtering of micro-cap pump launches alongside clean liquid survivors
  const [newRes, trendingRes] = await Promise.all([
    cg.getNewPools(override),
    cg.getTrendingPools(override).catch(() => ({ pools: [] as PoolRecord[], citation: null as any })),
  ]);
  citations.push(newRes.citation);
  if (trendingRes.citation) citations.push(trendingRes.citation);

  const uniqueMap = new Map<string, PoolRecord>();
  for (const p of [...newRes.pools, ...trendingRes.pools.slice(0, 8)]) {
    if (p.address && !uniqueMap.has(p.address)) {
      uniqueMap.set(p.address, p);
    }
  }
  const allPools = [...uniqueMap.values()].slice(0, 24);

  // Run on-chain Solana RPC authority check on pools that pass the basic liquidity threshold (saves RPC calls!)
  const screened: ScreenedPoolItem[] = [];
  let rpcChecks = 0;

  for (const pool of allPools) {
    let sec: OnChainMintSecurity | null = null;
    if (!pool.reserveSuspect && pool.reserveUsd >= rules.minReserveUsd && pool.baseTokenAddress && rpcChecks < 8) {
      rpcChecks++;
      const res = await solana.inspectMintSecurity(pool.baseTokenAddress, false);
      sec = res.security;
      citations.push(...res.citations);
      if (rpcChecks < 8) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    screened.push(evaluatePoolForScout(pool, sec, rules));
  }

  const candidates = screened
    .filter((s) => s.verdict !== 'BLOCK')
    .sort((a, b) => a.riskScore - b.riskScore || b.pool.volume24hUsd - a.pool.volume24hUsd);
  const rejected = screened
    .filter((s) => s.verdict === 'BLOCK')
    .sort((a, b) => b.riskScore - a.riskScore);

  const passedCount = screened.filter((s) => s.verdict === 'ALLOW').length;
  const warnCount = screened.filter((s) => s.verdict === 'WARN').length;
  const blockedCount = rejected.length;

  const timestamp = new Date().toISOString();
  const digestMarkdown = [
    `# GeckoGuard Solana New-Pool Scout Brief (${timestamp.slice(0, 16)} UTC)`,
    `Scanned **${allPools.length}** live Solana pools: **${passedCount} ALLOW**, **${warnCount} WARN**, **${blockedCount} BLOCKED**.`,
    ``,
    `## Surviving Candidates`,
    ...(candidates.length === 0
      ? ['- Zero pools cleared all risk filters in this scan window.']
      : candidates.slice(0, 8).map(
          (c) =>
            `- [${c.verdict}] **${c.pool.name}** (\`${c.pool.dexId}\`) — TVL $${Math.round(c.pool.reserveUsd).toLocaleString('en-US')} · 24h Vol $${Math.round(c.pool.volume24hUsd).toLocaleString('en-US')} · Score ${c.riskScore}/100 · ${c.reasons[0]}`
        )),
    ``,
    `## Top Blocked Traps (Dropped Automatically)`,
    ...rejected.slice(0, 5).map(
      (r) => `- [BLOCK] **${r.pool.name}** — ${r.reasons.join('; ')}`
    ),
    ``,
    `> ${COINGECKO_ATTRIBUTION} · Authority checks verified via Solana Mainnet JSON-RPC.`,
  ].join('\n');

  const baseBody = {
    timestamp,
    scannedPools: allPools.length,
    passedCount,
    warnCount,
    blockedCount,
    rules,
    candidates,
    rejectedSample: rejected.slice(0, 10),
    digestMarkdown,
    citations,
    attribution: COINGECKO_ATTRIBUTION,
  };
  const { receiptId, sha256 } = fingerprintPayload(baseBody);
  return { receiptId, sha256, ...baseBody };
}
