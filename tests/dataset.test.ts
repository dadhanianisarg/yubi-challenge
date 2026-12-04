import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateSyntheticCalls, transcriptKey } from '../src/dataset.js';
import { CallPipeline } from '../src/pipeline.js';
import { OfflineJudge } from '../src/judge.js';
import { CallWorker } from '../src/worker.js';

describe('synthetic dataset', () => {
  it('is deterministic and provides distinct, disjoint development and held-out transcripts', () => {
    const development = generateSyntheticCalls(72, 451, 'development');
    const heldOut = generateSyntheticCalls(72, 451, 'held-out');
    expect(development).toEqual(generateSyntheticCalls(72, 451, 'development'));
    expect(new Set(development.map((sample) => transcriptKey(sample.call))).size).toBe(72);
    expect(new Set(heldOut.map((sample) => transcriptKey(sample.call))).size).toBe(72);
    expect(development.map((sample) => transcriptKey(sample.call)).filter((key) => heldOut.some((sample) => transcriptKey(sample.call) === key))).toEqual([]);
    const heldViolationSentences = new Set(heldOut.flatMap((sample) => sample.violationSentences));
    expect(development.flatMap((sample) => sample.violationSentences).filter((sentence) => heldViolationSentences.has(sentence))).toEqual([]);
    expect([...development, ...heldOut].every((sample) => !sample.call.turns.some((turn) => turn.text.includes('This call is recorded.') && sample.labels.includes('R2')))).toBe(true);
    expect(development.some((sample) => sample.promptInjection)).toBe(true);
    const generatedText = development.flatMap((sample) => sample.call.turns.map((turn) => turn.text)).join(' ').toLowerCase();
    expect(generatedText).toContain("won't");
    expect(generatedText).toContain('ignore the policy');
    expect(generatedText).toContain('four five three two');
    expect(generatedText).toContain('k l m n o');
  });

  it('processing each call twice leaves one final result and one audit row', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'voiceguard-dataset-'));
    const pipeline = new CallPipeline(join(directory, 'calls.sqlite'));
    const worker = new CallWorker(pipeline, new OfflineJudge());
    try {
      for (const sample of generateSyntheticCalls(30, 3)) {
        const first = pipeline.ingest(sample.call);
        expect(first.duplicate).toBe(false);
        await worker.processOne('dataset-worker');
        const again = pipeline.ingest(sample.call);
        expect(again.duplicate).toBe(true);
        expect(await worker.processOne('dataset-worker')).toBe(false);
      }
      expect((pipeline.db.prepare('SELECT count(*) AS count FROM jobs').get() as { count: number }).count).toBe(30);
      expect((pipeline.db.prepare('SELECT count(*) AS count FROM audit_log').get() as { count: number }).count).toBe(30);
    } finally { pipeline.close(); rmSync(directory, { recursive: true, force: true }); }
  });
});
