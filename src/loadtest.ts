import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, cpus, availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CallPipeline, evaluateClaimedJob, type ClaimedJob } from './pipeline.js';
import { generateSyntheticCalls } from './dataset.js';
import { OfflineJudge, mergeJudgeResult, shouldJudgePass } from './judge.js';
import type { Verdict } from './schemas.js';
import policy from './policy/v1.json' with { type: 'json' };

const DEFAULT_CALLS = 5_000;
const DEFAULT_LEASE_MS = Number(process.env.LOADTEST_LEASE_MS ?? 1_000);
const NORMAL_LEASE_MS = 30_000;
const PROCESSING_DELAY_MS = Number(process.env.LOADTEST_CLAIM_DELAY_MS ?? 0);

type WorkerReport = { workerId: string; completed: number; processingMs: number[]; busyErrors: number; busyRetries: number };
type RunReport = {
  label: string;
  workers: number;
  recovery: boolean;
  drainMs: number;
  callsPerSecond: number;
  processingMs: { p50: number; p95: number; p99: number };
  sqliteBusyErrors: number;
  retries: number;
  sqliteBusyRetries: number;
  deadLetters: number;
  workerCrashes: number;
  verdicts: Map<string, string>;
};

const errorCode = (error: unknown): string => typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : '';
const isBusy = (error: unknown): boolean => errorCode(error).startsWith('SQLITE_BUSY') || errorCode(error).startsWith('SQLITE_LOCKED') || (error instanceof Error && /database is (?:locked|busy)/i.test(error.message));
const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!.toFixed(3));
};
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
  return JSON.stringify(value);
};
const nowMs = (): number => Number(process.hrtime.bigint()) / 1_000_000;

async function removeRunDirectory(directory: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { rmSync(directory, { recursive: true, force: true }); return; }
    catch (error) {
      if (errorCode(error) !== 'EBUSY' || attempt >= 19) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

async function completeOffline(pipeline: CallPipeline, claim: ClaimedJob, judge: OfflineJudge, report: WorkerReport): Promise<void> {
  let verdict: Verdict = evaluateClaimedJob(claim);
  if (verdict.status === 'NEEDS_REVIEW' || (verdict.status === 'PASS' && shouldJudgePass(claim.call.call_id, policy.judge.passSampleRate))) {
    const reply = await judge.judge();
    verdict = mergeJudgeResult(verdict, reply, false);
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      pipeline.complete(claim, verdict, pipeline.currentTime(), undefined, judge.metadata);
      return;
    } catch (error) {
      if (!isBusy(error) || attempt >= 19) throw error;
      report.busyErrors += 1;
      report.busyRetries += 1;
      await delay(Math.min(5 * (attempt + 1), 50));
    }
  }
}

export async function runWorkerProcess(databasePath: string, leaseMs: number, workerId: string, claimDelayMs = 0, notify: (message: unknown) => void = () => undefined): Promise<WorkerReport> {
  const pipeline = new CallPipeline(databasePath);
  const judge = new OfflineJudge();
  const report: WorkerReport = { workerId, completed: 0, processingMs: [], busyErrors: 0, busyRetries: 0 };
  let announcedFirstClaim = false;
  try {
    while (true) {
      let claim: ClaimedJob | null;
      try { claim = pipeline.claim(workerId, leaseMs); }
      catch (error) {
        if (!isBusy(error) || report.busyRetries >= 100) throw error;
        report.busyErrors += 1;
        report.busyRetries += 1;
        await delay(Math.min(5 * report.busyRetries, 50));
        continue;
      }
      if (!claim) {
        const active = pipeline.db.prepare("SELECT count(*) AS count FROM jobs WHERE status IN ('PENDING','PROCESSING')").get() as { count: number };
        if (active.count === 0) break;
        await delay(10);
        continue;
      }
      if (!announcedFirstClaim) {
        announcedFirstClaim = true;
        notify({ type: 'claimed', workerId, jobId: claim.id });
      }
      if (claimDelayMs > 0) await delay(claimDelayMs);
      const started = nowMs();
      await completeOffline(pipeline, claim, judge, report);
      report.processingMs.push(nowMs() - started);
      report.completed += 1;
    }
    return report;
  } finally { pipeline.close(); }
}

function startWorker(databasePath: string, leaseMs: number, workerId: string, claimDelayMs: number): ChildProcess {
  const script = fileURLToPath(import.meta.url);
  return fork(script, ['--worker', databasePath, String(leaseMs), workerId, String(claimDelayMs)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
}

async function launchWorkers(databasePath: string, count: number, leaseMs: number, recovery: boolean): Promise<{ reports: WorkerReport[]; crashes: number }> {
  const reports: WorkerReport[] = [];
  const monitor = (child: ChildProcess, label: string, onMessage: (message: { type?: string; report?: WorkerReport; error?: string }) => void = () => undefined): Promise<void> => new Promise((resolvePromise, rejectPromise) => {
    let stdout = '';
    let stderr = '';
    let report: WorkerReport | undefined;
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('message', (message: unknown) => {
      if (!message || typeof message !== 'object') return;
      const msg = message as { type?: string; report?: WorkerReport; error?: string };
      if (msg.type === 'done' && msg.report) { report = msg.report; reports.push(msg.report); }
      if (msg.type === 'error') rejectPromise(new Error(`${label} failed: ${msg.error ?? 'unknown error'}\n${stderr}`));
      onMessage(msg);
    });
    child.on('error', rejectPromise);
    child.on('exit', (code, signal) => {
      if (code === 0 && report) return resolvePromise();
      rejectPromise(new Error(`${label} exited with code ${code}, signal ${signal}. stdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });

  if (!recovery) {
    const children = Array.from({ length: count }, (_, index) => startWorker(databasePath, leaseMs, `load-${index + 1}`, 0));
    await Promise.all(children.map((child, index) => monitor(child, `Worker ${index + 1}`)));
    return { reports, crashes: 0 };
  }

  const victim = startWorker(databasePath, leaseMs, 'load-victim', Math.max(leaseMs * 3, 300));
  let killed = false;
  const victimDone = monitor(victim, 'Recovery victim', (message) => {
    if (!killed && message.type === 'claimed') { killed = true; victim.kill('SIGKILL'); }
  }).then(() => { throw new Error('Recovery victim exited cleanly before being killed.'); }, (error: unknown) => {
    if (!killed || !(error instanceof Error) || !error.message.includes('signal SIGKILL')) throw error;
  });
  await victimDone;
  const survivors = Array.from({ length: count - 1 }, (_, index) => startWorker(databasePath, NORMAL_LEASE_MS, `load-${index + 1}`, 0));
  await Promise.all(survivors.map((child, index) => monitor(child, `Recovery worker ${index + 1}`)));
  if (!killed) throw new Error('Recovery run did not kill its victim after the first claim.');
  return { reports, crashes: 1 };
}

function assertRun(pipeline: CallPipeline, expectedCalls: number): Map<string, string> {
  const summary = pipeline.getSummary();
  const jobs = pipeline.db.prepare('SELECT count(*) AS count, count(DISTINCT call_id) AS unique_calls, sum(CASE WHEN verdict_json IS NULL THEN 1 ELSE 0 END) AS unfinished FROM jobs').get() as { count: number; unique_calls: number; unfinished: number };
  const audits = pipeline.db.prepare('SELECT count(*) AS count, count(DISTINCT job_id) AS unique_jobs FROM audit_log').get() as { count: number; unique_jobs: number };
  if (jobs.count !== expectedCalls || jobs.unique_calls !== expectedCalls || jobs.unfinished !== 0 || summary.byJobStatus.COMPLETED !== expectedCalls) throw new Error(`Incomplete run: expected ${expectedCalls} completed unique jobs; got ${JSON.stringify({ jobs, summary })}`);
  if (audits.count !== expectedCalls || audits.unique_jobs !== expectedCalls || !pipeline.verifyAudit()) throw new Error(`Audit verification failed: ${JSON.stringify({ audits, checkpoint: pipeline.getAuditCheckpoint(), reviewCheckpoint: pipeline.getReviewCheckpoint() })}`);
  const rows = pipeline.db.prepare('SELECT call_id, verdict_json FROM jobs ORDER BY call_id').all() as unknown as Array<{ call_id: string; verdict_json: string }>;
  if (rows.length !== expectedCalls || rows.some((row) => !row.verdict_json)) throw new Error('Missing or duplicate final verdict rows.');
  return new Map(rows.map((row) => [row.call_id, stable(JSON.parse(row.verdict_json))]));
}

async function runOnce(label: string, workers: number, calls: ReturnType<typeof generateSyntheticCalls>, expected?: Map<string, string>, recovery = false, leaseMs = NORMAL_LEASE_MS): Promise<RunReport> {
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-loadtest-'));
  const databasePath = join(directory, 'calls.sqlite');
  const pipeline = new CallPipeline(databasePath);
  try {
    for (const sample of calls) pipeline.ingest(sample.call);
    const queued = pipeline.db.prepare("SELECT count(*) AS count FROM jobs WHERE status = 'PENDING'").get() as { count: number };
    if (queued.count !== calls.length) throw new Error(`${label}: expected a ${calls.length}-job backlog before processing, found ${queued.count}.`);
    const started = nowMs();
    const { reports, crashes } = await launchWorkers(databasePath, workers, leaseMs, recovery);
    const drainMs = nowMs() - started;
    const verdicts = assertRun(pipeline, calls.length);
    if (expected && stable([...verdicts]) !== stable([...expected])) throw new Error(`${label}: final verdicts differ from the single-worker baseline.`);
    const workerTimes = reports.flatMap((report) => report.processingMs);
    const busyErrors = reports.reduce((sum, report) => sum + report.busyErrors, 0);
    const sqliteBusyRetries = reports.reduce((sum, report) => sum + report.busyRetries, 0);
    const retries = Number((pipeline.db.prepare('SELECT sum(CASE WHEN attempt_count > 1 THEN attempt_count - 1 ELSE 0 END) AS count FROM jobs').get() as { count: number | null }).count ?? 0);
    const deadLetters = Number((pipeline.db.prepare("SELECT count(*) AS count FROM jobs WHERE status = 'DEAD_LETTER'").get() as { count: number }).count);
    if (deadLetters !== 0) throw new Error(`${label}: ${deadLetters} jobs reached DEAD_LETTER.`);
    return {
      label, workers, recovery, drainMs: Number(drainMs.toFixed(1)), callsPerSecond: Number((calls.length / (drainMs / 1000)).toFixed(2)),
      processingMs: { p50: percentile(workerTimes, 0.5), p95: percentile(workerTimes, 0.95), p99: percentile(workerTimes, 0.99) },
      sqliteBusyErrors: busyErrors, retries, sqliteBusyRetries, deadLetters, workerCrashes: crashes,
      verdicts
    };
  } finally { pipeline.close(); await removeRunDirectory(directory); }
}

async function workerEntry(args: string[]): Promise<void> {
  const [, databasePath, leaseRaw, workerId, delayRaw] = args;
  const report = await runWorkerProcess(resolve(databasePath!), Number(leaseRaw), workerId!, Number(delayRaw), (message) => process.send?.(message));
  process.send?.({ type: 'done', report });
  process.disconnect?.();
}

function printReport(report: RunReport): void {
  const { verdicts: _verdicts, ...visible } = report;
  process.stdout.write(`${JSON.stringify({ ...visible, drainMs: `${visible.drainMs} ms`, callsPerSecond: `${visible.callsPerSecond} calls/s`, node: process.version, cpu: `${cpus()[0]?.model ?? 'unknown'} (${availableParallelism()} logical CPUs)` }, null, 2)}\n`);
}

async function main(): Promise<void> {
  const callCount = Number(process.env.LOADTEST_CALLS ?? DEFAULT_CALLS);
  const recoveryLease = Number(process.env.LOADTEST_LEASE_MS ?? DEFAULT_LEASE_MS);
  if (!Number.isInteger(callCount) || callCount < 1 || !Number.isInteger(recoveryLease) || recoveryLease < 10) throw new Error('LOADTEST_CALLS and LOADTEST_LEASE_MS must be positive integers, and lease must be at least 10 ms.');
  const calls = generateSyntheticCalls(callCount, 20261205, 'development', 'loadtest');
  process.stdout.write(`Ingesting ${calls.length} calls before starting workers; a file-backed backlog is required. Node ${process.version}; CPU ${cpus()[0]?.model ?? 'unknown'} (${availableParallelism()} logical CPUs).\n`);
  let baseline: Map<string, string> | undefined;
  for (const workers of [1, 2, 4]) {
    const report = await runOnce(`${workers}-worker`, workers, calls, baseline);
    baseline ??= report.verdicts;
    printReport(report);
  }
  const recovery = await runOnce('4-worker-recovery', 4, calls, baseline, true, recoveryLease);
  printReport(recovery);
  process.stdout.write(`Capacity comparison: 100,000 calls/day averages ${(100_000 / 86_400).toFixed(3)} calls/s; target is 25 calls/s. Processing times exclude LLM time; this test uses the offline judge.\n`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  if (process.argv[2] === '--worker') {
    void workerEntry(process.argv.slice(2)).catch((error: unknown) => {
      process.send?.({ type: 'error', error: error instanceof Error ? error.stack ?? error.message : String(error) });
      process.exitCode = 1;
      process.disconnect?.();
    });
  } else {
    void main().catch((error: unknown) => { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); process.exitCode = 1; });
  }
}
