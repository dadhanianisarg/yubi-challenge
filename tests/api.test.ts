import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { CallPipeline } from '../src/pipeline.js';
import { CallWorker } from '../src/worker.js';
import { OfflineJudge } from '../src/judge.js';
import type { Call } from '../src/schemas.js';

const openPipelines: CallPipeline[] = [];
const createPipeline = (): CallPipeline => {
  const pipeline = new CallPipeline(':memory:');
  openPipelines.push(pipeline);
  return pipeline;
};
afterEach(() => { while (openPipelines.length) openPipelines.pop()!.close(); });

const call = (call_id: string, agentText: string, borrowerText?: string): Call => ({
  call_id,
  started_at: '2026-01-01T10:00:00+05:30',
  ended_at: '2026-01-01T10:01:00+05:30',
  borrower_authorised_off_hours: false,
  turns: [
    { speaker: 'agent', text: 'Hello, my name is Sample Agent from Example Bank. This call is recorded.' },
    ...(borrowerText ? [{ speaker: 'borrower' as const, text: borrowerText }] : []),
    { speaker: 'agent', text: agentText }
  ]
});

async function process(pipeline: CallPipeline, input: Call): Promise<void> {
  pipeline.ingest(input);
  const worker = new CallWorker(pipeline, new OfflineJudge(), { sampleRate: 0 });
  expect(await worker.processOne('api-test-worker')).toBe(true);
}

describe('calls API and review audit', () => {
  it('accepts a call, lists and filters final verdicts, shows details and summary', async () => {
    const pipeline = createPipeline();
    const app = createApp(pipeline);
    await process(pipeline, call('api-threat', 'You will be arrested tomorrow.'));
    const incompleteIntro = { ...call('api-intro', 'This line is never reached.'), turns: [{ speaker: 'agent' as const, text: 'Please confirm the audio is clear.' }] };
    await process(pipeline, incompleteIntro);

    const list = await request(app).get('/api/calls?status=VIOLATION&severity=high&rule_id=R3');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    expect(list.body.items[0].call_id).toBe('api-threat');
    expect(list.body.items[0].verdict.status).toBe('VIOLATION');

    const queue = await request(app).get('/api/calls?status=VIOLATION,NEEDS_REVIEW');
    expect(queue.body.items.map((item: { call_id: string }) => item.call_id)).toEqual(['api-threat', 'api-intro']);

    const detail = await request(app).get('/api/calls/api-threat');
    expect(detail.status).toBe(200);
    expect(detail.body.call.turns[1].text).toContain('arrested tomorrow');
    expect(detail.body.verdict.status).toBe('VIOLATION');

    const summary = await request(app).get('/api/summary');
    expect(summary.status).toBe(200);
    expect(summary.body.byStatus.VIOLATION).toBe(1);
    expect(summary.body.byStatus.NEEDS_REVIEW).toBe(1);
    expect(summary.body.byJobStatus.COMPLETED).toBe(2);

    const audit = await request(app).get('/api/audit/verify');
    expect(audit.body.valid).toBe(true);
    expect(audit.body.audit.count).toBe(2);
  });

  it('records confirm and dismiss separately without changing the machine verdict', async () => {
    const pipeline = createPipeline();
    const app = createApp(pipeline);
    await process(pipeline, call('review-case', 'You will be arrested tomorrow.'));
    const machineVerdict = pipeline.getCall('review-case')!.verdict;

    const missingReason = await request(app).post('/api/calls/review-case/review').send({ decision: 'dismiss' });
    expect(missingReason.status).toBe(400);

    const confirmed = await request(app).post('/api/calls/review-case/review').send({ decision: 'confirm' });
    expect(confirmed.status).toBe(201);
    expect(confirmed.body.verdict).toEqual(machineVerdict);

    const dismissed = await request(app).post('/api/calls/review-case/review').send({ decision: 'dismiss', reason: 'Duplicate report; contact review@example.test' });
    expect(dismissed.status).toBe(201);
    expect(dismissed.body.verdict).toEqual(machineVerdict);
    expect(dismissed.body.review.reason).not.toContain('review@example.test');
    expect((pipeline.db.prepare('SELECT count(*) AS count FROM audit_log').get() as { count: number }).count).toBe(1);
    expect((pipeline.db.prepare('SELECT count(*) AS count FROM review_log').get() as { count: number }).count).toBe(2);
    expect(pipeline.verifyAudit()).toBe(true);
  });

  it('rejects raw invalid data without echoing it and enforces the request body limit', async () => {
    const pipeline = createPipeline();
    const app = createApp(pipeline);
    const rawMarker = '<script>private-marker</script>';
    const invalid = await request(app).post('/api/calls').send({ call_id: rawMarker, transcript: rawMarker });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.body)).not.toContain(rawMarker);

    const tooLarge = await request(app).post('/api/calls').send({ call_id: 'large-body', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30', borrower_authorised_off_hours: false, turns: [{ speaker: 'agent', text: 'x'.repeat(300_000) }] });
    expect(tooLarge.status).toBe(413);
    expect(JSON.stringify(tooLarge.body)).not.toContain('xxxxx');
  });

  it('keeps transcript markup inert in the API and renders through textContent', async () => {
    const pipeline = createPipeline();
    let wakeCount = 0;
    const app = createApp(pipeline, { onCallAccepted: () => { wakeCount += 1; } });
    const malicious = '<script>window.pwned=true</script>';
    const input = call('script-test', 'Thank you for your time.', malicious);
    const submitted = await request(app).post('/api/calls').send(input);
    expect(submitted.status).toBe(202);
    expect(wakeCount).toBe(1);
    await new CallWorker(pipeline, new OfflineJudge(), { sampleRate: 0 }).processOne('script-test-worker');

    const detail = await request(app).get('/api/calls/script-test');
    expect(detail.status).toBe(200);
    expect(detail.body.call.turns.some((turn: { text: string }) => turn.text === malicious)).toBe(true);
    const html = await request(app).get('/');
    expect(html.status).toBe(200);
    expect(html.text).not.toContain(malicious);
    const script = await request(app).get('/app.js');
    expect(script.status).toBe(200);
    expect(script.text).toContain('textContent');
    expect(script.text).not.toContain('innerHTML');
  });

  it('detects review-chain record deletion during verification', async () => {
    const pipeline = createPipeline();
    const app = createApp(pipeline);
    await process(pipeline, call('review-audit', 'You will be arrested tomorrow.'));
    await request(app).post('/api/calls/review-audit/review').send({ decision: 'confirm' });
    expect(pipeline.verifyAudit()).toBe(true);
    pipeline.db.exec('DROP TRIGGER review_no_delete; DELETE FROM review_log;');
    expect(pipeline.verifyAudit()).toBe(false);
  });
});
