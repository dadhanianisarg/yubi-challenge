import policy from './policy/v1.json' with { type: 'json' };
import { CallSchema, VerdictSchema, type Call, type Finding, type Verdict } from './schemas.js';
import { rules, type Rule } from './rules.js';

export function evaluateCall(input: Call, configuredRules: readonly Rule[] = rules): Verdict {
  const findings: Finding[] = [];
  let hasViolation = false;
  let hasUnclear = false;
  for (const rule of configuredRules) {
    try {
      const result = rule.evaluate(input);
      if (result.outcome === 'violation') hasViolation = true;
      if (result.outcome === 'unclear') hasUnclear = true;
      if (result.finding && result.outcome !== 'clear') findings.push(result.finding);
    } catch {
      hasUnclear = true;
      findings.push({ rule_id: rule.id, severity: policy.severities[rule.id] as Finding['severity'], turn_index: null, evidence: '', message: `Rule ${rule.id} could not be evaluated; manual review is required.` });
    }
  }
  const normalizeRisk = (text: string): string => text.toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  const hasRiskTerm = policy.safetyNetRiskTerms.some((term) => input.turns.some((turn) => (` ${normalizeRisk(turn.text)} `).includes(` ${normalizeRisk(term)} `)));
  if (hasRiskTerm && !hasViolation && !hasUnclear) {
    hasUnclear = true;
    findings.push({ rule_id: 'R3', severity: 'high', turn_index: null, evidence: '', message: 'A configured risk term was detected without a matching rule finding; review is required.' });
  }
  const status = hasViolation ? 'VIOLATION' : hasUnclear ? 'NEEDS_REVIEW' : 'PASS';
  return VerdictSchema.parse({ call_id: input.call_id, policy_version: policy.version, status, findings });
}

export function validateAndEvaluate(input: unknown): Verdict {
  return evaluateCall(CallSchema.parse(input));
}
