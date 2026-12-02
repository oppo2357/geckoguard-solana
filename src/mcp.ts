#!/usr/bin/env node
import readline from 'node:readline';
import { CoinGeckoAgentClient } from './clients/coingecko.js';
import { SolanaGuardRpcClient, USDC_MINT } from './clients/solana.js';
import { runSwapGuard } from './agents/swapGuard.js';
import { runTokenDueDiligence } from './agents/dueDiligence.js';
import { runTreasuryAudit } from './agents/treasuryWatchdog.js';
import { runNewPoolScout } from './agents/newPoolScout.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const MCP_TOOLS = [
  {
    name: 'guard_solana_swap',
    description:
      'Pre-trade risk guardrail for Solana AI agents. Compares a proposed swap quote against live CoinGecko Onchain prices & pool depth and checks SPL mint/freeze authority & top-10 holder concentration on Solana mainnet. Returns ALLOW, WARN, or BLOCK with SHA-256 receipt and citations.',
    inputSchema: {
      type: 'object',
      properties: {
        inputMint: { type: 'string', description: 'Input Solana mint address (defaults to USDC)' },
        outputMint: { type: 'string', description: 'Output Solana mint address to inspect' },
        inputAmount: { type: 'number', description: 'UI amount of input token being spent' },
        quotedOutAmount: { type: 'number', description: 'Quoted UI amount of output token to receive' },
        maxPriceGapBps: { type: 'number', description: 'Max tolerated quote gap above CoinGecko market price in bps (default 150)' },
        maxClipImpactBps: { type: 'number', description: 'Max tolerated AMM clip impact in bps (default 250)' },
      },
      required: ['outputMint', 'inputAmount', 'quotedOutAmount'],
    },
  },
  {
    name: 'due_diligence_solana_token',
    description:
      'Produces a citation-grounded due-diligence memo for any Solana token ticker or mint address, combining CoinGecko Onchain pool liquidity/volume with Solana RPC mint/freeze authority and top-10 holder concentration.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Solana token symbol (e.g. JUP, NVDAx) or base58 mint address' },
      },
      required: ['query'],
    },
  },
  {
    name: 'audit_solana_treasury',
    description:
      'Autonomous treasury & Squads multisig watchdog. Enumerates live SOL/SPL/Token-2022 holdings via Solana RPC, values them with CoinGecko API, evaluates runway & concentration policies, and drafts a liquidity-sized rebalance proposal.',
    inputSchema: {
      type: 'object',
      properties: {
        walletAddress: { type: 'string', description: 'Solana treasury or Squads multisig vault address' },
        minStablecoinPct: { type: 'number', description: 'Minimum stablecoin reserve % (default 25)' },
        maxSingleAssetPct: { type: 'number', description: 'Max single volatile asset % (default 50)' },
        monthlyBurnUsd: { type: 'number', description: 'Monthly USD burn for runway calculation (default 25000)' },
      },
      required: ['walletAddress'],
    },
  },
  {
    name: 'scout_new_solana_pools',
    description:
      'Autonomous Solana new-pool scout. Screens live CoinGecko newly created & trending Solana pools against Solana RPC mint/freeze authority, liquidity depth, and buy/sell balance gates, returning surviving candidates and blocked traps.',
    inputSchema: {
      type: 'object',
      properties: {
        minReserveUsd: { type: 'number', description: 'Minimum clean pool TVL in USD (default 15000)' },
        minVolume24hUsd: { type: 'number', description: 'Minimum 24h volume in USD (default 5000)' },
      },
    },
  },
] as const;

export async function handleMcpJsonRpc(
  msg: any,
  deps: { cg: CoinGeckoAgentClient; solana: SolanaGuardRpcClient }
): Promise<any | null> {
  if (!msg || typeof msg !== 'object') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }

  const id = msg.id ?? null;
  const method = String(msg.method ?? '');

  // Notifications have no id and expect no response
  if (method === 'notifications/initialized' || (id === null && method.startsWith('notifications/'))) {
    return null;
  }

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: 'geckoguard-solana',
          version: '1.0.0',
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name ?? '');
    const args = msg.params?.arguments ?? {};
    try {
      let output: unknown;
      if (toolName === 'guard_solana_swap') {
        output = await runSwapGuard(
          {
            inputMint: String(args.inputMint ?? USDC_MINT),
            outputMint: String(args.outputMint ?? ''),
            inputAmount: Number(args.inputAmount ?? 0),
            quotedOutAmount: Number(args.quotedOutAmount ?? 0),
            maxPriceGapBps: args.maxPriceGapBps !== undefined ? Number(args.maxPriceGapBps) : undefined,
            maxClipImpactBps: args.maxClipImpactBps !== undefined ? Number(args.maxClipImpactBps) : undefined,
          },
          deps.cg,
          deps.solana
        );
      } else if (toolName === 'due_diligence_solana_token') {
        output = await runTokenDueDiligence(String(args.query ?? ''), deps.cg, deps.solana);
      } else if (toolName === 'audit_solana_treasury') {
        output = await runTreasuryAudit(
          String(args.walletAddress ?? ''),
          {
            minStablecoinPct: args.minStablecoinPct !== undefined ? Number(args.minStablecoinPct) : undefined,
            maxSingleAssetPct: args.maxSingleAssetPct !== undefined ? Number(args.maxSingleAssetPct) : undefined,
            monthlyBurnUsd: args.monthlyBurnUsd !== undefined ? Number(args.monthlyBurnUsd) : undefined,
          },
          deps.cg,
          deps.solana
        );
      } else if (toolName === 'scout_new_solana_pools') {
        output = await runNewPoolScout(
          {
            minReserveUsd: args.minReserveUsd !== undefined ? Number(args.minReserveUsd) : undefined,
            minVolume24hUsd: args.minVolume24hUsd !== undefined ? Number(args.minVolume24hUsd) : undefined,
          },
          deps.cg,
          deps.solana
        );
      } else {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          isError: false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function startStdioServer(): void {
  const cg = new CoinGeckoAgentClient();
  const solana = new SolanaGuardRpcClient();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleMcpJsonRpc(msg, { cg, solana });
      if (reply !== null) {
        process.stdout.write(`${JSON.stringify(reply)}\n`);
      }
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        })}\n`
      );
    }
  });
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startStdioServer();
}
