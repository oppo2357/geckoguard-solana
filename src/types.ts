export type ApiTier = 'pro' | 'demo' | 'public';

export type GuardVerdict = 'ALLOW' | 'WARN' | 'BLOCK';

export interface DataCitation {
  source: 'coingecko_api' | 'solana_rpc';
  endpointOrMethod: string;
  slot?: number | null;
  fetchedAt: string;
  detail: string;
}

export interface OnChainMintSecurity {
  mintAddress: string;
  verifiedOnChain: boolean;
  slot: number | null;
  tokenProgram: 'SPL Token' | 'Token-2022' | 'Unknown';
  decimals: number;
  totalSupplyUi: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  top1HolderPct: number | null;
  top10HoldersPct: number | null;
  largestAccountsCount: number;
  error?: string;
}

export interface PoolRecord {
  address: string;
  name: string;
  dexId: string;
  baseSymbol: string;
  quoteSymbol: string;
  baseTokenAddress: string;
  quoteTokenAddress: string;
  basePriceUsd: number;
  reserveUsd: number;
  volume24hUsd: number;
  priceChange24hPct: number;
  txBuys24h: number;
  txSells24h: number;
  poolCreatedAt: string | null;
  ageMinutes: number | null;
  turnover24h: number;
  reserveSuspect: boolean;
}

export interface GuardGateResult {
  id: string;
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  measured: string;
  threshold: string;
  reason: string;
}

export interface SwapGuardRequest {
  inputMint: string;
  outputMint: string;
  inputAmount: number;
  quotedOutAmount: number;
  maxPriceGapBps?: number;
  maxClipImpactBps?: number;
  maxTop10HoldersPct?: number;
  allowMintAuthority?: boolean;
  allowFreezeAuthority?: boolean;
}

export interface SwapGuardReceipt {
  receiptId: string;
  sha256: string;
  timestamp: string;
  verdict: GuardVerdict;
  riskScore: number; // 0 (safest) to 100 (critical block)
  inputMint: string;
  outputMint: string;
  inputAmount: number;
  quotedOutAmount: number;
  notionalUsd: number;
  impliedOutputPriceUsd: number;
  coingeckoMarketPriceUsd: number;
  priceGapBps: number;
  estimatedAmmImpactBps: number;
  primaryPool: PoolRecord | null;
  mintSecurity: OnChainMintSecurity;
  gates: GuardGateResult[];
  recommendedAction: string;
  citations: DataCitation[];
  attribution: string;
}

export interface TokenDueDiligenceReport {
  receiptId: string;
  sha256: string;
  timestamp: string;
  query: string;
  tokenAddress: string;
  symbol: string;
  priceUsd: number;
  totalLiquidTvlUsd: number;
  totalVolume24hUsd: number;
  poolCount: number;
  verdict: GuardVerdict;
  riskScore: number;
  mintSecurity: OnChainMintSecurity;
  topPools: PoolRecord[];
  gates: GuardGateResult[];
  groundedMemoMarkdown: string;
  citations: DataCitation[];
  attribution: string;
}

export interface TreasuryHolding {
  mint: string;
  symbol: string;
  category: 'stablecoin' | 'major' | 'long_tail';
  balanceUi: number;
  priceUsd: number;
  valueUsd: number;
  allocationPct: number;
  bestPoolReserveUsd: number | null;
  estimatedExitImpactBps: number | null;
}

export interface TreasuryPolicy {
  minStablecoinPct: number;
  maxSingleAssetPct: number;
  maxLongTailPct: number;
  monthlyBurnUsd: number;
  minRunwayMonths: number;
}

export interface RebalanceLeg {
  action: 'REDUCE' | 'INCREASE';
  assetSymbol: string;
  mint: string;
  targetDeltaUsd: number;
  recommendedChunks: number;
  estimatedImpactBpsPerChunk: number;
  rationale: string;
}

export interface TreasuryAuditReport {
  receiptId: string;
  sha256: string;
  timestamp: string;
  walletAddress: string;
  solanaSlot: number | null;
  totalNavUsd: number;
  stablecoinUsd: number;
  stablecoinPct: number;
  longTailUsd: number;
  longTailPct: number;
  runwayMonths: number | null;
  verdict: GuardVerdict;
  policy: TreasuryPolicy;
  breaches: GuardGateResult[];
  holdings: TreasuryHolding[];
  rebalanceProposal: RebalanceLeg[];
  squadsMemoMarkdown: string;
  citations: DataCitation[];
  attribution: string;
}

export interface ScreenedPoolItem {
  pool: PoolRecord;
  mintSecurity: OnChainMintSecurity | null;
  verdict: GuardVerdict;
  riskScore: number;
  reasons: string[];
}

export interface NewPoolScoutReport {
  receiptId: string;
  sha256: string;
  timestamp: string;
  scannedPools: number;
  passedCount: number;
  warnCount: number;
  blockedCount: number;
  rules: {
    minReserveUsd: number;
    minVolume24hUsd: number;
    minBuyRatioPct: number;
    requireRevokedMintAuth: boolean;
    requireRevokedFreezeAuth: boolean;
  };
  candidates: ScreenedPoolItem[];
  rejectedSample: ScreenedPoolItem[];
  digestMarkdown: string;
  citations: DataCitation[];
  attribution: string;
}

export interface DecisionLogEntry {
  receiptId: string;
  sha256: string;
  timestamp: string;
  tool: 'guard_solana_swap' | 'due_diligence_solana_token' | 'audit_solana_treasury' | 'scout_new_solana_pools';
  subject: string;
  verdict: GuardVerdict;
  riskScore: number;
  summary: string;
}
