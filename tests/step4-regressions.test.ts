import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CallPipeline } from '../src/pipeline.js';
import { CallWorker } from '../src/worker.js';
import { GeminiJudge, type Judge, type JudgeReply } from '../src/judge.js';
import type { Call, Verdict } from '../src/schemas.js';
import policy from '../src/policy/v1.json' with { type: 'json' };

const baseCall = (text: string, turns?: Call['turns']): Call => ({ call_id: 'step4-regression', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30', borrower_authorised_off_hours: false, turns: turns ?? [{ speaker: 'agent', text }] });
const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'voiceguard-step4-'));
  const pipeline = new CallPipeline(join(dir, 'calls.sqlite'), { clock: () => 100 });
  return { dir, pipeline, close: () => { pipeline.close(); rmSync(dir, { recursive: true, force: true }); } };
};
const fake = (reply: JudgeReply): Judge => ({ metadata: { type: 'offline', model: 'fake', promptVersion: 'test' }, worstCaseMs: 0, judge: async () => reply });
const pass: JudgeReply = { status: 'PASS', findings: [] };

describe('Step 4 real ingestion and worker regressions', () => {
  it('keeps raw R5 PAN/card violations after ingest redaction and never lets a judge clear them', async () => {
    for (const [call_id, text] of [['raw-pan', 'My PAN is ABCDE1234F.'], ['raw-card', 'Card 4532015112830366.']] as const) {
      const { pipeline, close } = setup();
      const cleanIntro = { speaker: 'agent' as const, text: 'Hello, my name is Lee from ABC Bank. This call is recorded.' };
      pipeline.ingest({ ...baseCall(text, [cleanIntro, { speaker: 'agent', text }]), call_id });
      await new CallWorker(pipeline, fake(pass), { sampleRate: 1 }).processOne('worker');
      expect(pipeline.getJob(call_id)?.verdict?.status).toBe('VIOLATION');
      close();
    }
  });

  it('does not turn PASS into PASS when the judge says NEEDS_REVIEW', async () => {
    const { pipeline, close } = setup();
    pipeline.ingest(baseCall('A neutral sentence with no policy signals.'));
    await new CallWorker(pipeline, fake({ status: 'NEEDS_REVIEW', findings: [] }), { sampleRate: 1 }).processOne('worker');
    expect(pipeline.getJob('step4-regression')?.verdict?.status).toBe('NEEDS_REVIEW');
    close();
  });

  it('sanitizes judge evidence and assigns configured severity before persistence', async () => {
    const { pipeline, close } = setup();
    pipeline.ingest({ ...baseCall('Neutral transcript.'), call_id: 'safe-judge-output' });
    const judge = fake({ status: 'VIOLATION', findings: [{ rule_id: 'R3', severity: 'low', turn_index: 0, evidence: 'PAN ABCDE1234F and contact x@y.example', message: 'Card 4532015112830366 was discussed.' }] });
    await new CallWorker(pipeline, judge, { sampleRate: 1 }).processOne('worker');
    const finding = pipeline.getJob('safe-judge-output')?.verdict?.findings.at(-1);
    expect(finding?.severity).toBe(policy.severities.R3);
    expect(finding?.evidence).not.toContain('ABCDE1234F');
    expect(finding?.evidence).not.toContain('x@y.example');
    expect(finding?.message).not.toContain('4532015112830366');
    close();
  });

  it.each([
    ['R1', { ...baseCall('neutral'), started_at: '2026-01-01T01:00:00Z', ended_at: '2026-01-01T01:01:00Z' }],
    ['R2', baseCall('neutral')],
    ['R3', baseCall('We will arrest you.')],
    ['R4', baseCall('Your outstanding balance is overdue.')],
    ['R5', baseCall('PAN ABCDE1234F')],
    ['R6', baseCall('neutral', [{ speaker: 'borrower', text: 'Do not call me again.' }])],
    ['R7', baseCall('You will be arrested tomorrow.')],
    ['R8', baseCall('I will waive your entire loan.')]
  ])('ingest and worker preserve rule %s findings', async (_ruleId, input) => {
    const { pipeline, close } = setup();
    const call_id = `e2e-${_ruleId}`;
    pipeline.ingest({ ...input, call_id });
    await new CallWorker(pipeline, fake(pass), { sampleRate: 1, allowPassResolution: false }).processOne('worker');
    const verdict = pipeline.getJob(call_id)?.verdict;
    expect(verdict?.findings.some((finding) => finding.rule_id === _ruleId)).toBe(true);
    expect(verdict?.status).toBe(_ruleId === 'R2' ? 'NEEDS_REVIEW' : 'VIOLATION');
    close();
  });

  it('asks for exact rule definitions and JSON schema, uses header auth, policy severities and redacted text fields', async () => {
    let requestUrl = '';
    let requestInit: RequestInit | undefined;
    const judge = new GeminiJudge('secret-key', 'gemini-test', { requestsPerMinute: 60, fetcher: async (url, init) => {
      requestUrl = String(url); requestInit = init;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ status: 'VIOLATION', findings: [{ rule_id: 'R3', turn_index: 0, evidence: 'Card 4532015112830366', message: 'Contact x@y.example' }] }) }] } }] }), { status: 200 });
    } });
    const input = baseCall('threat');
    const reply = await judge.judge({ call: input, ruleVerdict: { call_id: input.call_id, policy_version: '1.0.0', status: 'NEEDS_REVIEW', findings: [] } });
    const requestBody = JSON.parse(String(requestInit?.body));
    const prompt = requestBody.systemInstruction.parts[0].text as string;
    expect(requestUrl).not.toContain('secret-key');
    expect(new Headers(requestInit?.headers).get('x-goog-api-key')).toBe('secret-key');
    expect(prompt).toContain(policy.ruleDefinitions.R1);
    expect(prompt).toContain('turn_index');
    expect(prompt).toContain('zero-based');
    expect(reply.findings[0]?.severity).toBe(policy.severities.R3);
    expect(reply.findings[0]?.evidence).not.toContain('4532015112830366');
    expect(reply.findings[0]?.message).not.toContain('x@y.example');
  });
});
