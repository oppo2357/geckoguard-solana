import crypto from 'node:crypto';
import type { DecisionLogEntry } from './types.js';

export function fingerprintPayload(payload: unknown): { receiptId: string; sha256: string } {
  const canonical = JSON.stringify(payload);
  const sha256 = crypto.createHash('sha256').update(canonical).digest('hex');
  return {
    receiptId: `gg_${sha256.slice(0, 12)}`,
    sha256,
  };
}

export class DecisionAuditLog {
  private readonly entries: DecisionLogEntry[] = [];
  private readonly maxEntries: number;

  constructor(maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  record(entry: DecisionLogEntry): void {
    this.entries.unshift(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.length = this.maxEntries;
    }
  }

  list(limit = 30): DecisionLogEntry[] {
    return this.entries.slice(0, Math.max(1, Math.min(limit, this.maxEntries)));
  }

  stats(): { total: number; allow: number; warn: number; block: number } {
    let allow = 0;
    let warn = 0;
    let block = 0;
    for (const e of this.entries) {
      if (e.verdict === 'ALLOW') allow++;
      else if (e.verdict === 'WARN') warn++;
      else block++;
    }
    return { total: this.entries.length, allow, warn, block };
  }
}
