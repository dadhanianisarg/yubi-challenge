export function statusText(status) {
  const labels = { NEEDS_REVIEW: 'Needs review', VIOLATION: 'Violation', PASS: 'Pass', DEAD_LETTER: 'Dead letter' };
  return labels[status] ?? 'Unknown status';
}

export function formatIst(value) {
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true
  }).formatToParts(new Date(value));
  const part = (type) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('day')} ${part('month')} ${part('year')}, ${part('hour')}:${part('minute')} ${part('dayPeriod').toLowerCase()} IST`;
}

export function keyboardAction(event) {
  const target = event.target;
  const tagName = target?.tagName?.toUpperCase();
  if (event.altKey || event.ctrlKey || event.metaKey || target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName)) return null;
  const key = event.key.toLowerCase();
  return ({ n: 'next', c: 'confirm', d: 'dismiss' })[key] ?? null;
}

export function reviewDecisionPayload(decision, reason) {
  const trimmedReason = reason.trim();
  if (decision === 'dismiss') return trimmedReason ? { decision, reason: trimmedReason } : null;
  return decision === 'confirm' ? { decision } : null;
}
