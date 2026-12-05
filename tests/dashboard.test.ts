import { readFileSync } from 'node:fs';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { formatIst, keyboardAction, reviewDecisionPayload, statusText } from '../public/ui-utils.js';
import { createApp } from '../src/app.js';
import { CallPipeline } from '../src/pipeline.js';
import { generateSyntheticCalls } from '../src/dataset.js';
import { CallWorker } from '../src/worker.js';
import { OfflineJudge } from '../src/judge.js';

describe('dashboard presentation helpers', () => {
  it('formats call times in IST with the review desk date style', () => {
    expect(formatIst('2026-01-01T04:30:00.000Z')).toBe('1 Jan 2026, 10:00 am IST');
  });

  it('uses sentence case for machine verdict labels', () => {
    expect(statusText('NEEDS_REVIEW')).toBe('Needs review');
    expect(statusText('VIOLATION')).toBe('Violation');
  });

  it('does not fire review shortcuts while typing or editing content', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(keyboardAction({ key: 'n', target: { tagName } })).toBeNull();
    }
    expect(keyboardAction({ key: 'd', target: { tagName: 'DIV', isContentEditable: true } })).toBeNull();
    expect(keyboardAction({ key: 'n', target: { tagName: 'BUTTON' } })).toBe('next');
    expect(keyboardAction({ key: 'c', target: { tagName: 'BODY' } })).toBe('confirm');
    expect(keyboardAction({ key: 'd', target: { tagName: 'BODY' } })).toBe('dismiss');
  });

  it('requires a reason in the dashboard before sending a dismissal', () => {
    expect(reviewDecisionPayload('dismiss', '  ')).toBeNull();
    expect(reviewDecisionPayload('dismiss', 'Reviewed source recording')).toEqual({ decision: 'dismiss', reason: 'Reviewed source recording' });
  });

  it('has a narrow-screen single-column layout and an explicit empty queue state', () => {
    const css = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
    const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
    expect(css).toMatch(/@media\s*\(max-width:\s*760px\)[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(app).toContain('No calls match these filters.');
  });

  it('returns a real empty queue and chooses startup examples for review and critical severity', async () => {
    const emptyPipeline = new CallPipeline(':memory:');
    try {
      const response = await request(createApp(emptyPipeline)).get('/api/calls?status=VIOLATION,NEEDS_REVIEW');
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ total: 0, items: [] });
    } finally { emptyPipeline.close(); }

    const generated = generateSyntheticCalls(72, 20261204, 'development', 'startup-desk-v2');
    const startupSamples = [generated.find((sample) => sample.labels.includes('R2')), generated.find((sample) => sample.labels.includes('R5'))];
    expect(startupSamples.every(Boolean)).toBe(true);
    const pipeline = new CallPipeline(':memory:');
    try {
      for (const sample of startupSamples) pipeline.ingest(sample!.call);
      const worker = new CallWorker(pipeline, new OfflineJudge(), { sampleRate: 0 });
      expect(await worker.processOne('startup-check')).toBe(true);
      expect(await worker.processOne('startup-check')).toBe(true);
      const records = startupSamples.map((sample) => pipeline.getCall(sample!.call.call_id)!);
      expect(records.map((record) => record.verdict.status)).toContain('NEEDS_REVIEW');
      expect(records.find((record) => record.verdict.findings.some((finding) => finding.rule_id === 'R5'))?.verdict.findings.some((finding) => finding.severity === 'critical')).toBe(true);
    } finally { pipeline.close(); }
  });
});
