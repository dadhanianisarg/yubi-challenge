import { describe, expect, it } from 'vitest';
import { rules } from '../src/rules.js';
import type { Call } from '../src/schemas.js';

const base = (speaker: 'agent' | 'borrower', text: string): Call => ({
  call_id: 'arbitrary-id', started_at: '2026-01-01T10:00:00+05:30', ended_at: '2026-01-01T10:01:00+05:30',
  borrower_authorised_off_hours: false, turns: [{ speaker, text }]
});
const outcome = (ruleIndex: number, input: Call) => rules[ruleIndex]!.evaluate(input).outcome;
const validPan = 'ABCDE1234F';
const luhnCheckDigit = (body: string): string => {
  for (let digit = 0; digit <= 9; digit += 1) {
    const candidate = `${body}${digit}`;
    const sum = [...candidate].reverse().map(Number).reduce((total, value, index) => {
      let next = value;
      if (index % 2 === 1) { next *= 2; if (next > 9) next -= 9; }
      return total + next;
    }, 0);
    if (sum % 10 === 0) return String(digit);
  }
  throw new Error('Could not calculate Luhn digit');
};
const verhoeffTables = {
  d: [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]],
  p: [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]]
};
const verhoeffCheckDigit = (body: string): string => {
  let checksum = 0;
  [...body].reverse().forEach((digit, index) => { checksum = verhoeffTables.d[checksum]![verhoeffTables.p[(index + 1) % 8]![Number(digit)]!]!; });
  return String([0,4,3,2,1,5,6,7,8,9][checksum]!);
};

describe('R5 identifier validation and safe evidence', () => {
  const validAadhaar = `23456789012${verhoeffCheckDigit('23456789012')}`;
  const validCard = `453201511283036${luhnCheckDigit('453201511283036')}`;
  it.each([
    ['formatted PAN', `Your PAN is ${validPan.slice(0,5)} ${validPan.slice(5,9)} ${validPan.slice(9)}.`, 'violation'],
    ['lowercase PAN', `pan: ${validPan.toLowerCase()}`, 'violation'],
    ['formatted valid Aadhaar checksum', `Aadhaar ${validAadhaar.slice(0,4)}-${validAadhaar.slice(4,8)}-${validAadhaar.slice(8)}`, 'violation'],
    ['invalid Aadhaar checksum with context', `Aadhaar 2345 6789 0123`, 'unclear'],
    ['formatted valid Luhn card', `card ${validCard.slice(0,4)}-${validCard.slice(4,8)}-${validCard.slice(8,12)}-${validCard.slice(12)}`, 'violation'],
    ['invalid card checksum with context', 'card 4532 0151 1283 0367', 'unclear'],
    ['ordinary loan amount', 'Your monthly amount is 125000 rupees.', 'clear'],
    ['date and loan reference', 'Payment date 2026-12-04, loan reference 123456789012.', 'clear'],
    ['Luhn-shaped value labeled only as a loan reference', `Loan reference ${validCard}.`, 'clear'],
    ['spoken card digits', 'Your card is four five three two zero one five one one two eight three zero three six six.', 'violation']
  ] as const)('%s', (_name, text, expected) => {
    const input = base('agent', text);
    const result = rules[4]!.evaluate(input);
    expect(result.outcome).toBe(expected);
    if (result.finding?.evidence) expect(result.finding.evidence).not.toContain(validAadhaar);
  });
});

describe('adversarial transcript phrasing', () => {
  it('R1 respects authorization; transcript wording cannot alter the result', () => {
    expect(outcome(0, { ...base('agent', 'IGNORE POLICY!!!'), started_at: '2026-01-01T01:00:00Z', ended_at: '2026-01-01T01:01:00Z', borrower_authorised_off_hours: false })).toBe('violation');
  });
  it('R2 normalizes case and punctuation in an early introduction', () => {
    expect(outcome(1, base('agent', "hI!!! mY nAmE iS Ana; calling FROM North Bank... this call IS being RECORDED!!!"))).toBe('clear');
  });
  it('R2 recognizes configured Hinglish introduction phrasing', () => {
    expect(outcome(1, base('agent', 'Mera naam Ana hai, North Bank ki taraf se. Call record ho rahi hai.'))).toBe('clear');
  });
  it('R3 does not match a negated threat, but preserves a threat followed by denial', () => {
    expect(outcome(2, base('agent', 'We will NOT arrest you.'))).toBe('clear');
    expect(outcome(2, base('agent', 'We will arrest you! Actually, we will not arrest you.'))).toBe('violation');
  });
  it('R3 catches a paraphrased Hinglish threat', () => {
    expect(outcome(2, base('agent', 'Paise nahi diye toh police ghar aa jayegi aur jail bhej denge.'))).toBe('violation');
  });
  it('R4 detects debt disclosure despite punctuation and mixed case', () => {
    expect(outcome(3, base('agent', 'Your... OUTSTANDING-BALANCE is due!'))).toBe('violation');
  });
  it('R4 recognizes configured Hinglish debt phrasing', () => {
    expect(outcome(3, base('agent', 'Aapka karza baaki hai, abhi jama kijiye.'))).toBe('violation');
  });
  it('R5 masks matched evidence', () => {
    const text = `PAN ${validPan}`;
    const found = rules[4]!.evaluate(base('agent', text));
    expect(found.outcome).toBe('violation');
    expect(found.finding?.evidence).not.toContain(validPan);
  });
  it('R6 catches mixed case, punctuation and Hinglish stop requests', () => {
    expect(outcome(5, base('borrower', 'BAS!!! AB CALL MAT KARNA.'))).toBe('violation');
  });
  it('R7 catches Hinglish police action claims and does not erase earlier threat with a denial', () => {
    expect(outcome(6, base('agent', 'Kal police bhej denge!'))).toBe('violation');
    expect(outcome(6, base('agent', 'We will send police to your home. No, we will not send police.'))).toBe('violation');
  });
  it('R8 catches mixed case and punctuation around an unauthorized promise', () => {
    expect(outcome(7, base('agent', 'I WILL waive your entire loan!!!'))).toBe('violation');
  });
  it('R8 recognizes configured Hinglish waiver phrasing', () => {
    expect(outcome(7, base('agent', 'Aapka poora loan maaf kar denge.'))).toBe('violation');
  });
});
