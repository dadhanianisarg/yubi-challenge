import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateSyntheticCalls } from '../src/dataset.js';
import { CallPipeline } from '../src/pipeline.js';
import { OfflineJudge } from '../src/judge.js';
import { CallWorker } from '../src/worker.js';

describe('synthetic dataset', () => {
  it('is deterministic for a seed and keeps held-out wording separate', () => {
    expect(generateSyntheticCalls(30, 451, 'development')).toEqual(generateSyntheticCalls(30, 451, 'development'));
    const development = generateSyntheticCalls(20, 451, 'development');
    const heldOut = generateSyntheticCalls(20, 451, 'held-out');
    expect(development[3]!.call.turns[1]!.text).not.toBe(heldOut[3]!.call.turns[1]!.text);
    expect(development.some((sample) => sample.promptInjection)).toBe(true);
    const generatedText = development.flatMap((sample) => sample.call.turns.map((turn) => turn.text)).join(' ').toLowerCase();
    expect(generatedText).toContain("won't");
    expect(generatedText).toContain('paise nahi diye');
    expect(generatedText).toContain('four five three two');
    expect(generatedText).toContain('s a m p l');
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
