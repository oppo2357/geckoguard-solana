import type { ApiTier, DataCitation, PoolRecord } from '../types.js';

export const COINGECKO_ATTRIBUTION = 'Data by CoinGecko API (https://www.coingecko.com/en/api)';

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
  url: string;
  fetchedAt: string;
}

function parseNum(val: unknown, fallback = 0): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const n = Number.parseFloat(val);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function stripNet(id: string): string {
  return id.startsWith('solana_') ? id.slice(7) : id;
}

function parsePool(raw: any): PoolRecord {
  const a = raw?.attributes ?? {};
  const r = raw?.relationships ?? {};
  const name = String(a.name ?? 'UNKNOWN / UNKNOWN');
  const [rawBase, rawQuote] = name.split('/').map((s: string) => s.trim());
  const baseSymbol = (rawBase || 'BASE').split(/\s+/)[0];
  const quoteSymbol = (rawQuote || 'QUOTE').split(/\s+/)[0];
  const address = String(a.address ?? stripNet(String(raw?.id ?? '')));
  const reserveUsd = parseNum(a.reserve_in_usd, 0);
  const volume24hUsd = parseNum(a.volume_usd?.h24, 0);
  const turnover24h = reserveUsd > 0 ? volume24hUsd / reserveUsd : 0;
  const reserveSuspect = reserveUsd >= 50_000_000 && turnover24h < 0.02;

  const createdStr = typeof a.pool_created_at === 'string' ? a.pool_created_at : null;
  let ageMinutes: number | null = null;
  if (createdStr) {
    const ts = Date.parse(createdStr);
    if (Number.isFinite(ts)) {
      ageMinutes = Math.max(0, (Date.now() - ts) / 60_000);
    }
  }

  return {
    address,
    name,
    dexId: String(r?.dex?.data?.id ?? 'solana-dex'),
    baseSymbol,
    quoteSymbol,
    baseTokenAddress: stripNet(String(r?.base_token?.data?.id ?? '')),
    quoteTokenAddress: stripNet(String(r?.quote_token?.data?.id ?? '')),
    basePriceUsd: parseNum(a.base_token_price_usd, 0),
    reserveUsd,
    volume24hUsd,
    priceChange24hPct: parseNum(a.price_change_percentage?.h24, 0),
    txBuys24h: parseNum(a.transactions?.h24?.buys, 0),
    txSells24h: parseNum(a.transactions?.h24?.sells, 0),
    poolCreatedAt: createdStr,
    ageMinutes,
    turnover24h,
    reserveSuspect,
  };
}

export class CoinGeckoAgentClient {
  private readonly apiKey: string;
  private readonly tier: ApiTier;
  private readonly cache = new Map<string, CacheEntry<any>>();
  private readonly cacheTtlMs = 150_000;

  constructor(opts?: { apiKey?: string; tier?: ApiTier }) {
    this.apiKey = (opts?.apiKey ?? process.env.COINGECKO_API_KEY ?? '').trim();
    const t = (opts?.tier ?? process.env.COINGECKO_API_TIER ?? '').trim().toLowerCase();
    if (this.apiKey && (t === 'pro' || t === 'analyst' || t === 'lite')) this.tier = 'pro';
    else if (this.apiKey && t === 'demo') this.tier = 'demo';
    else if (this.apiKey) this.tier = 'pro';
    else this.tier = 'public';
  }

  getActiveTier(): ApiTier {
    return this.tier;
  }

  private buildReq(path: string, override?: { apiKey?: string; tier?: ApiTier }): {
    url: string;
    headers: Record<string, string>;
    tier: ApiTier;
  } {
    const key = (override?.apiKey ?? this.apiKey).trim();
    const tier: ApiTier = key ? (override?.tier ?? (this.tier === 'public' ? 'pro' : this.tier)) : 'public';
    const clean = path.startsWith('/') ? path : `/${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': 'GeckoGuard-Solana-Agent/1.0',
    };

    if (tier === 'pro' && key) {
      headers['x-cg-pro-api-key'] = key;
      return { url: `https://pro-api.coingecko.com/api/v3/onchain${clean}`, headers, tier };
    }
    if (tier === 'demo' && key) {
      headers['x-cg-demo-api-key'] = key;
      return { url: `https://api.coingecko.com/api/v3/onchain${clean}`, headers, tier };
    }
    return { url: `https://api.geckoterminal.com/api/v2${clean}`, headers, tier: 'public' };
  }

  private async fetchWithCitation<T>(
    path: string,
    detail: string,
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ data: T; citation: DataCitation }> {
    const req = this.buildReq(path, override);
    const cacheKey = `${req.tier}:${req.url}`;
    const now = Date.now();
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return {
        data: hit.value as T,
        citation: {
          source: 'coingecko_api',
          endpointOrMethod: path,
          fetchedAt: hit.fetchedAt,
          detail,
        },
      };
    }

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(req.url, { headers: req.headers, signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        if ((res.status === 401 || res.status === 403) && req.tier !== 'public') {
          const fbUrl = `https://api.geckoterminal.com/api/v2${path.startsWith('/') ? path : `/${path}`}`;
          const fbRes = await fetch(fbUrl, {
            headers: { Accept: 'application/json', 'User-Agent': 'GeckoGuard-Solana-Agent/1.0' },
            signal: AbortSignal.timeout(15_000),
          });
          if (fbRes.ok) {
            const fbJson = (await fbRes.json()) as T;
            const fetchedAt = new Date().toISOString();
            this.cache.set(cacheKey, { expiresAt: Date.now() + this.cacheTtlMs, value: fbJson, url: fbUrl, fetchedAt });
            return {
              data: fbJson,
              citation: { source: 'coingecko_api', endpointOrMethod: path, fetchedAt, detail },
            };
          }
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`CoinGecko API HTTP ${res.status}: ${text.slice(0, 140)}`);
        }
        const json = (await res.json()) as T;
        const fetchedAt = new Date().toISOString();
        this.cache.set(cacheKey, { expiresAt: Date.now() + this.cacheTtlMs, value: json, url: req.url, fetchedAt });
        return {
          data: json,
          citation: { source: 'coingecko_api', endpointOrMethod: path, fetchedAt, detail },
        };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < 2) await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
      }
    }
    throw lastErr ?? new Error('CoinGecko API request failed');
  }

  async getSimplePrices(
    mints: string[],
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ prices: Record<string, number>; citation: DataCitation }> {
    const clean = [...new Set(mints.map((m) => stripNet(m.trim())).filter(Boolean))].slice(0, 30);
    if (clean.length === 0) {
      return {
        prices: {},
        citation: {
          source: 'coingecko_api',
          endpointOrMethod: '/simple/networks/solana/token_price',
          fetchedAt: new Date().toISOString(),
          detail: 'Empty mint list',
        },
      };
    }
    const path = `/simple/networks/solana/token_price/${encodeURIComponent(clean.join(','))}`;
    const { data, citation } = await this.fetchWithCitation<any>(
      path,
      `Spot USD prices for ${clean.length} Solana mint(s)`,
      override
    );
    const raw = data?.data?.attributes?.token_prices ?? {};
    const prices: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) {
      const n = parseNum(v, 0);
      if (n > 0) prices[k] = n;
    }
    return { prices, citation };
  }

  async getTokenPools(
    mintAddress: string,
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
    const clean = stripNet(mintAddress.trim());
    const path = `/networks/solana/tokens/${encodeURIComponent(clean)}/pools?page=1`;
    const { data, citation } = await this.fetchWithCitation<any>(
      path,
      `Active Solana DEX pools for token ${clean.slice(0, 8)}...`,
      override
    );
    const items: any[] = Array.isArray(data?.data) ? data.data : [];
    return { pools: items.map(parsePool), citation };
  }

  async searchPools(
    query: string,
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
    const path = `/search/pools?query=${encodeURIComponent(query.trim())}&network=solana&page=1`;
    const { data, citation } = await this.fetchWithCitation<any>(
      path,
      `Solana pool search for "${query.trim()}"`,
      override
    );
    const items: any[] = Array.isArray(data?.data) ? data.data : [];
    return { pools: items.map(parsePool), citation };
  }

  async getNewPools(
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
    const path = '/networks/solana/new_pools?page=1';
    const { data, citation } = await this.fetchWithCitation<any>(
      path,
      'Newly created Solana DEX pools feed',
      override
    );
    const items: any[] = Array.isArray(data?.data) ? data.data : [];
    return { pools: items.map(parsePool), citation };
  }

  async getTrendingPools(
    override?: { apiKey?: string; tier?: ApiTier }
  ): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
    const path = '/networks/solana/trending_pools?page=1';
    const { data, citation } = await this.fetchWithCitation<any>(
      path,
      'Trending Solana DEX pools feed',
      override
    );
    const items: any[] = Array.isArray(data?.data) ? data.data : [];
    return { pools: items.map(parsePool), citation };
  }
}
