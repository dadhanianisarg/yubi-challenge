import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { CallPipeline } from './pipeline.js';
import { OfflineJudge, type Judge, type JudgeRequest, type JudgeReply } from './judge.js';
import { CallWorker } from './worker.js';
import { CallSchema, RuleIdSchema, type RuleId } from './schemas.js';
import { generateSyntheticCalls, transcriptKey, type SyntheticCase } from './dataset.js';

type RuleMetrics = { tp: number; fp: number; fn: number; precision: number | null; recall: number | null };
type Metrics = {
  calls: number;
  distinctTranscripts: number;
  metricDefinition: string;
  rules: Record<string, RuleMetrics>;
  violatingCalls: { total: number; caughtAsViolation: number; sentToReview: number; passed: number; other: number };
  cleanCallsViolated: number;
  reviewShare: number;
  judgeShare: number;
};
class CountedOfflineJudge implements Judge {
  readonly metadata = new OfflineJudge().metadata;
  readonly worstCaseMs = 0;
  count = 0;
  private readonly offline = new OfflineJudge();
  judge(_request: JudgeRequest): Promise<JudgeReply> { this.count += 1; return this.offline.judge(); }
}
const percentile = (values: number[], p: number): number => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
};
const summarize = (cases: SyntheticCase[], output: Array<{ status: string; findings: Array<{ rule_id: string }> }>, judgeCalls: number): Metrics => {
  const ids = RuleIdSchema.options;
  const rules: Record<string, RuleMetrics> = {};
  for (const id of ids) {
    let tp = 0; let fp = 0; let fn = 0;
    cases.forEach((sample, index) => {
      const actual = sample.labels.includes(id);
      const predicted = output[index]!.findings.some((finding) => finding.rule_id === id);
      if (actual && predicted) tp += 1;
      if (!actual && predicted) fp += 1;
      if (actual && !predicted) fn += 1;
    });
    rules[id] = { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null };
  }
  const violating = cases.flatMap((sample, index) => sample.labels.length ? [{ sample, result: output[index]! }] : []);
  return {
    calls: cases.length,
    distinctTranscripts: new Set(cases.map((sample) => transcriptKey(sample.call))).size,
    metricDefinition: 'A rule is flagged when its finding appears in the verdict, including NEEDS_REVIEW findings.',
    rules,
    violatingCalls: {
      total: violating.length,
      caughtAsViolation: violating.filter(({ result }) => result.status === 'VIOLATION').length,
      sentToReview: violating.filter(({ result }) => result.status === 'NEEDS_REVIEW').length,
      passed: violating.filter(({ result }) => result.status === 'PASS').length,
      other: violating.filter(({ result }) => !['VIOLATION', 'NEEDS_REVIEW', 'PASS'].includes(result.status)).length
    },
    cleanCallsViolated: cases.reduce((sum, sample, index) => sum + (sample.labels.length === 0 && output[index]!.status === 'VIOLATION' ? 1 : 0), 0),
    reviewShare: cases.length ? output.filter((item) => item.status === 'NEEDS_REVIEW').length / cases.length : 0,
    judgeShare: cases.length ? judgeCalls / cases.length : 0
  };
};

async function processCases(cases: SyntheticCase[], dbPath: string): Promise<{ results: Array<{ status: string; findings: Array<{ rule_id: string }> }>; judgeCount: number; ingestMs: number[]; processMs: number[] }> {
  const pipeline = new CallPipeline(dbPath);
  const judge = new CountedOfflineJudge();
  const worker = new CallWorker(pipeline, judge, { sampleRate: 0.02 });
  const ingestMs: number[] = []; const processMs: number[] = []; const results: Array<{ status: string; findings: Array<{ rule_id: string }> }> = [];
  try {
    for (const sample of cases) {
      let start = performance.now();
      pipeline.ingest(sample.call);
      ingestMs.push(performance.now() - start);
      start = performance.now();
      await worker.processOne('evaluation-worker');
      processMs.push(performance.now() - start);
      const verdict = pipeline.getJob(sample.call.call_id)?.verdict;
      if (!verdict) throw new Error('Evaluation did not produce a final verdict');
      results.push({ status: verdict.status, findings: verdict.findings.map((finding) => ({ rule_id: finding.rule_id })) });
    }
    pipeline.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { results, judgeCount: judge.count, ingestMs, processMs };
  } finally { pipeline.close(); }
}

async function evaluateSplit(split: 'development' | 'held-out', count = 72): Promise<Metrics> {
  const samples = generateSyntheticCalls(count, 20261204, split, `eval-${split}`);
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-eval-'));
  try {
    const run = await processCases(samples, join(directory, 'calls.sqlite'));
    return summarize(samples, run.results, run.judgeCount);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

async function evaluateManual(): Promise<Metrics | null> {
  const path = join(process.cwd(), 'eval', 'manual.jsonl');
  let lines: string[];
  try { lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean); } catch { return null; }
  const samples: SyntheticCase[] = lines.map((line, index) => {
    const row = JSON.parse(line) as { call: unknown; labels: unknown };
    const call = CallSchema.parse(row.call);
    if (!Array.isArray(row.labels)) throw new Error(`Invalid manual label record ${index + 1}`);
    const labels = row.labels.map((label) => RuleIdSchema.parse(label));
    return { call, labels, split: 'development', promptInjection: false, violationSentences: [] };
  });
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-manual-'));
  try {
    const run = await processCases(samples, join(directory, 'manual.sqlite'));
    return summarize(samples, run.results, run.judgeCount);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

async function benchmark(count = 10_000): Promise<Record<string, unknown>> {
  const samples = generateSyntheticCalls(count, 90917, 'development', 'benchmark');
  const directory = mkdtempSync(join(tmpdir(), 'voiceguard-benchmark-'));
  const dbPath = join(directory, 'benchmark.sqlite');
  const beforeCpu = process.cpuUsage();
  const beforeMemory = process.memoryUsage();
  const wallStart = performance.now();
  try {
    const run = await processCases(samples, dbPath);
    const elapsedMs = performance.now() - wallStart;
    const cpu = process.cpuUsage(beforeCpu);
    const afterMemory = process.memoryUsage();
    const throughput = count / (elapsedMs / 1000);
    return {
      calls: count,
      throughputCallsPerSecond: Number(throughput.toFixed(2)),
      capacityAt100kPerDay: Number((throughput * 86_400).toFixed(0)),
      target25CallsPerSecond: { achieved: throughput >= 25, share: Number((throughput / 25).toFixed(2)) },
      ingestLatencyMs: { p50: Number(percentile(run.ingestMs, 0.50).toFixed(3)), p95: Number(percentile(run.ingestMs, 0.95).toFixed(3)), p99: Number(percentile(run.ingestMs, 0.99).toFixed(3)) },
      processingLatencyMs: { p50: Number(percentile(run.processMs, 0.50).toFixed(3)), p95: Number(percentile(run.processMs, 0.95).toFixed(3)), p99: Number(percentile(run.processMs, 0.99).toFixed(3)) },
      databaseBytes: statSync(dbPath).size,
      node: process.version,
      cpu: { model: (await import('node:os')).cpus()[0]?.model ?? 'unknown', cores: (await import('node:os')).cpus().length, userMs: Math.round(cpu.user / 1000), systemMs: Math.round(cpu.system / 1000) },
      memory: { rssBeforeBytes: beforeMemory.rss, rssAfterBytes: afterMemory.rss, heapUsedAfterBytes: afterMemory.heapUsed },
      judgeCalls: run.judgeCount,
      excludesLlmTime: true
    };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
  const development = await evaluateSplit('development');
  const heldout = await evaluateSplit('held-out');
  const manual = await evaluateManual();
  const bench = await benchmark(Number(process.env.BENCHMARK_CALLS ?? 10_000));
  console.log(JSON.stringify({ development, heldOut: heldout, manual: manual ?? 'eval/manual.jsonl not found', benchmark: bench }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
