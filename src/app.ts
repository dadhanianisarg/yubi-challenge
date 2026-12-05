import express, { type NextFunction, type Request, type Response } from 'express';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CallPipeline, type ReviewDecision } from './pipeline.js';
import { CallSchema, RuleIdSchema } from './schemas.js';

const ReviewSchema = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('confirm'), reason: z.string().max(1000).optional() }),
  z.object({ decision: z.literal('dismiss'), reason: z.string().trim().min(1).max(1000) })
]);
const statuses = ['PASS', 'VIOLATION', 'NEEDS_REVIEW', 'DEAD_LETTER'] as const;
const statusFilterSchema = z.enum(statuses);
const severitySchema = z.enum(['critical', 'high', 'medium', 'low']);
const severityRank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));

export type AppOptions = { onCallAccepted?: () => void };

export function createApp(pipeline: CallPipeline, options: AppOptions = {}): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb', strict: true }));

  app.get('/health', (_request, response) => response.status(200).json({ status: 'ok' }));

  app.post('/api/calls', (request, response) => {
    const parsed = CallSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Invalid call payload' });
    try {
      const accepted = pipeline.ingest(parsed.data);
      options.onCallAccepted?.();
      return response.status(accepted.duplicate ? 200 : 202).json({ call_id: parsed.data.call_id, duplicate: accepted.duplicate, status: accepted.status });
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('already exists with different content')) return response.status(409).json({ error: 'Call ID already exists with different content' });
      return response.status(400).json({ error: 'Call could not be accepted' });
    }
  });

  app.get('/api/calls', (request, response) => {
    const rawStatus = request.query.status;
    const rawSeverity = request.query.severity;
    const rawRuleId = request.query.rule_id;
    const rawLimit = request.query.limit;
    const rawQuery = request.query.q;
    const requestedStatuses = typeof rawStatus === 'string' && rawStatus.length ? rawStatus.split(',') : [];
    if (requestedStatuses.some((status) => !statusFilterSchema.safeParse(status).success)) return response.status(400).json({ error: 'Invalid status filter' });
    const severity = typeof rawSeverity === 'string' ? severitySchema.safeParse(rawSeverity) : null;
    if (rawSeverity !== undefined && (!severity || !severity.success)) return response.status(400).json({ error: 'Invalid severity filter' });
    const ruleId = typeof rawRuleId === 'string' ? RuleIdSchema.safeParse(rawRuleId) : null;
    if (rawRuleId !== undefined && (!ruleId || !ruleId.success)) return response.status(400).json({ error: 'Invalid rule filter' });
    const limit = rawLimit === undefined ? 200 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return response.status(400).json({ error: 'Invalid result limit' });
    const query = typeof rawQuery === 'string' ? rawQuery.trim().toLocaleLowerCase('en').slice(0, 100) : '';

    let records = pipeline.listCalls(1000);
    if (requestedStatuses.length) records = records.filter((record) => requestedStatuses.includes(record.status));
    if (severity?.success) records = records.filter((record) => record.verdict.findings.some((finding) => finding.severity === severity.data));
    if (ruleId?.success) records = records.filter((record) => record.verdict.findings.some((finding) => finding.rule_id === ruleId.data));
    if (query) records = records.filter((record) => record.call_id.toLocaleLowerCase('en').includes(query));
    records.sort((left, right) => {
      const leftSeverity = Math.min(...left.verdict.findings.map((finding) => severityRank[finding.severity] ?? 4), 4);
      const rightSeverity = Math.min(...right.verdict.findings.map((finding) => severityRank[finding.severity] ?? 4), 4);
      if (leftSeverity !== rightSeverity) return leftSeverity - rightSeverity;
      if ((left.status === 'NEEDS_REVIEW') !== (right.status === 'NEEDS_REVIEW')) return left.status === 'NEEDS_REVIEW' ? -1 : 1;
      return right.updated_at - left.updated_at;
    });
    const total = records.length;
    return response.json({ items: records.slice(0, limit), total });
  });

  app.get('/api/calls/:callId', (request, response) => {
    const record = pipeline.getCall(request.params.callId!);
    if (!record) return response.status(404).json({ error: 'Call not found' });
    return response.json(record);
  });

  app.get('/api/summary', (_request, response) => response.json(pipeline.getSummary()));

  app.post('/api/calls/:callId/review', (request, response) => {
    const parsed = ReviewSchema.safeParse(request.body);
    if (!parsed.success) return response.status(400).json({ error: 'Invalid review decision' });
    const existing = pipeline.getCall(request.params.callId!);
    if (!existing) return response.status(404).json({ error: 'Call not found' });
    try {
      const review = pipeline.submitReview(request.params.callId!, parsed.data.decision as ReviewDecision, parsed.data.reason ?? '');
      const updated = pipeline.getCall(request.params.callId!)!;
      return response.status(201).json({ review, verdict: updated.verdict });
    } catch {
      return response.status(409).json({ error: 'Review is unavailable for this call' });
    }
  });

  app.get('/api/audit/verify', (_request, response) => {
    const auditCheckpoint = pipeline.getAuditCheckpoint();
    const reviewCheckpoint = pipeline.getReviewCheckpoint();
    return response.json({ valid: pipeline.verifyAudit(), audit: auditCheckpoint, reviews: reviewCheckpoint });
  });

  app.use(express.static(publicDir, { index: false, fallthrough: true }));
  app.get('/', (_request, response) => response.sendFile(`${publicDir}/index.html`));

  app.use((error: unknown, _request: Request, response: Response, _next: NextFunction) => {
    const status = typeof error === 'object' && error !== null && 'status' in error && error.status === 413 ? 413 : 400;
    response.status(status).json({ error: status === 413 ? 'Request body is too large' : 'Invalid request body' });
  });
  return app;
}

export const app = createApp(new CallPipeline(':memory:'));
