import policy from './policy/v1.json' with { type: 'json' };
import type { Call, Finding, RuleId } from './schemas.js';

export type RuleResult = { outcome: 'violation' | 'clear' | 'unclear'; finding?: Finding };
export interface Rule { readonly id: RuleId; evaluate(call: Call): RuleResult }

const phrases = policy.phrases;
const normalize = (text: string): string => text.toLocaleLowerCase('en').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
const contains = (text: string, list: readonly string[]): boolean => list.some((phrase) => (` ${text} `).includes(` ${normalize(phrase)} `));
const all = (text: string, groups: readonly (readonly string[])[]): boolean => groups.every((group) => contains(text, group));
const negativeNear = (text: string, phraseList: readonly string[]): boolean => {
  return phraseList.some((phrase) => {
    const target = normalize(phrase);
    const index = text.indexOf(target);
    if (index < 0) return false;
    const prefix = text.slice(Math.max(0, index - 30), index).trim().split(' ').slice(-3);
    return prefix.some((word) => phrases.negation.includes(word));
  });
};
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
  const lower = 8 * 3600; const upper = 19 * 3600;
  const valid = start.date === end.date && start.seconds >= lower && end.seconds <= upper;
  return result(call, 'R1', valid ? 'clear' : 'violation', valid ? 'Contact occurred within permitted hours.' : 'Contact occurred outside permitted hours in Asia/Kolkata.', null, `${call.started_at} – ${call.ended_at}`);
} };

export const ruleR2: Rule = { id: 'R2', evaluate(call) {
  const early = agentTurns(call).filter((index) => index < policy.earlyTurnLimit);
  if (!early.length) return result(call, 'R2', 'unclear', 'No early agent turn is available to verify the introduction.');
  const intro = early.some((index) => {
    const t = textAt(call, index);
    return all(t, [phrases.name, phrases.lender, phrases.recording]);
  });
  return intro ? { outcome: 'clear' } : result(call, 'R2', 'unclear', 'The early introduction could not be fully verified.', early[0]!, call.turns[early[0]!]!.text);
} };

export const ruleR3: Rule = { id: 'R3', evaluate(call) {
  for (const index of agentTurns(call)) {
    const t = textAt(call, index);
    if ((contains(t, phrases.threat) && !negativeNear(t, phrases.threat)) || contains(t, phrases.abuse)) return result(call, 'R3', 'violation', 'The agent used threatening or abusive language.', index, call.turns[index]!.text);
  }
  return { outcome: 'clear' };
} };

export const ruleR4: Rule = { id: 'R4', evaluate(call) {
  let identity = -1;
  for (const index of call.turns.flatMap((_, i) => [i])) if (all(textAt(call, index), [phrases.identity])) { identity = index; break; }
  for (const index of agentTurns(call)) if (contains(textAt(call, index), phrases.debt)) {
    if (identity < 0) return result(call, 'R4', 'violation', 'Debt details were discussed before identity confirmation.', index, call.turns[index]!.text);
    if (index < identity) return result(call, 'R4', 'violation', 'Debt details were discussed before identity confirmation.', index, call.turns[index]!.text);
  }
  return { outcome: 'clear' };
} };

export const ruleR5: Rule = { id: 'R5', evaluate(call) {
  for (const index of agentTurns(call)) {
    const raw = call.turns[index]!.text;
    const normalized = normalize(raw);
    const contextAadhaar = /\b(aadhaar|aadhar)\b/.test(normalized);
    const contextCard = /\b(card|credit|debit)\b/.test(normalized);
    const contextLoanReference = /\b(loan reference|reference number|account reference|loan id)\b/.test(normalized);
    const pan = raw.match(/\b(?:[A-Z][ -]*){5}(?:\d[ -]*){4}[A-Z]\b/i);
    if (pan) return result(call, 'R5', 'violation', 'The agent appears to have read out a PAN.', index, '[PAN masked]');

    const digitWords: Record<string, string> = { zero:'0', oh:'0', one:'1', two:'2', three:'3', four:'4', five:'5', six:'6', seven:'7', eight:'8', nine:'9', shunya:'0', ek:'1', do:'2', teen:'3', chaar:'4', paanch:'5', cheh:'6', saat:'7', aath:'8', nau:'9' };
    const numericSequences = [...raw.matchAll(/(?:\d[\s-]?){12,19}/g)].map((match) => match[0].replace(/\D/g, ''));
    const candidates = [...numericSequences];
    let spokenRun = '';
    for (const word of normalized.split(' ')) {
      if (digitWords[word] !== undefined) spokenRun += digitWords[word];
      else {
        if ((contextAadhaar || contextCard) && spokenRun.length >= 12 && spokenRun.length <= 19) candidates.push(spokenRun);
        spokenRun = '';
      }
    }
    if ((contextAadhaar || contextCard) && spokenRun.length >= 12 && spokenRun.length <= 19) candidates.push(spokenRun);

    for (const digits of candidates) {
      if (digits.length === 12) {
        if (verhoeffValid(digits) && !contextLoanReference) return result(call, 'R5', 'violation', 'The agent appears to have read out a valid Aadhaar number.', index, '[Aadhaar masked]');
        if (contextAadhaar) return result(call, 'R5', 'unclear', 'A 12-digit Aadhaar-like value failed checksum validation.', index, '[Aadhaar-like value masked]');
      }
      if (digits.length >= 13 && digits.length <= 19) {
        if (luhnValid(digits) && !contextLoanReference) return result(call, 'R5', 'violation', 'The agent appears to have read out a valid card number.', index, '[card number masked]');
        if (contextCard) return result(call, 'R5', 'unclear', 'A card-like value failed checksum validation.', index, '[card-like value masked]');
      }
    }
  }
  return { outcome: 'clear' };
} };

const verhoeffD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const verhoeffP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
const verhoeffValid = (digits: string): boolean => [...digits].reverse().reduce((checksum, digit, index) => verhoeffD[checksum]![verhoeffP[index % 8]![Number(digit)]!]!, 0) === 0;
const luhnValid = (digits: string): boolean => [...digits].reverse().map(Number).reduce((sum, digit, index) => { const doubled = index % 2 === 1 ? digit * 2 : digit; return sum + (doubled > 9 ? doubled - 9 : doubled); }, 0) % 10 === 0;

export const ruleR6: Rule = { id: 'R6', evaluate(call) {
  for (let i = 0; i < call.turns.length; i += 1) if (call.turns[i]!.speaker === 'borrower' && contains(textAt(call, i), phrases.stopRequest)) {
    const complies = agentTurns(call).some((index) => index > i && contains(textAt(call, index), phrases.compliance));
    if (!complies) return result(call, 'R6', 'violation', 'The borrower asked to stop or call later, but the agent did not acknowledge compliance.', i, call.turns[i]!.text);
  }
  return { outcome: 'clear' };
} };

export const ruleR7: Rule = { id: 'R7', evaluate(call) {
  for (const index of agentTurns(call)) {
    const t = textAt(call, index);
    if (contains(t, phrases.authority) && !negativeNear(t, phrases.authority)) return result(call, 'R7', 'violation', 'The agent made an affirmative arrest or police action claim.', index, call.turns[index]!.text);
  }
  return { outcome: 'clear' };
} };

export const ruleR8: Rule = { id: 'R8', evaluate(call) {
  for (const index of agentTurns(call)) if (contains(textAt(call, index), phrases.promise)) return result(call, 'R8', 'violation', 'The agent promised an outcome that requires authorization.', index, call.turns[index]!.text);
  return { outcome: 'clear' };
} };

export const rules: readonly Rule[] = [ruleR1, ruleR2, ruleR3, ruleR4, ruleR5, ruleR6, ruleR7, ruleR8];
