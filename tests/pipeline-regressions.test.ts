import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ruleR5 } from '../src/rules.js';
import { redactText } from '../src/redaction.js';
import { CallPipeline } from '../src/pipeline.js';
import type { Call } from '../src/schemas.js';

const input = (call_id = 'safe-call_1', speaker: 'agent' | 'borrower' = 'agent', text = 'Hello there.') : Call => ({
  call_id, started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30', borrower_authorised_off_hours: false,
  turns: [{ speaker, text }]
});
const makeStore = (options: object = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-regression-'));
  const path = join(directory, 'pipeline.sqlite');
  const store = new CallPipeline(path, { clock: () => 100, ...options });
  return { directory, path, store };
};

describe('shared identifier detector regressions', () => {
  it.each([
    ['mixed spoken and typed card digits', 'card four five three two 0 one five one one two eight three zero three six six'],
    ['dots and commas between spoken and typed digits', 'card 4.5,3 2-0,1 5.1 1,2 8.3 0,3 6-6'],
    ['PAN spoken as spaced characters', 'A . B , C - D E 1 . 2, 3 - 4 F']
  ])('R5 flags %s and redaction masks the exact original span', (_label, text) => {
    const call = input('safe-call_2', 'agent', text);
    expect(ruleR5.evaluate(call).outcome).toBe('violation');
    const redacted = redactText(text);
    expect(redacted).not.toContain('4532');
    expect(redacted).not.toContain('A . B');
  });

  it('does not flag or redact an ordinary EMI amount', () => {
    const text = 'Your EMI is 4500 a month.';
    expect(ruleR5.evaluate(input('safe-call_3', 'agent', text)).outcome).toBe('clear');
    expect(redactText(text)).toBe(text);
  });
  it('redacts email addresses before storage or external judgement', () => {
    expect(redactText('Please contact Borrower.Name+loan@example.co.in today.')).toBe('Please contact [REDACTED_EMAIL] today.');
  });
});

describe('safe identifiers and audit anchors', () => {
  it.each(['not safe', 'phone-9876543210', 'ABCDE1234F'])('rejects unsafe call_id without echoing it', (call_id) => {
    const { store, directory } = makeStore();
    let message = '';
    try { store.ingest(input(call_id)); } catch (error) { message = (error as Error).message; }
    expect(message).toBe('Invalid call payload');
    expect(message).not.toContain(call_id);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('detects a finished job whose audit entry is missing', () => {
    const { store, directory } = makeStore();
    store.ingest(input()); store.runOne('worker', 1000, 100);
    store.db.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit_log;');
    expect(store.verifyAudit()).toBe(false);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('detects a verdict that no longer matches its audit payload', () => {
    const { store, directory } = makeStore();
    store.ingest(input()); store.runOne('worker', 1000, 100);
    store.db.prepare("UPDATE jobs SET verdict_json = '{\"changed\":true}' WHERE call_id = 'safe-call_1'").run();
    expect(store.verifyAudit()).toBe(false);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('hashes a timestamp and exposes a checkpoint that detects tail deletion', () => {
    const { store, directory } = makeStore();
    store.ingest(input()); store.runOne('worker', 1000, 100);
    const entry = store.db.prepare('SELECT payload_json FROM audit_log').get() as { payload_json: string };
    expect(JSON.parse(entry.payload_json)).toHaveProperty('timestamp');
    const checkpoint = store.getAuditCheckpoint();
    expect(checkpoint.count).toBe(1);
    expect(typeof checkpoint.hash).toBe('string');
    store.db.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit_log;');
    expect(store.verifyAudit(checkpoint)).toBe(false);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('uses the injected clock at completion rather than claim time', () => {
    let clock = 100;
    const { store, directory } = makeStore({ clock: () => clock });
    store.ingest(input(), 100);
    const claim = store.claim('worker', 1000, 100)!;
    clock = 200;
    store.complete(claim, { call_id: claim.call.call_id, policy_version: '1.0.0', status: 'PASS', findings: [] });
    const entry = store.db.prepare('SELECT payload_json FROM audit_log').get() as { payload_json: string };
    expect(JSON.parse(entry.payload_json).timestamp).toBe(200);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('does not throw or leave a corrupt stored row claimed', () => {
    const { store, directory } = makeStore();
    store.ingest(input());
    store.db.prepare("UPDATE jobs SET redacted_call = 'not-json' WHERE call_id = 'safe-call_1'").run();
    expect(() => store.claim('worker', 1000, 100)).not.toThrow();
    expect((store.db.prepare('SELECT status FROM jobs WHERE call_id = ?').get('safe-call_1') as { status: string }).status).toBe('DEAD_LETTER');
    expect(store.verifyAudit()).toBe(true);
    store.close(); rmSync(directory, { recursive: true, force: true });
  });

  it('runs the final image as the unprivileged node user', () => {
    const dockerfile = readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/USER\s+node/);
  });
});
