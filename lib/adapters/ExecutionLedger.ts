import type { LedgerEntry, Order } from "../types";

/**
 * ExecutionLedger: append-only record of every simulated fill, hash-chained so
 * tampering with any past entry breaks verification of everything after it.
 *
 * AWS mapping (production):
 * - Primary store: Amazon DynamoDB table (PK = account, SK = seq) written with
 *   a conditional put (attribute_not_exists) so sequence numbers can't be
 *   overwritten or reused.
 * - DynamoDB Streams -> Lambda -> S3 bucket with Object Lock (compliance mode)
 *   for an immutable, WORM audit archive.
 * - Hashes would be SHA-256, with the chain head periodically signed by an
 *   AWS KMS asymmetric key. (Amazon QLDB reached end of support in July 2025,
 *   so it is not an option.)
 *
 * The demo keeps entries in memory and uses FNV-1a, which is NOT cryptographic.
 */
export interface ExecutionLedger {
  readonly name: string;
  record(order: Order): LedgerEntry;
  entries(): readonly LedgerEntry[];
  head(): LedgerEntry | undefined;
  verify(): boolean;
}

export const GENESIS_HASH = "00000000";

export class InMemoryExecutionLedger implements ExecutionLedger {
  readonly name = "InMemoryExecutionLedger (FNV-1a chain, demo only)";
  private log: LedgerEntry[] = [];

  record(order: Order): LedgerEntry {
    const prevHash = this.log.length ? this.log[this.log.length - 1].hash : GENESIS_HASH;
    const seq = this.log.length + 1;
    const ts = order.ts;
    const entry: LedgerEntry = { seq, ts, order, prevHash, hash: hashEntry(seq, ts, order, prevHash) };
    this.log.push(entry);
    return entry;
  }

  entries(): readonly LedgerEntry[] {
    return this.log;
  }

  head(): LedgerEntry | undefined {
    return this.log[this.log.length - 1];
  }

  verify(): boolean {
    let prev = GENESIS_HASH;
    for (const e of this.log) {
      if (e.prevHash !== prev || e.hash !== hashEntry(e.seq, e.ts, e.order, e.prevHash)) return false;
      prev = e.hash;
    }
    return true;
  }
}

function hashEntry(seq: number, ts: number, order: Order, prevHash: string): string {
  return fnv1a(`${seq}|${ts}|${prevHash}|${JSON.stringify(order)}`);
}

function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
