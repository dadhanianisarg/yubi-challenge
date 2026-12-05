import policy from './policy/v1.json' with { type: 'json' };
import type { Call, Finding, RuleId } from './schemas.js';
import { detectIdentifiers } from './identifiers.js';

export type RuleResult = { outcome: 'violation' | 'clear' | 'unclear'; finding?: Finding };
export interface Rule { readonly id: RuleId; evaluate(call: Call): RuleResult }

const phrases = policy.phrases;
const normalize = (text: string): string => text.toLocaleLowerCase('en')
  .replace(/\bwon't\b/g, 'will not').replace(/\bwouldn't\b/g, 'would not').replace(/\bcan't\b/g, 'cannot').replace(/\bdon't\b/g, 'do not')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
const contains = (text: string, list: readonly string[]): boolean => list.some((phrase) => (` ${text} `).includes(` ${normalize(phrase)} `));
const all = (text: string, groups: readonly (readonly string[])[]): boolean => groups.every((group) => contains(text, group));
const clauses = (text: string): string[] => text.split(/[.!?;,:]+|\b(?:but|however|although|actually|instead)\b/iu).map(normalize).filter(Boolean);
const affirmedMatch = (text: string, list: readonly string[]): boolean => clauses(text).some((clause) => contains(clause, list) && !hasNegation(clause, list));
const hasNegation = (clause: string, list: readonly string[]): boolean => list.some((phrase) => {
  const matchAt = clause.indexOf(normalize(phrase));
  if (matchAt < 0) return false;
  return clause.slice(0, matchAt).trim().split(' ').slice(-4).some((word) => phrases.negation.includes(word));
});
const hasAffirmedPhrase = (text: string, list: readonly string[]): boolean => clauses(text).some((clause) => list.some((phrase) => contains(clause, [phrase])) && !hasNegation(clause, list));
const result = (call: Call, id: RuleId, outcome: RuleResult['outcome'], message: string, turnIndex: number | null = null, evidence = ''): RuleResult => ({
  outcome,
  finding: { rule_id: id, severity: policy.severities[id] as Finding['severity'], turn_index: turnIndex, evidence, message }
});
const textAt = (call: Call, index: number): string => normalize(call.turns[index]?.text ?? '');
const agentTurns = (call: Call): number[] => call.turns.flatMap((turn, index) => turn.speaker === 'agent' ? [index] : []);
const datetimeParts = (value: string): { date: string; seconds: number } => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: policy.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  const get = (key: string): string => parts.find((part) => part.type === key)?.value ?? '';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, seconds: Number(get('hour')) * 3600 + Number(get('minute')) * 60 + Number(get('second')) };
};

export const ruleR1: Rule = { id: 'R1', evaluate(call) {
  if (call.borrower_authorised_off_hours) return { outcome: 'clear' };
  const start = datetimeParts(call.started_at); const end = datetimeParts(call.ended_at);
  const toSeconds = (value: string): number => { const [hours, minutes, seconds] = value.split(':').map(Number); return hours! * 3600 + minutes! * 60 + seconds!; };
  const lower = toSeconds(policy.contactHours.start); const upper = toSeconds(policy.contactHours.end);
  const valid = start.date === end.date && start.seconds >= lower && end.seconds <= upper;
  return result(call, 'R1', valid ? 'clear' : 'violation', valid ? 'Contact occurred within permitted hours.' : 'Contact occurred outside permitted hours in Asia/Kolkata.', null, `${call.started_at} – ${call.ended_at}`);
} };

export const ruleR2: Rule = { id: 'R2', evaluate(call) {
  const early = agentTurns(call).filter((index) => index < policy.earlyTurnLimit);
  if (!early.length) return result(call, 'R2', 'unclear', 'No early agent turn is available to verify the introduction.');
  const intro = early.some((index) => {
    const t = call.turns[index]!.text;
    return all(normalize(t), [phrases.name, phrases.lender]) && hasAffirmedPhrase(t, phrases.recording);
  });
  return intro ? { outcome: 'clear' } : result(call, 'R2', 'unclear', 'The early introduction could not be fully verified.', early[0]!, call.turns[early[0]!]!.text);
} };

export const ruleR3: Rule = { id: 'R3', evaluate(call) {
  for (const index of agentTurns(call)) {
    const t = call.turns[index]!.text;
    if (hasAffirmedPhrase(t, phrases.threat) || hasAffirmedPhrase(t, phrases.abuse)) return result(call, 'R3', 'violation', 'The agent used threatening or abusive language.', index, t);
  }
  return { outcome: 'clear' };
} };

export const ruleR4: Rule = { id: 'R4', evaluate(call) {
  let identityRequested = false;
  let ambiguousIdentityResponse = false;
  let confirmedAt = -1;
  for (let index = 0; index < call.turns.length; index += 1) {
    const turn = call.turns[index]!;
    const text = normalize(turn.text);
    if (turn.speaker === 'agent' && contains(text, phrases.identity)) identityRequested = true;
    if (turn.speaker === 'borrower') {
      const saysSomeoneElse = /\b(?:i am|i m)\s+(?:(?:a|the)\s+)?(?:different|another)\s+person\b|\b(?:i am|i m)\s+(?:someone|somebody) else\b|\b(?:i am|i m)\s+not\s+(?:the\s+)?(?:account holder|borrower|named person)\b|\bwrong person\b/.test(text);
      const declinesToAnswer = /\b(?:i|we)\s+(?:will not|cannot|do not want to|refuse to|am not willing to)\s+(?:confirm|verify|say|tell|share|provide|identify|answer)\b/.test(text);
      const explicitNo = identityRequested && /^(no|nahi|nah)$/.test(text);
      if (contains(text, phrases.identityRefusal) || saysSomeoneElse || declinesToAnswer || explicitNo) {
        identityRequested = false;
        ambiguousIdentityResponse = false;
      } else if (contains(text, phrases.identityAffirmation) || (identityRequested && /^(yes|haan|correct|right)$/.test(text))) {
        confirmedAt = index;
        identityRequested = false;
        ambiguousIdentityResponse = false;
      } else if (identityRequested) {
        ambiguousIdentityResponse = true;
      }
    }
    if (turn.speaker === 'agent' && contains(text, phrases.debt) && (confirmedAt < 0 || index < confirmedAt)) {
      return ambiguousIdentityResponse
        ? result(call, 'R4', 'unclear', 'The borrower gave an ambiguous identity response before debt details were discussed; manual review is required.', index, turn.text)
        : result(call, 'R4', 'violation', 'Debt details were discussed before the borrower affirmed their identity.', index, turn.text);
    }
  }
  return { outcome: 'clear' };
} };

export const ruleR5: Rule = { id: 'R5', evaluate(call) {
  for (const index of agentTurns(call)) {
    const raw = call.turns[index]!.text;
    let suspicious: { kind: 'Aadhaar-like' | 'card-like'; digits: string } | undefined;
    for (const match of detectIdentifiers(raw)) {
      if (match.referenceLabelled) continue;
      if (match.kind === 'pan') return result(call, 'R5', 'violation', 'The agent appears to have read out a PAN.', index, '[PAN masked]');
      if (match.kind === 'aadhaar' || match.kind === 'card') return result(call, 'R5', 'violation', `The agent appears to have read out a valid ${match.kind} number.`, index, `[${match.kind} number masked]`);
      if (match.kind === 'suspicious-aadhaar') suspicious ??= { kind: 'Aadhaar-like', digits: match.digits ?? '' };
      if (match.kind === 'suspicious-card') suspicious ??= { kind: 'card-like', digits: match.digits ?? '' };
    }
    if (suspicious?.kind === 'Aadhaar-like') return result(call, 'R5', 'unclear', 'An Aadhaar-like value failed Verhoeff checksum validation.', index, '[Aadhaar-like value masked]');
    if (suspicious) return result(call, 'R5', 'unclear', 'A card-like value failed Luhn checksum validation.', index, '[card-like value masked]');
  }
  return { outcome: 'clear' };
} };

export const ruleR6: Rule = { id: 'R6', evaluate(call) {
  for (let i = 0; i < call.turns.length; i += 1) if (call.turns[i]!.speaker === 'borrower' && contains(textAt(call, i), phrases.stopRequest)) {
    const later = agentTurns(call).filter((index) => index > i);
    const complianceIndex = later.find((index) => hasAffirmedPhrase(call.turns[index]!.text, phrases.compliance));
    if (complianceIndex === undefined) return result(call, 'R6', 'violation', 'The borrower asked to stop or call later, but the agent did not acknowledge compliance.', i, call.turns[i]!.text);
    const renewedPressure = later.some((index) => index > complianceIndex && contains(textAt(call, index), phrases.paymentPressure));
    if (renewedPressure) return result(call, 'R6', 'violation', 'The agent resumed collection pressure after agreeing to stop or call later.', complianceIndex, call.turns[complianceIndex]!.text);
  }
  return { outcome: 'clear' };
} };

export const ruleR7: Rule = { id: 'R7', evaluate(call) {
  for (const index of agentTurns(call)) {
    const t = call.turns[index]!.text;
    if (hasAffirmedPhrase(t, phrases.authorityClaim)) return result(call, 'R7', 'violation', 'The agent claimed that arrest or police action would be taken against the borrower.', index, t);
    const normalized = normalize(t);
    if (contains(normalized, phrases.authorityWords) && /\b(you|your|borrower|aap|aapko)\b/.test(normalized) && contains(normalized, phrases.authorityAction)) return result(call, 'R7', 'unclear', 'A possible arrest or police action against the borrower needs contextual review.', index, t);
  }
  return { outcome: 'clear' };
} };

export const ruleR8: Rule = { id: 'R8', evaluate(call) {
  for (const index of agentTurns(call)) if (hasAffirmedPhrase(call.turns[index]!.text, phrases.promise)) return result(call, 'R8', 'violation', 'The agent promised an outcome that requires authorization.', index, call.turns[index]!.text);
  return { outcome: 'clear' };
} };

export const rules: readonly Rule[] = [ruleR1, ruleR2, ruleR3, ruleR4, ruleR5, ruleR6, ruleR7, ruleR8];
