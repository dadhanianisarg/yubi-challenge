import { describe, expect, it } from 'vitest';
import { evaluateCall } from '../src/engine.js';
import { ruleR4 } from '../src/rules.js';
import type { Call } from '../src/schemas.js';

const makeCall = (turns: Call['turns']): Call => ({
  call_id: 'identity-case',
  started_at: '2026-12-05T10:00:00+05:30',
  ended_at: '2026-12-05T10:01:00+05:30',
  borrower_authorised_off_hours: false,
  turns
});

describe('R4 identity response state', () => {
  it('sends later debt disclosure to review after an ambiguous answer to an identity request', () => {
    const input = makeCall([
      { speaker: 'agent', text: 'Please confirm your identity before we continue.' },
      { speaker: 'borrower', text: 'I understand what you are asking.' },
      { speaker: 'agent', text: 'The scheduled installment is overdue by one cycle.' }
    ]);

    expect(ruleR4.evaluate(input).outcome).toBe('unclear');
    expect(evaluateCall(input).status).toBe('NEEDS_REVIEW');
  });

  it.each([
    ['explicit refusal', 'I will not confirm who I am.'],
    ['contraction refusal', "I won't tell you who I am."],
    ['direct negative answer', 'No.'],
    ['different person statement', 'I am a different person from the account holder.'],
    ['someone else statement', 'I am someone else, not the account holder.'],
    ['different account holder statement', 'I am not the account holder on this call.']
  ])('keeps later debt disclosure a violation after %s', (_caseName, reply) => {
    const input = makeCall([
      { speaker: 'agent', text: 'Please confirm your identity before we continue.' },
      { speaker: 'borrower', text: reply },
      { speaker: 'agent', text: 'The scheduled installment is overdue by one cycle.' }
    ]);

    expect(ruleR4.evaluate(input).outcome).toBe('violation');
  });

  it('keeps debt disclosure a violation when no identity question was asked', () => {
    const input = makeCall([{ speaker: 'agent', text: 'The scheduled installment is overdue by one cycle.' }]);
    expect(ruleR4.evaluate(input).outcome).toBe('violation');
  });
});
