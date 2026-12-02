// GeckoGuard Solana Autonomous Risk Guardrail & MCP Control Plane — Frontend

const state = {
  cgKey: '',
  cgTier: 'public',
  lastDdMemo: '',
  lastSquadsMemo: '',
  lastScoutDigest: '',
  ddLoaded: false,
  treasuryLoaded: false,
  scoutLoaded: false,
  mcpLoaded: false,
};

const $ = (id) => document.getElementById(id);

const MINTS = {
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  NVDAX: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
};

function fmtUsd(n, dec = 2) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
  return `${sign}$${abs.toFixed(dec)}`;
}

function fmtPrice(n) {
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 100) return `$${n.toFixed(2)}`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.001) return `$${n.toFixed(5)}`;
  return `$${n.toExponential(3)}`;
}

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function verdictTag(v) {
  const cls = v === 'ALLOW' || v === 'PASS' ? 'tag-allow' : v === 'WARN' ? 'tag-warn' : 'tag-block';
  return `<span class="tag ${cls}">${esc(v)}</span>`;
}

async function api(url, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (state.cgKey) {
    headers['x-coingecko-key'] = state.cgKey;
    headers['x-coingecko-tier'] = state.cgTier;
  }
  const res = await fetch(url, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function loadHealth() {
  try {
    const h = await api('/api/health');
    $('hdr-slot').textContent = h.solanaMainnetSlot ? h.solanaMainnetSlot.toLocaleString('en-US') : 'offline';
    $('hdr-sol').textContent = h.solPriceUsd ? fmtPrice(h.solPriceUsd) : '—';
    $('hdr-mcp').textContent = `${h.mcpToolCount} tools`;
  } catch {
    $('hdr-slot').textContent = 'err';
  }
}

// ============================================================
// TAB 1: PRE-TRADE SWAP GUARDRAIL
// ============================================================
async function runGuard() {
  const btn = $('btn-run-guard');
  btn.disabled = true;
  btn.textContent = 'Running 7 Gates...';
  try {
    const data = await api('/api/guard/swap', {
      method: 'POST',
      body: JSON.stringify({
        inputMint: $('g-in-mint').value.trim(),
        outputMint: $('g-out-mint').value.trim(),
        inputAmount: Number($('g-in-amt').value) || 1000,
        quotedOutAmount: Number($('g-out-amt').value) || 1,
        maxPriceGapBps: Number($('g-max-gap').value) || 150,
        maxClipImpactBps: Number($('g-max-impact').value) || 250,
      }),
    });

    const banner = $('g-verdict-banner');
    banner.className = `verdict-banner v-${data.verdict.toLowerCase()}`;
    const pill = $('g-verdict-pill');
    pill.textContent = data.verdict;
    pill.className = `verdict-pill pill-${data.verdict.toLowerCase()}`;
    $('g-verdict-title').textContent = `${data.verdict} — ${data.primaryPool ? data.primaryPool.name : data.outputMint.slice(0, 12)}`;
    $('g-verdict-action').textContent = data.recommendedAction;

    const scoreEl = $('g-risk-score');
    scoreEl.textContent = `${data.riskScore}/100`;
    scoreEl.className = `mono score-num ${data.verdict === 'ALLOW' ? 'txt-pos' : data.verdict === 'WARN' ? 'txt-warn' : 'txt-neg'}`;

    $('g-k-notional').textContent = fmtUsd(data.notionalUsd);
    $('g-k-implied').textContent = `Implied Px: ${fmtPrice(data.impliedOutputPriceUsd)}`;

    $('g-k-cgpx').textContent = fmtPrice(data.coingeckoMarketPriceUsd);
    $('g-k-gap').textContent = `Gap: ${data.priceGapBps >= 0 ? '+' : ''}${data.priceGapBps.toFixed(1)} bps`;
    $('g-k-gap').className = `kpi-sub mono ${data.priceGapBps > 150 ? 'txt-neg' : 'txt-pos'}`;

    $('g-k-impact').textContent = `${data.estimatedAmmImpactBps.toFixed(1)} bps`;
    $('g-k-pool').textContent = data.primaryPool
      ? `${data.primaryPool.dexId} · TVL ${fmtUsd(data.primaryPool.reserveUsd, 0)}`
      : 'No indexed pool';

    const sec = data.mintSecurity;
    $('g-k-auth').textContent = `${sec.mintAuthority ? 'MINT ACTIVE' : 'MINT NULL'} / ${sec.freezeAuthority ? 'FREEZE ACTIVE' : 'FREEZE NULL'}`;
    $('g-k-auth').className = `kpi-val mono ${sec.mintAuthority || sec.freezeAuthority ? 'txt-neg' : 'txt-pos'}`;
    $('g-k-slot').textContent = sec.slot ? `Solana Slot ${sec.slot.toLocaleString('en-US')}` : 'Unverified';

    $('g-receipt-kv').innerHTML = `
      <div class="kv-row"><span>Receipt ID</span><strong class="mono">${esc(data.receiptId)}</strong></div>
      <div class="kv-row"><span>SHA-256</span><strong class="mono">${esc(data.sha256.slice(0, 22))}…</strong></div>
      <div class="kv-row"><span>Program</span><strong class="mono">${esc(sec.tokenProgram)}</strong></div>
      <div class="kv-row"><span>Timestamp</span><strong class="mono">${esc(data.timestamp.slice(11, 19))} UTC</strong></div>`;

    $('g-gates-body').innerHTML = data.gates
      .map(
        (g) => `
      <tr>
        <td><strong>${esc(g.name)}</strong></td>
        <td>${verdictTag(g.status)}</td>
        <td class="mono">${esc(g.measured)}</td>
        <td class="mono">${esc(g.threshold)}</td>
        <td>${esc(g.reason)}</td>
      </tr>`
      )
      .join('');

    $('g-citations-list').innerHTML = data.citations
      .map(
        (c) => `
      <div class="citation-row">
        <div class="citation-top">
          <strong class="mono">${c.source === 'coingecko_api' ? 'COINGECKO API' : 'SOLANA MAINNET RPC'} · ${esc(c.endpointOrMethod)}</strong>
          <span class="mono" style="color:var(--ink-muted)">${c.slot ? `slot ${c.slot.toLocaleString('en-US')}` : esc(c.fetchedAt.slice(11, 19) + 'Z')}</span>
        </div>
        <div style="color:var(--ink-secondary)">${esc(c.detail)}</div>
      </div>`
      )
      .join('');
  } catch (err) {
    $('g-verdict-title').textContent = `Evaluation Error: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Evaluate 7-Gate Guardrail';
  }
}

async function applyLiveScenario(kind) {
  document.querySelectorAll('.scenario-buttons .chip-btn').forEach((b) => b.classList.remove('is-active'));
  if (kind === 'clean_jup') {
    $('sc-clean-jup').classList.add('is-active');
    const dd = await api('/api/agent/dd', { method: 'POST', body: JSON.stringify({ query: 'JUP' }) });
    const px = dd.priceUsd || 0.24;
    $('g-in-mint').value = MINTS.USDC;
    $('g-out-mint').value = MINTS.JUP;
    $('g-in-amt').value = '1000';
    $('g-out-amt').value = (1000 / (px * 1.002)).toFixed(2); // +20 bps clean quote
    $('g-max-gap').value = '150';
    $('g-max-impact').value = '250';
  } else if (kind === 'sandwich') {
    $('sc-sandwich').classList.add('is-active');
    const dd = await api('/api/agent/dd', { method: 'POST', body: JSON.stringify({ query: 'JUP' }) });
    const px = dd.priceUsd || 0.24;
    $('g-in-mint').value = MINTS.USDC;
    $('g-out-mint').value = MINTS.JUP;
    $('g-in-amt').value = '2500';
    $('g-out-amt').value = (2500 / (px * 1.092)).toFixed(2); // +920 bps sandwich/bad quote!
    $('g-max-gap').value = '150';
    $('g-max-impact').value = '250';
  } else if (kind === 'nvdax') {
    $('sc-nvdax').classList.add('is-active');
    const dd = await api('/api/agent/dd', { method: 'POST', body: JSON.stringify({ query: 'NVDAx' }) });
    const px = dd.priceUsd || 154;
    $('g-in-mint').value = MINTS.USDC;
    $('g-out-mint').value = dd.tokenAddress;
    $('g-in-amt').value = '5000';
    $('g-out-amt').value = (5000 / (px * 1.003)).toFixed(4);
    $('g-max-gap').value = '150';
    $('g-max-impact').value = '250';
  } else if (kind === 'whaleslip') {
    $('sc-whaleslip').classList.add('is-active');
    const dd = await api('/api/agent/dd', { method: 'POST', body: JSON.stringify({ query: 'JUP' }) });
    const px = dd.priceUsd || 0.24;
    $('g-in-mint').value = MINTS.USDC;
    $('g-out-mint').value = MINTS.JUP;
    $('g-in-amt').value = '250000';
    $('g-out-amt').value = (250000 / (px * 1.005)).toFixed(2);
    $('g-max-gap').value = '150';
    $('g-max-impact').value = '250';
  }
  await runGuard();
}

// ============================================================
// TAB 2: GROUNDED DUE DILIGENCE
// ============================================================
async function runDd() {
  const btn = $('btn-run-dd');
  btn.disabled = true;
  btn.textContent = 'Analyzing...';
  try {
    const data = await api('/api/agent/dd', {
      method: 'POST',
      body: JSON.stringify({ query: $('dd-query').value.trim() }),
    });
    state.ddLoaded = true;
    state.lastDdMemo = data.groundedMemoMarkdown;

    $('dd-k-verdict').innerHTML = `${verdictTag(data.verdict)} ${data.riskScore}/100`;
    $('dd-k-mint').textContent = `${data.symbol} · ${data.tokenAddress.slice(0, 10)}…`;
    $('dd-k-price').textContent = fmtPrice(data.priceUsd);
    $('dd-k-tvl').textContent = fmtUsd(data.totalLiquidTvlUsd, 0);
    $('dd-k-vol').textContent = `24h Vol: ${fmtUsd(data.totalVolume24hUsd, 0)}`;
    const sec = data.mintSecurity;
    $('dd-k-sec').textContent = `${sec.mintAuthority ? 'MINT ON' : 'MINT OFF'} / ${sec.freezeAuthority ? 'FREEZE ON' : 'FREEZE OFF'}`;
    $('dd-k-holders').textContent = sec.top10HoldersPct !== null ? `Top-10: ${sec.top10HoldersPct.toFixed(1)}%` : 'Canonical high-holder';
    $('dd-memo-pre').textContent = data.groundedMemoMarkdown;

    $('dd-pools-body').innerHTML = data.topPools
      .map(
        (p) => `
      <tr>
        <td><strong>${esc(p.name)}</strong></td>
        <td class="mono">${esc(p.dexId)}</td>
        <td class="num">${fmtUsd(p.reserveUsd, 0)}</td>
        <td class="num">${fmtUsd(p.volume24hUsd, 0)}</td>
        <td class="num ${p.priceChange24hPct >= 0 ? 'txt-pos' : 'txt-neg'}">${p.priceChange24hPct >= 0 ? '+' : ''}${p.priceChange24hPct.toFixed(2)}%</td>
      </tr>`
      )
      .join('');
  } catch (err) {
    $('dd-memo-pre').textContent = `Error: ${err.message}`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate Grounded DD Memo';
  }
}

// ============================================================
// TAB 3: SQUADS TREASURY WATCHDOG
// ============================================================
async function runTreasury() {
  const btn = $('btn-run-treasury');
  btn.disabled = true;
  btn.textContent = 'Auditing Vault...';
  try {
    const data = await api('/api/agent/treasury', {
      method: 'POST',
      body: JSON.stringify({
        walletAddress: $('tr-wallet').value.trim(),
        minStablecoinPct: Number($('tr-min-stable').value),
        maxSingleAssetPct: Number($('tr-max-single').value),
        maxLongTailPct: Number($('tr-max-tail').value),
        monthlyBurnUsd: Number($('tr-burn').value),
      }),
    });
    state.treasuryLoaded = true;
    state.lastSquadsMemo = data.squadsMemoMarkdown;

    $('tr-k-nav').textContent = fmtUsd(data.totalNavUsd, 0);
    $('tr-k-verdict').innerHTML = `Policy: ${verdictTag(data.verdict)} · Slot ${data.solanaSlot?.toLocaleString('en-US') ?? '—'}`;
    $('tr-k-stable').textContent = `${data.stablecoinPct.toFixed(1)}% (${fmtUsd(data.stablecoinUsd, 0)})`;
    $('tr-k-runway').textContent = data.runwayMonths !== null ? `Runway: ${data.runwayMonths.toFixed(1)} mo` : 'Runway: N/A';
    $('tr-k-tail').textContent = `${data.longTailPct.toFixed(1)}% (${fmtUsd(data.longTailUsd, 0)})`;
    $('tr-k-legs').textContent = String(data.rebalanceProposal.length);

    const rb = $('tr-rebalance-body');
    if (!data.rebalanceProposal.length) {
      rb.innerHTML = '<tr><td colspan="6" class="empty-cell txt-pos">All treasury risk policies satisfied — no rebalance required.</td></tr>';
    } else {
      rb.innerHTML = data.rebalanceProposal
        .map(
          (l) => `
        <tr>
          <td>${verdictTag(l.action === 'REDUCE' ? 'WARN' : 'ALLOW')} <strong class="mono">${esc(l.action)}</strong></td>
          <td class="mono"><strong>${esc(l.assetSymbol)}</strong></td>
          <td class="num">${fmtUsd(l.targetDeltaUsd, 0)}</td>
          <td class="num">${l.recommendedChunks}x</td>
          <td class="num">${l.estimatedImpactBpsPerChunk.toFixed(1)} bps</td>
          <td>${esc(l.rationale)}</td>
        </tr>`
        )
        .join('');
    }

    const hb = $('tr-holdings-body');
    if (!data.holdings.length) {
      hb.innerHTML = '<tr><td colspan="7" class="empty-cell">No priced SOL/SPL holdings above $1 found on this address.</td></tr>';
    } else {
      hb.innerHTML = data.holdings
        .slice(0, 15)
        .map(
          (h) => `
        <tr>
          <td><strong>${esc(h.symbol)}</strong><br/><span class="mono" style="font-size:10.5px;color:var(--ink-muted)">${esc(h.mint.slice(0, 10))}…</span></td>
          <td class="mono">${esc(h.category)}</td>
          <td class="num">${h.balanceUi.toLocaleString('en-US', { maximumFractionDigits: 3 })}</td>
          <td class="num">${fmtPrice(h.priceUsd)}</td>
          <td class="num">${fmtUsd(h.valueUsd, 0)}</td>
          <td class="num">${h.allocationPct.toFixed(1)}%</td>
          <td class="num">${h.bestPoolReserveUsd ? fmtUsd(h.bestPoolReserveUsd, 0) : '—'}</td>
        </tr>`
        )
        .join('');
    }
  } catch (err) {
    $('tr-rebalance-body').innerHTML = `<tr><td colspan="6" class="empty-cell txt-neg">${esc(err.message)}</td></tr>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Audit Live Treasury';
  }
}

// ============================================================
// TAB 4: NEW-POOL SCOUT
// ============================================================
async function runScout() {
  const btn = $('btn-run-scout');
  btn.disabled = true;
  btn.textContent = 'Screening Pools...';
  try {
    const data = await api('/api/agent/scout', {
      method: 'POST',
      body: JSON.stringify({
        minReserveUsd: Number($('sc-min-tvl').value) || 15000,
        minVolume24hUsd: Number($('sc-min-vol').value) || 5000,
      }),
    });
    state.scoutLoaded = true;
    state.lastScoutDigest = data.digestMarkdown;

    $('sc-k-total').textContent = String(data.scannedPools);
    $('sc-k-allow').textContent = String(data.passedCount);
    $('sc-k-warn').textContent = String(data.warnCount);
    $('sc-k-block').textContent = String(data.blockedCount);

    const cb = $('sc-candidates-body');
    if (!data.candidates.length) {
      cb.innerHTML = '<tr><td colspan="8" class="empty-cell">Zero pools cleared all filters in this scan.</td></tr>';
    } else {
      cb.innerHTML = data.candidates
        .map((item) => {
          const sec = item.mintSecurity;
          const authStr = sec && sec.verifiedOnChain
            ? `${sec.mintAuthority ? 'MINT!' : 'mint:null'} / ${sec.freezeAuthority ? 'FRZ!' : 'frz:null'}`
            : 'not checked';
          return `
          <tr>
            <td>${verdictTag(item.verdict)}</td>
            <td><strong>${esc(item.pool.name)}</strong></td>
            <td class="mono">${esc(item.pool.dexId)}</td>
            <td class="num">${fmtUsd(item.pool.reserveUsd, 0)}</td>
            <td class="num">${fmtUsd(item.pool.volume24hUsd, 0)}</td>
            <td class="mono">${esc(authStr)}</td>
            <td class="num">${item.riskScore}/100</td>
            <td>${esc(item.reasons.join(' · '))}</td>
          </tr>`;
        })
        .join('');
    }

    const bb = $('sc-blocked-body');
    if (!data.rejectedSample.length) {
      bb.innerHTML = '<tr><td colspan="5" class="empty-cell">No blocked traps in sample.</td></tr>';
    } else {
      bb.innerHTML = data.rejectedSample
        .map(
          (item) => `
        <tr>
          <td>${verdictTag('BLOCK')}</td>
          <td><strong>${esc(item.pool.name)}</strong> <span class="mono" style="color:var(--ink-muted)">(${esc(item.pool.dexId)})</span></td>
          <td class="num">${fmtUsd(item.pool.reserveUsd, 0)}</td>
          <td class="num">${fmtUsd(item.pool.volume24hUsd, 0)}</td>
          <td class="txt-neg">${esc(item.reasons.join(' · '))}</td>
        </tr>`
        )
        .join('');
    }
  } catch (err) {
    $('sc-candidates-body').innerHTML = `<tr><td colspan="8" class="empty-cell txt-neg">${esc(err.message)}</td></tr>`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run Live Pool Scout';
  }
}

// ============================================================
// TAB 5: MCP & DECISION LOG
// ============================================================
async function loadMcpAndLog() {
  const [toolsRes, logRes] = await Promise.all([api('/api/mcp/tools'), api('/api/decisions')]);
  state.mcpLoaded = true;

  $('mcp-tools-list').innerHTML = (toolsRes.tools || [])
    .map(
      (t) => `
    <div class="citation-row">
      <div class="citation-top"><strong class="mono" style="color:var(--accent-text)">${esc(t.name)}</strong></div>
      <div style="color:var(--ink-secondary)">${esc(t.description)}</div>
    </div>`
    )
    .join('');

  const lb = $('decision-log-body');
  if (!logRes.entries.length) {
    lb.innerHTML = '<tr><td colspan="6" class="empty-cell">No decisions recorded yet.</td></tr>';
  } else {
    lb.innerHTML = logRes.entries
      .map(
        (e) => `
      <tr>
        <td class="mono">${esc(e.receiptId)}</td>
        <td class="mono">${esc(e.tool)}</td>
        <td class="mono">${esc(e.subject)}</td>
        <td>${verdictTag(e.verdict)}</td>
        <td class="num">${e.riskScore}/100</td>
        <td>${esc(e.summary)}</td>
      </tr>`
      )
      .join('');
  }
}

// ============================================================
// TABS & EVENTS
// ============================================================
function switchTab(id) {
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === id));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('is-active', p.id === `panel-${id}`));
  if (id === 'dd' && !state.ddLoaded) runDd();
  if (id === 'treasury' && !state.treasuryLoaded) runTreasury();
  if (id === 'scout' && !state.scoutLoaded) runScout();
  if (id === 'mcp') loadMcpAndLog();
}

document.querySelectorAll('.nav-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('btn-run-guard').addEventListener('click', runGuard);
$('sc-clean-jup').addEventListener('click', () => applyLiveScenario('clean_jup'));
$('sc-sandwich').addEventListener('click', () => applyLiveScenario('sandwich'));
$('sc-nvdax').addEventListener('click', () => applyLiveScenario('nvdax'));
$('sc-whaleslip').addEventListener('click', () => applyLiveScenario('whaleslip'));

$('btn-run-dd').addEventListener('click', runDd);
document.querySelectorAll('.dd-quick').forEach((b) =>
  b.addEventListener('click', () => {
    $('dd-query').value = b.dataset.q;
    runDd();
  })
);
$('btn-copy-dd').addEventListener('click', () => navigator.clipboard?.writeText(state.lastDdMemo || ''));
$('btn-run-treasury').addEventListener('click', runTreasury);
$('btn-copy-squads').addEventListener('click', () => navigator.clipboard?.writeText(state.lastSquadsMemo || ''));
$('btn-connect-tr-wallet').addEventListener('click', async () => {
  const prov = window.solana || window.phantom?.solana || window.solflare;
  if (!prov || typeof prov.connect !== 'function') {
    alert('No browser Solana wallet detected. Paste any Solana multisig/vault address directly.');
    return;
  }
  const resp = await prov.connect();
  const pk = resp?.publicKey?.toString?.() || prov.publicKey?.toString?.();
  if (pk) {
    $('tr-wallet').value = pk;
    runTreasury();
  }
});

$('btn-run-scout').addEventListener('click', runScout);
$('btn-copy-scout').addEventListener('click', () => navigator.clipboard?.writeText(state.lastScoutDigest || ''));
$('btn-refresh-log').addEventListener('click', loadMcpAndLog);

$('btn-open-key').addEventListener('click', () => $('key-modal').classList.remove('is-hidden'));
$('btn-close-key').addEventListener('click', () => $('key-modal').classList.add('is-hidden'));
$('btn-save-key').addEventListener('click', () => {
  state.cgTier = $('cg-tier').value;
  state.cgKey = $('cg-key').value.trim();
  $('key-modal').classList.add('is-hidden');
  loadHealth();
});
$('btn-clear-key').addEventListener('click', () => {
  state.cgKey = '';
  state.cgTier = 'public';
  $('cg-key').value = '';
  $('cg-tier').value = 'public';
  $('key-modal').classList.add('is-hidden');
  loadHealth();
});

// Boot with live Scenario 2 (Sandwich / Bad Quote Trap) or Clean JUP Swap so judges immediately see live grounded execution!
loadHealth();
applyLiveScenario('clean_jup');
