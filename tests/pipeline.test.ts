import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CallPipeline, type ClaimedJob } from '../src/pipeline.js';
import type { Call, Verdict } from '../src/schemas.js';

const directories: string[] = [];
const createStore = (options: { maxAttempts?: number; clock?: () => number } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-'));
  directories.push(directory);
  const path = join(directory, 'calls.sqlite');
  return { path, store: new CallPipeline(path, { clock: () => 100, ...options }) };
};
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const testCall = (text = 'Please confirm your identity.') : Call => ({
  call_id: 'call-1', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30',
  borrower_authorised_off_hours: false,
  turns: [{ speaker: 'agent', text }, { speaker: 'borrower', text: 'Yes, that is me.' }]
});
const finalVerdict = (claim: ClaimedJob): Verdict => ({ call_id: claim.call.call_id, policy_version: '1.0.0', status: 'PASS', findings: [] });

describe('pipeline idempotency and privacy', () => {
  it('returns the existing job for identical content and rejects changed content', () => {
    const { store } = createStore();
    const first = store.ingest(testCall(), 1);
    const duplicate = store.ingest(testCall(), 2);
    expect(duplicate).toEqual({ jobId: first.jobId, duplicate: true, status: 'PENDING' });
    expect(() => store.ingest(testCall('Different content'), 3)).toThrow('Call ID already exists with different content');
    store.close();
  });

  it('runs R5 on raw text, stores redacted turns for both speakers and never writes raw identifiers', () => {
    const { path, store } = createStore();
    const raw = 'PAN ABCDE1234F, Aadhaar 123456789012, card 4532015112830366, phone +1 650 555 0199, digits four five three two zero one five one one two eight three zero three six six';
    const input = testCall(raw);
    input.turns[1]!.text = raw;
    store.ingest(input);
    const saved = store.getJob('call-1')!;
    expect(saved.r5.outcome).toBe('violation');
    expect(saved.redactedCall.turns.every((turn) => !turn.text.includes('ABCDE1234F') && !turn.text.includes('4532015112830366') && !turn.text.includes('+1 650 555 0199'))).toBe(true);
    store.close();
    const files = ['calls.sqlite', 'calls.sqlite-wal', 'calls.sqlite-shm'];
    const bytes = Buffer.concat(files.flatMap((file) => {
      try { return [readFileSync(join(path.slice(0, path.lastIndexOf('\\') + 1), file))]; } catch { return []; }
    }));
    for (const identifier of ['ABCDE1234F', '123456789012', '4532015112830366', '+1 650 555 0199', 'four five three two zero']) {
      expect(bytes.includes(Buffer.from(identifier))).toBe(false);
    }
  });

  it('does not include submitted values in validation errors', () => {
    const { store } = createStore();
    const sensitive = { call_id: 'PRIVATE_RAW_VALUE', started_at: 'not-a-time', turns: [{ text: 'ABCDE1234F' }] };
    let message = '';
    try { store.ingest(sensitive); } catch (error) { message = (error as Error).message; }
    expect(message).toBe('Invalid call payload');
    expect(message).not.toContain('PRIVATE_RAW_VALUE');
    store.close();
  });
});

describe('leases, atomic finalization and audit chain', () => {
  it('recovers after a crash before commit and writes exactly one final result', () => {
    const { store } = createStore();
    store.ingest(testCall());
    const first = store.claim('worker-a', 10, 100)!;
    expect(() => store.complete(first, finalVerdict(first), 101, () => { throw new Error('simulated crash'); })).toThrow();
    expect(store.getJob('call-1')?.status).toBe('PROCESSING');
    expect(store.db.prepare('SELECT count(*) AS count FROM audit_log').get()).toEqual({ count: 0 });
    expect(store.claim('worker-b', 10, 111)).not.toBeNull();
    store.runOne('worker-c', 10, 122);
    expect(store.getJob('call-1')?.status).toBe('COMPLETED');
    expect(store.db.prepare('SELECT count(*) AS count FROM audit_log').get()).toEqual({ count: 1 });
    store.close();
  });

  it('takes over an expired lease and rejects a stale worker', () => {
    const { store } = createStore();
    store.ingest(testCall());
    const stale = store.claim('worker-old', 10, 100)!;
    const current = store.claim('worker-new', 10, 110)!;
    expect(current.token).not.toBe(stale.token);
    expect(() => store.complete(stale, finalVerdict(stale), 111)).toThrow('Lease is no longer owned by this worker');
    store.complete(current, finalVerdict(current), 111);
    expect(store.getJob('call-1')?.status).toBe('COMPLETED');
    store.close();
  });

  it('does not let two connections claim the same file-backed job', () => {
    const { path, store: workerOne } = createStore();
    const workerTwo = new CallPipeline(path);
    workerOne.ingest(testCall());
    const claims = [workerOne.claim('one', 1000, 100), workerTwo.claim('two', 1000, 100)];
    expect(claims.filter(Boolean)).toHaveLength(1);
    workerOne.close(); workerTwo.close();
  });

  it('detects tampering with an audit record', () => {
    const { store } = createStore();
    store.ingest(testCall());
    const claim = store.claim('worker-a', 1000, 100)!;
    store.complete(claim, finalVerdict(claim), 101);
    expect(store.verifyAudit()).toBe(true);
    store.db.exec('DROP TRIGGER audit_no_update');
    store.db.prepare("UPDATE audit_log SET payload_json = '{\"changed\":true}' WHERE sequence = 1").run();
    expect(store.verifyAudit()).toBe(false);
    store.close();
  });

  it('moves a job to DEAD_LETTER after the attempt limit and lease expiry', () => {
    const { store } = createStore({ maxAttempts: 1 });
    store.ingest(testCall());
    store.claim('worker-a', 10, 100);
    expect(store.claim('worker-b', 10, 110)).toBeNull();
    expect(store.getJob('call-1')?.status).toBe('DEAD_LETTER');
    expect(store.verifyAudit()).toBe(true);
    store.close();
  });
});
