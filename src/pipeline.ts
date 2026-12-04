import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CallSchema, VerdictSchema, type Call, type Finding, type Verdict } from './schemas.js';
import policy from './policy/v1.json' with { type: 'json' };
import { redactCall } from './redaction.js';
import { rules, type RuleResult } from './rules.js';
import { evaluateCall } from './engine.js';

type JobStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'DEAD_LETTER';
type JobRow = { id: string; call_id: string; policy_version: string; content_hash: string; redacted_call: string; r5_result: string; status: JobStatus; attempt_count: number; lease_token: string | null; lease_until: number | null; verdict_json: string | null };
export type ClaimedJob = { id: string; token: string; call: Call; r5: RuleResult; attempt: number };
export type IngestResult = { jobId: string; duplicate: boolean; status: JobStatus };
type AuditRow = { sequence: number; payload_json: string; previous_hash: string; record_hash: string };

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  return JSON.stringify(value);
};
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const safeR5 = (result: RuleResult): string => JSON.stringify(result);
const rowToJob = (row: JobRow): ClaimedJob => ({ id: row.id, token: row.lease_token!, call: CallSchema.parse(JSON.parse(row.redacted_call)), r5: JSON.parse(row.r5_result) as RuleResult, attempt: row.attempt_count });

export class CallPipeline {
  readonly db: DatabaseSync;
  readonly maxAttempts: number;

  constructor(path: string, options: { maxAttempts?: number } = {}) {
    this.db = new DatabaseSync(path);
    this.maxAttempts = options.maxAttempts ?? 3;
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, call_id TEXT NOT NULL, policy_version TEXT NOT NULL, content_hash TEXT NOT NULL,
        redacted_call TEXT NOT NULL, r5_result TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('PENDING','PROCESSING','COMPLETED','DEAD_LETTER')),
        attempt_count INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until INTEGER,
        verdict_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE(call_id, policy_version)
      );
      CREATE TABLE IF NOT EXISTS audit_log (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
        payload_json TEXT NOT NULL, previous_hash TEXT NOT NULL, record_hash TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
    `);
  }

  ingest(input: unknown, now = Date.now()): IngestResult {
    const parsed = CallSchema.safeParse(input);
    if (!parsed.success) throw new Error('Invalid call payload');
    const call = parsed.data;
    const contentHash = sha256(canonical(call));
    const existing = this.db.prepare('SELECT id, content_hash, status FROM jobs WHERE call_id = ? AND policy_version = ?').get(call.call_id, policy.version) as { id: string; content_hash: string; status: JobStatus } | undefined;
    if (existing) {
      if (existing.content_hash !== contentHash) throw new Error('Call ID already exists with different content');
      return { jobId: existing.id, duplicate: true, status: existing.status };
    }

    const rawR5 = rules.find((rule) => rule.id === 'R5')!.evaluate(call);
    const redacted = redactCall(call);
    const id = randomUUID();
    try {
      this.db.prepare(`INSERT INTO jobs (id, call_id, policy_version, content_hash, redacted_call, r5_result, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`).run(id, call.call_id, policy.version, contentHash, canonical(redacted), safeR5(rawR5), now, now);
    } catch {
      const raced = this.db.prepare('SELECT id, content_hash, status FROM jobs WHERE call_id = ? AND policy_version = ?').get(call.call_id, policy.version) as { id: string; content_hash: string; status: JobStatus } | undefined;
      if (raced?.content_hash === contentHash) return { jobId: raced.id, duplicate: true, status: raced.status };
      throw new Error('Call could not be accepted');
    }
    return { jobId: id, duplicate: false, status: 'PENDING' };
  }

  claim(workerId: string, leaseMs: number, now = Date.now()): ClaimedJob | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.deadLetterExhausted(now);
      const row = this.db.prepare(`SELECT * FROM jobs WHERE attempt_count < ? AND
        (status = 'PENDING' OR (status = 'PROCESSING' AND lease_until <= ?)) ORDER BY created_at, id LIMIT 1`).get(this.maxAttempts, now) as JobRow | undefined;
      if (!row) { this.db.exec('COMMIT'); return null; }
      const token = `${workerId}:${randomUUID()}`;
      this.db.prepare(`UPDATE jobs SET status = 'PROCESSING', attempt_count = attempt_count + 1, lease_token = ?, lease_until = ?, updated_at = ? WHERE id = ?`).run(token, now + leaseMs, now, row.id);
      const updated = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id) as JobRow;
      this.db.exec('COMMIT');
      return rowToJob(updated);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  complete(claim: ClaimedJob, verdict: Verdict, now = Date.now(), beforeCommit?: () => void): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(claim.id) as JobRow | undefined;
      if (!row || row.status !== 'PROCESSING' || row.lease_token !== claim.token || row.lease_until === null || row.lease_until <= now) throw new Error('Lease is no longer owned by this worker');
      const safeVerdict = VerdictSchema.parse(verdict);
      this.appendAudit(claim.id, safeVerdict);
      this.db.prepare(`UPDATE jobs SET status = 'COMPLETED', verdict_json = ?, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(canonical(safeVerdict), now, claim.id);
      beforeCommit?.();
    });
  }

  fail(claim: ClaimedJob, now = Date.now(), beforeCommit?: () => void): void {
    this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(claim.id) as JobRow | undefined;
      if (!row || row.status !== 'PROCESSING' || row.lease_token !== claim.token || row.lease_until === null || row.lease_until <= now) throw new Error('Lease is no longer owned by this worker');
      if (row.attempt_count >= this.maxAttempts) {
        const deadLetter: Verdict = { call_id: row.call_id, policy_version: row.policy_version, status: 'DEAD_LETTER', findings: [] };
        this.appendAudit(row.id, deadLetter);
        this.db.prepare(`UPDATE jobs SET status = 'DEAD_LETTER', verdict_json = ?, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(canonical(deadLetter), now, row.id);
      } else {
        this.db.prepare(`UPDATE jobs SET status = 'PENDING', lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(now, row.id);
      }
      beforeCommit?.();
    });
  }

  runOne(workerId: string, leaseMs = 30_000, now = Date.now()): boolean {
    const claim = this.claim(workerId, leaseMs, now);
    if (!claim) return false;
    const nonR5 = rules.filter((rule) => rule.id !== 'R5');
    const base = evaluateCall(claim.call, nonR5);
    const findings: Finding[] = [...base.findings];
    if (claim.r5.outcome !== 'clear' && claim.r5.finding) findings.push(claim.r5.finding);
    const status = claim.r5.outcome === 'violation' || base.status === 'VIOLATION' ? 'VIOLATION' : claim.r5.outcome === 'unclear' || base.status === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'PASS';
    this.complete(claim, { ...base, status, findings }, now);
    return true;
  }

  getJob(callId: string): { id: string; status: JobStatus; attempt_count: number; verdict: Verdict | null; redactedCall: Call; r5: RuleResult } | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE call_id = ? AND policy_version = ?').get(callId, policy.version) as JobRow | undefined;
    return row ? { id: row.id, status: row.status, attempt_count: row.attempt_count, verdict: row.verdict_json ? VerdictSchema.parse(JSON.parse(row.verdict_json)) : null, redactedCall: CallSchema.parse(JSON.parse(row.redacted_call)), r5: JSON.parse(row.r5_result) as RuleResult } : null;
  }

  verifyAudit(): boolean {
    const rows = this.db.prepare('SELECT sequence, payload_json, previous_hash, record_hash FROM audit_log ORDER BY sequence').all() as unknown as AuditRow[];
    let previousHash = 'GENESIS';
    for (const row of rows) {
      if (row.previous_hash !== previousHash || sha256(`${previousHash}\n${row.payload_json}`) !== row.record_hash) return false;
      previousHash = row.record_hash;
    }
    return true;
  }

  close(): void { this.db.close(); }

  private appendAudit(jobId: string, verdict: Verdict): void {
    const previous = this.db.prepare('SELECT record_hash FROM audit_log ORDER BY sequence DESC LIMIT 1').get() as { record_hash: string } | undefined;
    const previousHash = previous?.record_hash ?? 'GENESIS';
    const payloadJson = canonical({ job_id: jobId, verdict });
    this.db.prepare('INSERT INTO audit_log (job_id, payload_json, previous_hash, record_hash) VALUES (?, ?, ?, ?)').run(jobId, payloadJson, previousHash, sha256(`${previousHash}\n${payloadJson}`));
  }

  private deadLetterExhausted(now: number): void {
    const expired = this.db.prepare(`SELECT * FROM jobs WHERE status = 'PROCESSING' AND lease_until <= ? AND attempt_count >= ?`).all(now, this.maxAttempts) as unknown as JobRow[];
    for (const row of expired) {
      const verdict: Verdict = { call_id: row.call_id, policy_version: row.policy_version, status: 'DEAD_LETTER', findings: [] };
      this.appendAudit(row.id, verdict);
      this.db.prepare(`UPDATE jobs SET status = 'DEAD_LETTER', verdict_json = ?, lease_token = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(canonical(verdict), now, row.id);
    }
  }

  private transaction(action: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try { action(); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
