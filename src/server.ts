import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COINGECKO_ATTRIBUTION, CoinGeckoAgentClient } from './clients/coingecko.js';
import { SOL_MINT, SolanaGuardRpcClient, USDC_MINT, isValidSolanaAddress } from './clients/solana.js';
import { runSwapGuard } from './agents/swapGuard.js';
import { runTokenDueDiligence } from './agents/dueDiligence.js';
import { runTreasuryAudit } from './agents/treasuryWatchdog.js';
import { runNewPoolScout } from './agents/newPoolScout.js';
import { DecisionAuditLog } from './decisionLog.js';
import { MCP_TOOLS } from './mcp.js';
import type { ApiTier } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = fs.existsSync(path.resolve(__dirname, '..', 'public'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '..', '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');

function loadEnvFile(): void {
  const envPath = path.join(PROJECT_ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}

loadEnvFile();

const cg = new CoinGeckoAgentClient();
const solana = new SolanaGuardRpcClient();
const decisionLog = new DecisionAuditLog(100);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, x-coingecko-key, x-coingecko-tier',
  });
  res.end(JSON.stringify(payload));
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let len = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c);
    len += b.length;
    if (len > 1_000_000) throw new Error('Body exceeds 1 MB');
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function cgOverride(req: http.IncomingMessage): { apiKey?: string; tier?: ApiTier } {
  const k = typeof req.headers['x-coingecko-key'] === 'string' ? req.headers['x-coingecko-key'].trim() : '';
  const t = typeof req.headers['x-coingecko-tier'] === 'string' ? req.headers['x-coingecko-tier'].trim().toLowerCase() : '';
  const tier: ApiTier | undefined = t === 'pro' || t === 'demo' || t === 'public' ? t : undefined;
  return { apiKey: k || undefined, tier };
}

function serveStatic(reqPath: string, res: http.ServerResponse): boolean {
  const clean = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${clean}`);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return true;
  }
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return false;
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const p = url.pathname;
  const ov = cgOverride(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-coingecko-key, x-coingecko-tier',
    });
    res.end();
    return;
  }

  if (p === '/actions.json' && req.method === 'GET') {
    sendJson(res, 200, { rules: [{ pathPattern: '/api/actions/*', apiPath: '/api/actions/*' }] });
    return;
  }

  if (p === '/api/actions/guard-check' && req.method === 'GET') {
    const mint = (url.searchParams.get('mint') ?? 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN').trim();
    const dd = await runTokenDueDiligence(mint, cg, solana, ov);
    sendJson(res, 200, {
      type: 'action',
      title: `GeckoGuard Verdict: ${dd.symbol} — ${dd.verdict} (${dd.riskScore}/100)`,
      icon: 'https://www.coingecko.com/favicon.ico',
      description: `Price: $${dd.priceUsd.toPrecision(4)} | Clean TVL: $${Math.round(dd.totalLiquidTvlUsd).toLocaleString()} | Mint Auth: ${dd.mintSecurity.mintAuthority ? 'ACTIVE' : 'REVOKED'} | Freeze Auth: ${dd.mintSecurity.freezeAuthority ? 'ACTIVE' : 'REVOKED'}. ${COINGECKO_ATTRIBUTION}`,
      label: 'Run Full Guardrail',
    });
    return;
  }

  if (p === '/api/health' && req.method === 'GET') {
    const [slot, prices] = await Promise.all([
      solana.getSlot().catch(() => null),
      cg.getSimplePrices([SOL_MINT], ov).catch(() => ({ prices: {} as Record<string, number> })),
    ]);
    sendJson(res, 200, {
      status: 'ok',
      service: 'GeckoGuard Solana Autonomous Risk & MCP Control Plane',
      coingeckoTier: ov.apiKey ? (ov.tier ?? 'pro') : cg.getActiveTier(),
      solanaMainnetSlot: slot,
      solPriceUsd: prices.prices[SOL_MINT] ?? null,
      mcpToolCount: MCP_TOOLS.length,
      decisionStats: decisionLog.stats(),
      attribution: COINGECKO_ATTRIBUTION,
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (p === '/api/mcp/tools' && req.method === 'GET') {
    sendJson(res, 200, { tools: MCP_TOOLS, attribution: COINGECKO_ATTRIBUTION });
    return;
  }

  if (p === '/api/decisions' && req.method === 'GET') {
    sendJson(res, 200, {
      stats: decisionLog.stats(),
      entries: decisionLog.list(40),
      attribution: COINGECKO_ATTRIBUTION,
    });
    return;
  }

  if (p === '/api/guard/swap' && req.method === 'POST') {
    const body = await readBody(req);
    const outputMint = String(body.outputMint ?? '').trim();
    if (!isValidSolanaAddress(outputMint)) {
      sendJson(res, 400, { error: 'Valid base58 `outputMint` is required.' });
      return;
    }
    const receipt = await runSwapGuard(
      {
        inputMint: String(body.inputMint ?? USDC_MINT).trim(),
        outputMint,
        inputAmount: Number(body.inputAmount ?? 1000),
        quotedOutAmount: Number(body.quotedOutAmount ?? 0),
        maxPriceGapBps: body.maxPriceGapBps !== undefined ? Number(body.maxPriceGapBps) : 150,
        maxClipImpactBps: body.maxClipImpactBps !== undefined ? Number(body.maxClipImpactBps) : 250,
        maxTop10HoldersPct: body.maxTop10HoldersPct !== undefined ? Number(body.maxTop10HoldersPct) : 65,
      },
      cg,
      solana,
      ov
    );

    decisionLog.record({
      receiptId: receipt.receiptId,
      sha256: receipt.sha256,
      timestamp: receipt.timestamp,
      tool: 'guard_solana_swap',
      subject: `${outputMint.slice(0, 8)}… ($${Math.round(receipt.notionalUsd).toLocaleString('en-US')})`,
      verdict: receipt.verdict,
      riskScore: receipt.riskScore,
      summary: `Gap ${receipt.priceGapBps >= 0 ? '+' : ''}${receipt.priceGapBps.toFixed(1)} bps · Impact ${receipt.estimatedAmmImpactBps.toFixed(1)} bps`,
    });
    sendJson(res, 200, receipt);
    return;
  }

  if (p === '/api/agent/dd' && req.method === 'POST') {
    const body = await readBody(req);
    const query = String(body.query ?? '').trim();
    if (!query) {
      sendJson(res, 400, { error: '`query` (Solana symbol or mint address) is required.' });
      return;
    }
    const report = await runTokenDueDiligence(query, cg, solana, ov);
    decisionLog.record({
      receiptId: report.receiptId,
      sha256: report.sha256,
      timestamp: report.timestamp,
      tool: 'due_diligence_solana_token',
      subject: `${report.symbol} (${report.tokenAddress.slice(0, 6)}…)`,
      verdict: report.verdict,
      riskScore: report.riskScore,
      summary: `TVL $${Math.round(report.totalLiquidTvlUsd).toLocaleString('en-US')} · Top10 ${report.mintSecurity.top10HoldersPct?.toFixed(1) ?? 'N/A'}%`,
    });
    sendJson(res, 200, report);
    return;
  }

  if (p === '/api/agent/treasury' && req.method === 'POST') {
    const body = await readBody(req);
    const walletAddress = String(body.walletAddress ?? '').trim();
    if (!isValidSolanaAddress(walletAddress)) {
      sendJson(res, 400, { error: 'Valid base58 Solana `walletAddress` is required.' });
      return;
    }
    const report = await runTreasuryAudit(
      walletAddress,
      {
        minStablecoinPct: body.minStablecoinPct !== undefined ? Number(body.minStablecoinPct) : undefined,
        maxSingleAssetPct: body.maxSingleAssetPct !== undefined ? Number(body.maxSingleAssetPct) : undefined,
        maxLongTailPct: body.maxLongTailPct !== undefined ? Number(body.maxLongTailPct) : undefined,
        monthlyBurnUsd: body.monthlyBurnUsd !== undefined ? Number(body.monthlyBurnUsd) : undefined,
        minRunwayMonths: body.minRunwayMonths !== undefined ? Number(body.minRunwayMonths) : undefined,
      },
      cg,
      solana,
      ov
    );
    decisionLog.record({
      receiptId: report.receiptId,
      sha256: report.sha256,
      timestamp: report.timestamp,
      tool: 'audit_solana_treasury',
      subject: `${walletAddress.slice(0, 6)}…${walletAddress.slice(-4)}`,
      verdict: report.verdict,
      riskScore: report.verdict === 'BLOCK' ? 75 : report.verdict === 'WARN' ? 35 : 5,
      summary: `NAV $${Math.round(report.totalNavUsd).toLocaleString('en-US')} · Stable ${report.stablecoinPct.toFixed(1)}% · ${report.rebalanceProposal.length} rebalance leg(s)`,
    });
    sendJson(res, 200, report);
    return;
  }

  if (p === '/api/agent/scout' && req.method === 'POST') {
    const body = await readBody(req);
    const report = await runNewPoolScout(
      {
        minReserveUsd: body.minReserveUsd !== undefined ? Number(body.minReserveUsd) : undefined,
        minVolume24hUsd: body.minVolume24hUsd !== undefined ? Number(body.minVolume24hUsd) : undefined,
        minBuyRatioPct: body.minBuyRatioPct !== undefined ? Number(body.minBuyRatioPct) : undefined,
        requireRevokedMintAuth: body.requireRevokedMintAuth !== undefined ? Boolean(body.requireRevokedMintAuth) : true,
        requireRevokedFreezeAuth: body.requireRevokedFreezeAuth !== undefined ? Boolean(body.requireRevokedFreezeAuth) : true,
      },
      cg,
      solana,
      ov
    );
    decisionLog.record({
      receiptId: report.receiptId,
      sha256: report.sha256,
      timestamp: report.timestamp,
      tool: 'scout_new_solana_pools',
      subject: `${report.scannedPools} live Solana pools`,
      verdict: report.passedCount > 0 ? 'ALLOW' : 'WARN',
      riskScore: Math.round((report.blockedCount / Math.max(1, report.scannedPools)) * 100),
      summary: `${report.passedCount} ALLOW · ${report.warnCount} WARN · ${report.blockedCount} BLOCKED`,
    });
    sendJson(res, 200, report);
    return;
  }

  sendJson(res, 404, { error: `Unknown endpoint: ${req.method} ${p}` });
}

export function createServer(): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname.startsWith('/api/') || url.pathname === '/actions.json') {
        await handleApi(req, res, url);
        return;
      }
      if (req.method === 'GET' && serveStatic(url.pathname, res)) return;
      if (req.method === 'GET' && serveStatic('/index.html', res)) return;
      res.writeHead(404);
      res.end('Not Found');
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT ?? 3090);
  const host = process.env.HOST ?? '0.0.0.0';
  createServer().listen(port, host, () => {
    console.log(
      `[GeckoGuard] Control Plane listening on http://${host}:${port} | CoinGecko tier: ${cg.getActiveTier()} | MCP tools: ${MCP_TOOLS.length}`
    );
  });
}
