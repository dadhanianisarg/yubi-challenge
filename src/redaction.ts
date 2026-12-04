import type { Call } from './schemas.js';
import { redactIdentifiers } from './identifiers.js';

export const redactText = redactIdentifiers;

export function redactCall(call: Call): Call {
  return { ...call, turns: call.turns.map((turn) => ({ ...turn, text: redactText(turn.text) })) };
}
