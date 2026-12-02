import type { DataCitation, OnChainMintSecurity } from '../types.js';

export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

export const KNOWN_SYMBOLS: Record<string, string> = {
  [SOL_MINT]: 'SOL',
  [USDC_MINT]: 'USDC',
  [USDT_MINT]: 'USDT',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 'JUP',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'BONK',
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: 'WIF',
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': 'RAY',
  orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE: 'ORCA',
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: 'mSOL',
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: 'JitoSOL',
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo': 'PYUSD',
  USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA: 'USDS',
};

export const STABLECOIN_MINTS = new Set([
  USDC_MINT,
  USDT_MINT,
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA', // USDS
]);

export const MAJOR_MINTS = new Set([
  SOL_MINT,
  'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',
  'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
  'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // wBTC
  '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // wETH
]);

export function isValidSolanaAddress(addr: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr.trim());
}

export interface WalletTokenBalance {
  mint: string;
  balanceUi: number;
  decimals: number;
}

export class SolanaGuardRpcClient {
  private readonly rpcUrl: string;

  constructor(rpcUrl?: string) {
    this.rpcUrl = (rpcUrl ?? process.env.SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com').trim();
  }

  getRpcUrl(): string {
    return this.rpcUrl;
  }

  private async rpcCall<T>(method: string, params: unknown[] = []): Promise<T> {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(this.rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 && attempt < 2) {
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        lastErr = new Error(`Solana RPC HTTP ${res.status}`);
        continue;
      }
      const json: any = await res.json();
      if (json?.error) {
        if (json.error.code === 429 && attempt < 2) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          continue;
        }
        throw new Error(`Solana RPC error (${json.error.code}): ${json.error.message}`);
      }
      return json.result as T;
    }
    throw lastErr ?? new Error('Solana RPC call failed');
  }

  async getSlot(): Promise<number> {
    return this.rpcCall<number>('getSlot');
  }

  /**
   * Reads live SPL Mint / Token-2022 account metadata AND top-holder concentration directly
   * from Solana Mainnet RPC (`getAccountInfo` + `getTokenLargestAccounts`).
   */
  async inspectMintSecurity(
    mintAddress: string,
    includeHolders = true
  ): Promise<{ security: OnChainMintSecurity; citations: DataCitation[] }> {
    const clean = mintAddress.trim();
    const citations: DataCitation[] = [];

    if (!isValidSolanaAddress(clean)) {
      return {
        security: {
          mintAddress: clean,
          verifiedOnChain: false,
          slot: null,
          tokenProgram: 'Unknown',
          decimals: 0,
          totalSupplyUi: 0,
          mintAuthority: null,
          freezeAuthority: null,
          top1HolderPct: null,
          top10HoldersPct: null,
          largestAccountsCount: 0,
          error: 'Invalid Solana base58 mint address',
        },
        citations,
      };
    }

    // Native wrapped SOL is the canonical system wrapped mint
    if (clean === SOL_MINT) {
      const slot = await this.getSlot().catch(() => null);
      citations.push({
        source: 'solana_rpc',
        endpointOrMethod: 'getSlot (Native Wrapped SOL)',
        slot,
        fetchedAt: new Date().toISOString(),
        detail: 'Canonical Native Wrapped SOL mint (no arbitrary inflation or freeze authority)',
      });
      return {
        security: {
          mintAddress: clean,
          verifiedOnChain: true,
          slot,
          tokenProgram: 'SPL Token',
          decimals: 9,
          totalSupplyUi: 0,
          mintAuthority: null,
          freezeAuthority: null,
          top1HolderPct: null,
          top10HoldersPct: null,
          largestAccountsCount: 0,
        },
        citations,
      };
    }

    try {
      const acctRes: any = await this.rpcCall('getAccountInfo', [clean, { encoding: 'jsonParsed' }]);
      const slot = Number(acctRes?.context?.slot ?? 0) || null;
      const val = acctRes?.value;
      citations.push({
        source: 'solana_rpc',
        endpointOrMethod: `getAccountInfo(${clean.slice(0, 8)}..., jsonParsed)`,
        slot,
        fetchedAt: new Date().toISOString(),
        detail: 'Verified SPL Mint authority, freeze authority, decimals, and supply on Solana mainnet',
      });

      if (!val || !val.data?.parsed?.info) {
        return {
          security: {
            mintAddress: clean,
            verifiedOnChain: false,
            slot,
            tokenProgram: 'Unknown',
            decimals: 0,
            totalSupplyUi: 0,
            mintAuthority: null,
            freezeAuthority: null,
            top1HolderPct: null,
            top10HoldersPct: null,
            largestAccountsCount: 0,
            error: 'Account is not a parsed SPL Token mint on Solana mainnet',
          },
          citations,
        };
      }

      const owner = String(val.owner ?? '');
      const tokenProgram: 'SPL Token' | 'Token-2022' | 'Unknown' =
        owner === TOKEN_PROGRAM_ID
          ? 'SPL Token'
          : owner === TOKEN_2022_PROGRAM_ID
            ? 'Token-2022'
            : 'Unknown';

      const info = val.data.parsed.info;
      const decimals = Number(info.decimals ?? 0);
      const rawSupply = Number(info.supply ?? 0);
      const totalSupplyUi = rawSupply / Math.pow(10, decimals);
      const mintAuthority = typeof info.mintAuthority === 'string' ? info.mintAuthority : null;
      const freezeAuthority = typeof info.freezeAuthority === 'string' ? info.freezeAuthority : null;

      let top1HolderPct: number | null = null;
      let top10HoldersPct: number | null = null;
      let largestAccountsCount = 0;

      if (includeHolders && totalSupplyUi > 0) {
        try {
          const largestRes: any = await this.rpcCall('getTokenLargestAccounts', [clean]);
          const accounts: any[] = Array.isArray(largestRes?.value) ? largestRes.value : [];
          largestAccountsCount = accounts.length;
          const uiAmounts = accounts
            .map((a) => Number(a.uiAmountString ?? a.uiAmount ?? 0))
            .filter((x) => Number.isFinite(x) && x > 0)
            .sort((a, b) => b - a);

          if (uiAmounts.length > 0) {
            top1HolderPct = Math.min(100, (uiAmounts[0] / totalSupplyUi) * 100);
            const sum10 = uiAmounts.slice(0, 10).reduce((acc, x) => acc + x, 0);
            top10HoldersPct = Math.min(100, (sum10 / totalSupplyUi) * 100);
          }

          citations.push({
            source: 'solana_rpc',
            endpointOrMethod: `getTokenLargestAccounts(${clean.slice(0, 8)}...)`,
            slot: Number(largestRes?.context?.slot ?? slot) || slot,
            fetchedAt: new Date().toISOString(),
            detail: `Computed Top-1 (${top1HolderPct?.toFixed(1) ?? 'N/A'}%) and Top-10 (${top10HoldersPct?.toFixed(1) ?? 'N/A'}%) holder concentration`,
          });
        } catch {
          // Some ultra-high-account-count mints (like USDC) disable getTokenLargestAccounts on public RPC
        }
      }

      return {
        security: {
          mintAddress: clean,
          verifiedOnChain: true,
          slot,
          tokenProgram,
          decimals,
          totalSupplyUi,
          mintAuthority,
          freezeAuthority,
          top1HolderPct,
          top10HoldersPct,
          largestAccountsCount,
        },
        citations,
      };
    } catch (err) {
      return {
        security: {
          mintAddress: clean,
          verifiedOnChain: false,
          slot: null,
          tokenProgram: 'Unknown',
          decimals: 0,
          totalSupplyUi: 0,
          mintAuthority: null,
          freezeAuthority: null,
          top1HolderPct: null,
          top10HoldersPct: null,
          largestAccountsCount: 0,
          error: err instanceof Error ? err.message : String(err),
        },
        citations,
      };
    }
  }

  /**
   * Fetches native SOL balance + all non-zero SPL Token & Token-2022 balances for any Solana wallet or Squads multisig vault.
   */
  async getWalletHoldings(walletAddress: string): Promise<{
    slot: number | null;
    holdings: WalletTokenBalance[];
    citations: DataCitation[];
  }> {
    const clean = walletAddress.trim();
    if (!isValidSolanaAddress(clean)) {
      throw new Error('Invalid Solana wallet / treasury address.');
    }

    const [balRes, splRes, t22Res] = await Promise.all([
      this.rpcCall<any>('getBalance', [clean]),
      this.rpcCall<any>('getTokenAccountsByOwner', [
        clean,
        { programId: TOKEN_PROGRAM_ID },
        { encoding: 'jsonParsed' },
      ]),
      this.rpcCall<any>('getTokenAccountsByOwner', [
        clean,
        { programId: TOKEN_2022_PROGRAM_ID },
        { encoding: 'jsonParsed' },
      ]).catch(() => ({ value: [] })),
    ]);

    const slot = Number(balRes?.context?.slot ?? splRes?.context?.slot ?? 0) || null;
    const byMint = new Map<string, WalletTokenBalance>();

    const solUi = Number(balRes?.value ?? 0) / 1e9;
    if (solUi > 1e-6) {
      byMint.set(SOL_MINT, { mint: SOL_MINT, balanceUi: solUi, decimals: 9 });
    }

    const allAccounts = [...(splRes?.value ?? []), ...(t22Res?.value ?? [])];
    for (const acc of allAccounts) {
      const info = acc?.account?.data?.parsed?.info;
      const mint = String(info?.mint ?? '');
      const amt = Number(info?.tokenAmount?.uiAmountString ?? info?.tokenAmount?.uiAmount ?? 0);
      const decimals = Number(info?.tokenAmount?.decimals ?? 0);
      if (!mint || !Number.isFinite(amt) || amt <= 0) continue;
      const prev = byMint.get(mint);
      byMint.set(mint, {
        mint,
        balanceUi: (prev?.balanceUi ?? 0) + amt,
        decimals,
      });
    }

    const citations: DataCitation[] = [
      {
        source: 'solana_rpc',
        endpointOrMethod: `getBalance + getTokenAccountsByOwner(${clean.slice(0, 8)}...)`,
        slot,
        fetchedAt: new Date().toISOString(),
        detail: `Enumerated ${byMint.size} non-zero SOL/SPL/Token-2022 balances on Solana mainnet`,
      },
    ];

    return { slot, holdings: [...byMint.values()], citations };
  }
}
