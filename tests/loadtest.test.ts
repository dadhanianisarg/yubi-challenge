import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSyntheticCalls } from '../src/dataset.js';
import { CallPipeline } from '../src/pipeline.js';

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe('multi-process file queue', () => {
  it('drains a file-backed backlog using separate worker processes exactly once', async () => {
    const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const workerScript = join(projectRoot, 'dist', 'loadtest.js');
    execFileSync(process.execPath, [join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(projectRoot, 'tsconfig.json')], { cwd: projectRoot, stdio: 'pipe' });

    const directory = mkdtempSync(join(tmpdir(), 'voiceguard-multiprocess-test-'));
    directories.push(directory);
    const databasePath = join(directory, 'calls.sqlite');
    const pipeline = new CallPipeline(databasePath);
    const samples = generateSyntheticCalls(12, 8102, 'development', 'multi-process-test');
    try {
      for (const sample of samples) pipeline.ingest(sample.call);
      const children = [1, 2].map((index) => fork(workerScript, ['--worker', databasePath, '5000', `test-worker-${index}`, '0'], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
      const childReports = await Promise.all(children.map((child) => new Promise<{ type: string; report?: { completed: number } }>((resolvePromise, rejectPromise) => {
        let stderr = '';
        let report: { type: string; report?: { completed: number } } | undefined;
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
        child.on('message', (message) => {
          const result = message as { type?: string; report?: { completed: number }; error?: string };
          if (result.type === 'error') rejectPromise(new Error(result.error));
          if (result.type === 'done') report = result as { type: string; report?: { completed: number } };
        });
        child.on('error', rejectPromise);
        child.on('exit', (code, signal) => {
          if (code !== 0) rejectPromise(new Error(`Worker exited with ${code}/${signal}: ${stderr}`));
          else if (report) resolvePromise(report);
          else rejectPromise(new Error(`Worker exited without a report: ${stderr}`));
        });
      })));
      expect(childReports.every((report) => report.type === 'done')).toBe(true);
      const counts = pipeline.db.prepare('SELECT count(*) AS jobs, count(DISTINCT call_id) AS calls, sum(CASE WHEN status = \'COMPLETED\' THEN 1 ELSE 0 END) AS completed FROM jobs').get() as { jobs: number; calls: number; completed: number };
      const audits = pipeline.db.prepare('SELECT count(*) AS count, count(DISTINCT job_id) AS unique_jobs FROM audit_log').get() as { count: number; unique_jobs: number };
      expect(counts).toEqual({ jobs: samples.length, calls: samples.length, completed: samples.length });
      expect(audits).toEqual({ count: samples.length, unique_jobs: samples.length });
      expect(pipeline.verifyAudit()).toBe(true);
    } finally { pipeline.close(); }
  }, 30_000);
});
