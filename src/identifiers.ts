export type IdentifierKind = 'pan' | 'aadhaar' | 'card' | 'phone' | 'suspicious-aadhaar' | 'suspicious-card';
export type IdentifierMatch = { kind: IdentifierKind; start: number; end: number; digits?: string; referenceLabelled?: boolean };

const digitWords: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  shunya: '0', ek: '1', do: '2', teen: '3', chaar: '4', paanch: '5', cheh: '6', saat: '7', aath: '8', nau: '9'
};
type Token = { value: string; start: number; end: number; separator: boolean };
const tokenize = (text: string): Token[] => [...text.matchAll(/[A-Za-z]+|\d+|[^A-Za-z\d]+/g)].map((match) => ({
  value: match[0], start: match.index!, end: match.index! + match[0].length, separator: /^[^A-Za-z\d]+$/.test(match[0])
}));
const luhnValid = (digits: string): boolean => [...digits].reverse().map(Number).reduce((sum, digit, index) => { const doubled = index % 2 === 1 ? digit * 2 : digit; return sum + (doubled > 9 ? doubled - 9 : doubled); }, 0) % 10 === 0;
const verhoeffD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const verhoeffP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
const verhoeffValid = (digits: string): boolean => [...digits].reverse().reduce((checksum, digit, index) => verhoeffD[checksum]![verhoeffP[index % 8]![Number(digit)]!]!, 0) === 0;
const isDigitToken = (token: Token): string | null => {
  if (/^\d+$/.test(token.value)) return token.value;
  return digitWords[token.value.toLocaleLowerCase('en')] ?? null;
};
const contextBefore = (text: string, index: number): string => text.slice(Math.max(0, index - 80), index).toLocaleLowerCase('en');
const labeledAsReference = (text: string, index: number): boolean => /(?:loan\s+)?reference(?:\s+number)?(?:\s+is|\s*[:#])?\s*$|account\s+reference(?:\s+is|\s*[:#])?\s*$|loan\s+id(?:\s+is|\s*[:#])?\s*$/.test(contextBefore(text, index));

function panMatches(tokens: Token[]): IdentifierMatch[] {
  const found: IdentifierMatch[] = [];
  const nextWord = (index: number): number => { let i = index; while (tokens[i]?.separator) i += 1; return i; };
  for (let start = 0; start < tokens.length; start += 1) {
    if (tokens[start]!.separator) continue;
    let i = start; let letters = '';
    if (/^[a-z]{5}$/i.test(tokens[i]!.value)) { letters = tokens[i]!.value; i += 1; }
    else {
      while (letters.length < 5) {
        i = nextWord(i);
        const token = tokens[i];
        if (!token || !/^[a-z]$/i.test(token.value)) break;
        letters += token.value; i += 1;
      }
      if (letters.length !== 5) continue;
    }
    i = nextWord(i); let digits = '';
    while (digits.length < 4) {
      i = nextWord(i);
      const token = tokens[i];
      if (!token) break;
      const value = isDigitToken(token);
      if (!value || !/^\d+$/.test(value)) break;
      const remaining = 4 - digits.length;
      if (value.length > remaining) { digits += value.slice(0, remaining); break; }
      digits += value; i += 1;
    }
    if (digits.length !== 4) continue;
    i = nextWord(i);
    const last = tokens[i];
    if (last && /^[a-z]$/i.test(last.value)) found.push({ kind: 'pan', start: tokens[start]!.start, end: last.end });
  }
  return found;
}

export function detectIdentifiers(text: string): IdentifierMatch[] {
  const tokens = tokenize(text);
  const found = panMatches(tokens);
  let digits = '';
  let start = -1;
  let end = -1;
  const flush = (): void => {
    if (digits.length >= 10 && digits.length <= 19) {
      const local = contextBefore(text, start);
      const aadhaarContext = /\b(aadhaar|aadhar)\b/.test(local);
      const cardContext = /\b(card|credit|debit)\b/.test(local);
      const referenceLabelled = labeledAsReference(text, start);
      if (digits.length === 12 && (verhoeffValid(digits) || aadhaarContext)) {
        found.push({ kind: verhoeffValid(digits) ? 'aadhaar' : 'suspicious-aadhaar', start, end, digits, referenceLabelled });
      } else if (digits.length >= 13 && (luhnValid(digits) || cardContext)) {
        found.push({ kind: luhnValid(digits) ? 'card' : 'suspicious-card', start, end, digits, referenceLabelled });
      } else found.push({ kind: 'phone', start, end, digits, referenceLabelled });
    }
    digits = ''; start = -1; end = -1;
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const value = isDigitToken(token);
    if (value !== null) {
      if (start < 0) start = token.start;
      digits += value; end = token.end;
      continue;
    }
    if (token.separator) {
      let next = i + 1;
      while (tokens[next]?.separator) next += 1;
      if (digits && next < tokens.length && isDigitToken(tokens[next]!) !== null && /^[\s.,-]+$/.test(token.value)) continue;
    }
    flush();
  }
  flush();
  return found.sort((a, b) => a.start - b.start);
}

export function redactIdentifiers(text: string): string {
  const matches = detectIdentifiers(text);
  let output = text;
  for (const match of matches.sort((a, b) => b.start - a.start)) output = `${output.slice(0, match.start)}[REDACTED_${match.kind.toUpperCase()}]${output.slice(match.end)}`;
  return output.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]');
}
