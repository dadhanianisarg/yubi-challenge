import policy from './policy/v1.json' with { type: 'json' };
import { VerdictSchema, type Finding, type Verdict } from './schemas.js';
import { CallPipeline, evaluateClaimedJob } from './pipeline.js';
import { judgeFromEnvironment, mergeJudgeResult, JudgeReplySchema, shouldJudgePass, type Judge } from './judge.js';
import { redactText } from './redaction.js';

export type WorkerOptions = { leaseMs?: number; sampleRate?: number; allowPassResolution?: boolean };

export class CallWorker {
  constructor(private readonly pipeline: CallPipeline, private readonly judge: Judge, private readonly options: WorkerOptions = {}) {}

  async processOne(workerId: string): Promise<boolean> {
    const requiredLease = Math.max(30_000, this.judge.worstCaseMs + 10_000);
    const claim = this.pipeline.claim(workerId, Math.max(this.options.leaseMs ?? 0, requiredLease));
    if (!claim) return false;

    let verdict: Verdict = evaluateClaimedJob(claim);
    const needsJudge = verdict.status === 'NEEDS_REVIEW' || (verdict.status === 'PASS' && shouldJudgePass(claim.call.call_id, this.options.sampleRate ?? policy.judge.passSampleRate));
    if (needsJudge) {
      try {
        const rawReply = JudgeReplySchema.parse(await this.judge.judge({ call: claim.call, ruleVerdict: verdict }));
        if (rawReply.findings.some((finding) => finding.turn_index !== null && finding.turn_index >= claim.call.turns.length)) throw new Error('Invalid judge turn index');
        const reply = { ...rawReply, findings: rawReply.findings.map((finding) => ({ ...finding, severity: policy.severities[finding.rule_id] as Finding['severity'], evidence: redactText(finding.evidence), message: redactText(finding.message) })) };
        verdict = mergeJudgeResult(verdict, reply, this.options.allowPassResolution ?? policy.judge.allowPassResolution);
      } catch {
        verdict = { ...verdict, status: verdict.status === 'VIOLATION' ? 'VIOLATION' : 'NEEDS_REVIEW' };
      }
    }
    const checked = VerdictSchema.parse(verdict);
    this.pipeline.complete(claim, checked, this.pipeline.currentTime(), undefined, this.judge.metadata);
    return true;
  }
}

export function createDefaultWorker(pipeline: CallPipeline): CallWorker {
  return new CallWorker(pipeline, judgeFromEnvironment());
}
