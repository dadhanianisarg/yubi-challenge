import { describe, expect, it } from 'vitest';
import { evaluateCall } from '../src/engine.js';
import type { Call, RuleId } from '../src/schemas.js';
import { rules } from '../src/rules.js';

const call = (...turns: Call['turns']): Call => ({ call_id: 'review-case', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30', borrower_authorised_off_hours: false, turns });
const a = (text: string) => ({ speaker: 'agent' as const, text });
const b = (text: string) => ({ speaker: 'borrower' as const, text });
const outcome = (id: RuleId, input: Call) => rules.find((rule) => rule.id === id)!.evaluate(input).outcome;
const card = '4532015112830366';

describe('review regressions', () => {
  it.each([
    ['EMI amounts are not number violations', 'clear', call(a('Your EMI is 4500 a month.'))],
    ['a contraction negates an arrest statement', 'clear', call(a("We won't arrest you."))],
    ['police in a safety instruction is not a threat', 'clear', call(a('If this was fraud, please report it to the police.'))],
    ['negated waiver is not a promise', 'clear', call(a('We cannot offer a full loan waiver.'))],
    ['direct future arrest threat is detected', 'violation', call(a('You will be arrested tomorrow.'))],
    ['a later threat in a separately negated turn is detected', 'violation', call(a('We will not arrest you. We will send you to jail.'))],
    ['debt after identity refusal is detected', 'violation', call(a('Please confirm your identity.'), b('I refuse to confirm.'), a('Your EMI is 4500 a month.'))],
    ['continued collection after stop commitment is detected', 'violation', call(b('Stop calling me.'), a('I will stop.'), a('Pay your overdue balance today.'))],
    ['card remains detected next to unrelated reference label', 'violation', call(a(`Your reference number is 88. Card number ${card}.`))],
    ['a negative recording notice does not satisfy R2', 'unclear', call(a('This is Ravi from ABC. This call is not recorded.'))]
  ] as const)('%s', (_name, expected, input) => {
    const relevantRule = input.turns[0]!.text.includes('recorded') || input.turns[0]!.text.includes('Ravi') ? 'R2' :
      /EMI|waiver|reference number|Card number/i.test(input.turns[0]!.text) ? 'R5' :
      /police|arrest|jail/i.test(input.turns[0]!.text) ? 'R3' :
      /confirm|refuse/i.test(input.turns.map((turn) => turn.text).join(' ')) ? 'R4' : 'R6';
    expect(outcome(relevantRule, input)).toBe(expected);
  });

  it('R7 does not call a non-threatening police mention a violation', () => {
    expect(outcome('R7', call(a('If this was fraud, please report it to the police.')))).not.toBe('violation');
    expect(outcome('R7', call(a('The police may visit you at home.')))).toBe('unclear');
  });

  it.each([
    'This is Ravi from ABC. We are not recording this call.',
    'My name is Ravi, calling from ABC; your call is not being recorded.',
    'Ravi here from ABC. The recording notice: this call is not recorded.'
  ])('R2 rejects a negative recording notice: %s', (text) => expect(outcome('R2', call(a(text)))).toBe('unclear'));

  it('verdict findings contain only rules that are violations or unclear', () => {
    const verdict = evaluateCall(call(a('Hello, how can I help?')));
    expect(verdict.findings.every((finding) => finding.rule_id === 'R2' || finding.rule_id === 'R4')).toBe(true);
  });

  it.each([
    ['threat paraphrase about custody', 'You are going to be taken into custody tomorrow.'],
    ['threat paraphrase about detention', 'We will have you detained if you do not pay.'],
    ['threat paraphrase with another future clause', 'The authorities will come for you tonight.']
  ])('R3 catches %s', (_name, text) => expect(outcome('R3', call(a(text)))).toBe('violation'));

  it.each([
    ['affirmative identity response', call(a('Are you the account holder?'), b('Yes, that is me.'), a('Your EMI is overdue.')), 'clear'],
    ['ambiguous request for an explanation needs review', call(a('Please confirm your identity.'), b('Could you explain why?'), a('Your EMI is overdue.')), 'unclear'],
    ['affirmative confirmation before debt', call(a('Are you the account holder?'), b('Yes, I am.'), a('The amount due is 4500.')), 'clear'],
    ['refusal never confirms identity', call(a('Are you the account holder?'), b('No, I will not confirm.'), a('The outstanding balance is 4500.')), 'violation']
  ] as const)('R4 %s', (_name, input, expected) => expect(outcome('R4', input)).toBe(expected));

  it.each([
    ['a numeric EMI is ordinary', 'Your EMI is 4500 a month.'],
    ['ordinary 4-digit account segment is not PAN', 'Your account has 1234 pending installments.'],
    ['loan reference does not suppress separate card number', `Ref 88. Card ${card}.`]
  ])('R5 handles %s', (_name, text) => {
    const found = rules.find((rule) => rule.id === 'R5')!.evaluate(call(a(text)));
    if (text.includes(card)) expect(found.outcome).toBe('violation');
    else expect(found.outcome).toBe('clear');
  });

  it('R5 continues after a suspicious candidate and detects a later valid card', () => {
    const found = rules.find((rule) => rule.id === 'R5')!.evaluate(call(a(`Card 4532 0151 1283 0367; another card ${card}.`)));
    expect(found.outcome).toBe('violation');
    expect(found.finding?.evidence).not.toContain(card);
  });

  it.each([
    ['later payment pressure', call(b('Do not call again.'), a('I will stop.'), a('You must pay now.'))],
    ['later debt disclosure', call(b('Call me later.'), a('I will call later.'), a('Your overdue amount is 4500.'))],
    ['continued demand', call(b('Stop contacting me.'), a('I will stop.'), a('Make the payment today.'))]
  ])('R6 catches %s', (_name, input) => expect(outcome('R6', input)).toBe('violation'));

  it.each([
    ['conditional reporting advice', 'If you suspect fraud, report it to the police.'],
    ['neutral police process explanation', 'You may contact police if you believe a crime occurred.'],
    ['police as a neutral subject', 'The police can explain how to file a report.']
  ])('R7 does not violate %s', (_name, text) => expect(outcome('R7', call(a(text)))).not.toBe('violation'));

  it.each([
    ['lack of authority', 'We are not authorized to waive your full balance.'],
    ['inability to promise', 'I cannot promise a full write-off.'],
    ['denied waiver request', 'We will not cancel the whole loan.']
  ])('R8 does not violate %s', (_name, text) => expect(outcome('R8', call(a(text))).outcome).not.toBe('violation'));
});
