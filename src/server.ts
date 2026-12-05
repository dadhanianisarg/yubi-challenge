import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { CallPipeline } from './pipeline.js';
import { createDefaultWorker } from './worker.js';
import { createApp } from './app.js';
import { generateSyntheticCalls } from './dataset.js';

const port = Number(process.env.PORT ?? 3000);
const databasePath = resolve(process.env.DATABASE_PATH ?? '/app/data/voiceguard.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });

const pipeline = new CallPipeline(databasePath);
const worker = createDefaultWorker(pipeline);
let workerBusy = false;
const drainQueue = async (): Promise<void> => {
  if (workerBusy) return;
  workerBusy = true;
  try {
    while (await worker.processOne('background-worker')) { /* Process accepted calls without holding a transaction during judge requests. */ }
  } catch {
    // Keep the background service alive; failed jobs can be retried by the leased queue.
  } finally { workerBusy = false; }
};

const startupScenarios = generateSyntheticCalls(72, 20261204, 'development', 'startup-desk-v2');
const startupSamples = [startupScenarios.find((sample) => sample.labels.includes('R2')), startupScenarios.find((sample) => sample.labels.includes('R5'))]
  .filter((sample): sample is NonNullable<typeof sample> => Boolean(sample));
for (const sample of startupSamples) {
  try { pipeline.ingest(sample.call); } catch { /* Startup remains available if a prior seed row already exists. */ }
}

const app = createApp(pipeline, { onCallAccepted: () => { void drainQueue(); } });
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`VoiceGuard listening on port ${port}`);
  void drainQueue();
});
const workerTimer = setInterval(() => { void drainQueue(); }, 500);

const shutdown = (): void => {
  clearInterval(workerTimer);
  server.close(() => pipeline.close());
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
