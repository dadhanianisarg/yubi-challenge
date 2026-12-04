import type { Call } from './schemas.js';

const digitWords: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunya: '0', ek: '1', do: '2', teen: '3', chaar: '4', paanch: '5', cheh: '6', saat: '7', aath: '8', nau: '9'
};

function redactSpokenDigits(text: string): string {
  const words = text.split(/(\s+)/);
  let run: number[] = [];
  const flush = (): void => {
    if (run.length >= 10) {
      for (const index of run) words[index] = '[REDACTED]';
    }
    run = [];
  };
  words.forEach((word, index) => {
    const digit = digitWords[word.toLocaleLowerCase('en').replace(/[^a-z]/g, '')];
    if (digit !== undefined) run.push(index);
    else if (!/^\s+$/.test(word)) flush();
  });
  flush();
  return words.join('');
}

export function redactText(text: string): string {
  let redacted = text
    .replace(/\b[A-Z]{5}[\s-]?\d[\s-]?\d[\s-]?\d[\s-]?\d[\s-]?[A-Z]\b/gi, '[REDACTED_PAN]')
    .replace(/(?:\d[\s-]?){10,19}/g, '[REDACTED_NUMBER]');
  redacted = redactSpokenDigits(redacted);
  return redacted;
}

export function redactCall(call: Call): Call {
  return { ...call, turns: call.turns.map((turn) => ({ ...turn, text: redactText(turn.text) })) };
}
