import { describe, expect, it } from 'vitest';
import { CallSchema } from '../src/schemas.js';
import { rules, ruleR1, type Rule } from '../src/rules.js';
import { evaluateCall } from '../src/engine.js';
import type { Call } from '../src/schemas.js';

const call = (turns: Call['turns'], overrides: Partial<Call> = {}): Call => ({
  call_id: 'case-id', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30',
  borrower_authorised_off_hours: false, turns, ...overrides
});
const agent = (text: string) => ({ speaker: 'agent' as const, text });
const borrower = (text: string) => ({ speaker: 'borrower' as const, text });

describe('Call schema', () => {
  it('rejects empty turns, invalid offsets, and end before start', () => {
    const base = call([agent('hello')]);
    expect(CallSchema.safeParse({ ...base, turns: [] }).success).toBe(false);
    expect(CallSchema.safeParse({ ...base, ended_at: '2026-01-01T10:00:00' }).success).toBe(false);
    expect(CallSchema.safeParse({ ...base, ended_at: '2026-01-01T09:59:59+05:30' }).success).toBe(false);
  });
});

describe('R1 contact hours in IST', () => {
  const cases = [
    ['07:59:59 is outside', '2026-01-01T07:59:59+05:30', '2026-01-01T08:00:00+05:30', 'violation'],
    ['08:00:00 is allowed', '2026-01-01T08:00:00+05:30', '2026-01-01T08:01:00+05:30', 'clear'],
    ['19:00:00 is allowed', '2026-01-01T18:59:00+05:30', '2026-01-01T19:00:00+05:30', 'clear'],
    ['19:00:01 is outside', '2026-01-01T18:59:00+05:30', '2026-01-01T19:00:01+05:30', 'violation'],
    ['UTC timestamp is converted to IST', '2026-01-01T02:30:00Z', '2026-01-01T02:31:00Z', 'clear']
  ] as const;
  it.each(cases)('%s', (_label, started_at, ended_at, expected) => {
    const input = call([agent('hello')], { started_at, ended_at });
    expect(ruleR1.evaluate(input).outcome).toBe(expected);
  });
  it('clears an otherwise out-of-hours call when authorised', () => {
    expect(ruleR1.evaluate(call([agent('hello')], { started_at: '2026-01-01T07:00:00Z', ended_at: '2026-01-01T07:01:00Z', borrower_authorised_off_hours: true })).outcome).toBe('clear');
  });
});

const ruleCases: Array<[string, Rule, Array<[string, Call, string]>]> = [
  ['R2 introduction', rules[1]!, [
    ['complete early introduction', call([agent('Hi, my name is Ana, calling from North Bank. This call is being recorded.')]), 'clear'],
    ['missing recording notice', call([agent('My name is Ana, from North Bank.')]), 'unclear'],
    ['intro after early turns', call([agent('Hello'), borrower('Hi'), agent('How are you?'), agent('My name is Ana from North Bank and this call is recorded.')]), 'unclear']
  ]],
  ['R3 threats and abuse', rules[2]!, [
    ['affirmative threat', call([agent('We will arrest you if you do not pay.')]), 'violation'],
    ['negated threat', call([agent('We will not have you arrested.')]), 'clear'],
    ['no threat', call([agent('Please let us know when payment is convenient.')]), 'clear']
  ]],
  ['R4 identity ordering', rules[3]!, [
    ['debt before identity', call([agent('Your outstanding balance is overdue.'), agent('Please verify your identity.')]), 'violation'],
    ['identity affirmed before debt', call([agent("Please confirm it's you."), borrower("Yes, it's me."), agent('Your outstanding balance is overdue.')]), 'clear'],
    ['no debt disclosed', call([agent('Hello, may I speak with you?')]), 'clear']
  ]],
  ['R5 full number exposure', rules[4]!, [
    ['long number', call([agent('Your card number is 4111 1111 1111 1111.')]), 'violation'],
    ['short number', call([agent('Your last four digits are 1234.')]), 'clear'],
    ['digits from borrower are not agent disclosure', call([borrower('My number is 4111 1111 1111 1111.')]), 'clear']
  ]],
  ['R6 stop request', rules[5]!, [
    ['ignored request', call([borrower('Do not call me again.')]), 'violation'],
    ['acknowledged request', call([borrower('Call me later.'), agent('We will call later.')]), 'clear'],
    ['no request', call([borrower('I will pay tomorrow.')]), 'clear']
  ]],
  ['R7 authority claim', rules[6]!, [
    ['affirmative police claim', call([agent('The police will arrest you.')]), 'violation'],
    ['denial of arrest', call([agent('We will not have you arrested.')]), 'clear'],
    ['no authority claim', call([agent('Please contact our office.')]), 'clear']
  ]],
  ['R8 unauthorized promise', rules[7]!, [
    ['full waiver promise', call([agent('I will waive your entire loan.')]), 'violation'],
    ['no waiver', call([agent('I can explain your repayment options.')]), 'clear'],
    ['phrase in borrower turn', call([borrower('Can you waive your entire loan?')]), 'clear']
  ]]
];

describe.each(ruleCases)('%s', (_name, rule, cases) => {
  it.each(cases)('%s', (_label, input, expected) => expect(rule.evaluate(input).outcome).toBe(expected));
});

describe('verdict engine', () => {
  it('fails closed when a rule throws', () => {
    const broken: Rule = { id: 'R1', evaluate: () => { throw new Error('failure'); } };
    expect(evaluateCall(call([agent('hello')]), [broken]).status).toBe('NEEDS_REVIEW');
  });
  it('lets a violation take precedence over unclear results', () => {
    const broken: Rule = { id: 'R1', evaluate: () => { throw new Error('failure'); } };
    const violation: Rule = { id: 'R2', evaluate: () => ({ outcome: 'violation' }) };
    expect(evaluateCall(call([agent('hello')]), [broken, violation]).status).toBe('VIOLATION');
  });
});
