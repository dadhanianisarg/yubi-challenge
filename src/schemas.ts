import { z } from 'zod';

const isoOffsetDateTime = z.string().datetime({ offset: true });

export const CallSchema = z.object({
  call_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  started_at: isoOffsetDateTime,
  ended_at: isoOffsetDateTime,
  borrower_authorised_off_hours: z.boolean(),
  turns: z.array(z.object({
    speaker: z.enum(['agent', 'borrower']),
    text: z.string()
  })).min(1)
}).superRefine((call, context) => {
  if (Date.parse(call.ended_at) < Date.parse(call.started_at)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['ended_at'], message: 'End time must not be before start time' });
  }
});

export const RuleIdSchema = z.enum(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8']);
export const SeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export const StatusSchema = z.enum(['PASS', 'VIOLATION', 'NEEDS_REVIEW', 'DEAD_LETTER']);

export const FindingSchema = z.object({
  rule_id: RuleIdSchema,
  severity: SeveritySchema,
  turn_index: z.number().int().nonnegative().nullable(),
  evidence: z.string(),
  message: z.string().min(1)
});

export const VerdictSchema = z.object({
  call_id: z.string().min(1),
  policy_version: z.string().min(1),
  status: StatusSchema,
  findings: z.array(FindingSchema)
});

export type Call = z.infer<typeof CallSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;
export type RuleId = z.infer<typeof RuleIdSchema>;
