const byId = (id) => document.getElementById(id);
const queueList = byId('queue-list');
const queueState = byId('queue-state');
const queueError = byId('queue-error');
const detailLoading = byId('detail-loading');
const detailError = byId('detail-error');
const detailRoot = byId('call-detail');
const findingsRoot = byId('findings');
const conversationRoot = byId('conversation');
const decisionFeedback = byId('decision-feedback');
let queue = [];
let selectedCallId = null;
let selectedRecord = null;
let busy = false;

const severityRank = { critical: 0, high: 1, medium: 2, low: 3 };
const nextStepFor = (status) => status === 'NEEDS_REVIEW'
  ? 'Next: check the source recording or escalate the unclear finding for a second review.'
  : 'Next: confirm the policy breach or dismiss it with a reason.';

async function requestJson(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
  let body = {};
  try { body = await response.json(); } catch { /* The response may not contain JSON. */ }
  if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : 'The request could not be completed.');
  return body;
}

function setServiceState(online) {
  byId('service-state').className = `state-dot ${online ? 'online' : 'offline'}`;
  byId('service-label').textContent = online ? 'Service available' : 'Service unavailable';
}

async function checkHealth() {
  try { await requestJson('/health'); setServiceState(true); }
  catch { setServiceState(false); }
}

function primarySeverity(record) {
  return record.verdict.findings.map((finding) => finding.severity).sort((a, b) => (severityRank[a] ?? 9) - (severityRank[b] ?? 9))[0] ?? 'low';
}

function renderQueue() {
  queueList.replaceChildren();
  queue.forEach((record, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'queue-item';
    button.setAttribute('aria-current', String(record.call_id === selectedCallId));
    button.addEventListener('click', () => selectCall(record.call_id, index));

    const top = document.createElement('span');
    top.className = 'queue-item-top';
    const id = document.createElement('span');
    id.className = 'queue-id';
    id.textContent = record.call_id;
    const severity = document.createElement('span');
    const severityValue = primarySeverity(record);
    severity.className = `severity ${severityValue}`;
    severity.textContent = severityValue;
    top.append(id, severity);

    const sub = document.createElement('span');
    sub.className = 'queue-sub';
    sub.textContent = `${record.status.replaceAll('_', ' ')} · ${record.verdict.findings.map((finding) => finding.rule_id).join(', ') || 'No findings'}`;
    button.append(top, sub);
    item.append(button);
    queueList.append(item);
  });
  if (queue.length) queueState.hidden = true;
  else {
    queueState.hidden = false;
    queueState.textContent = 'No calls match these filters.';
  }
}

async function loadQueue() {
  queueError.hidden = true;
  queueState.hidden = false;
  queueState.textContent = 'Loading calls…';
  try {
    const params = new URLSearchParams();
    const status = byId('status-filter').value;
    const severity = byId('severity-filter').value;
    params.set('status', status || 'VIOLATION,NEEDS_REVIEW');
    if (severity) params.set('severity', severity);
    params.set('limit', '200');
    const data = await requestJson(`/api/calls?${params.toString()}`);
    queue = data.items;
    renderQueue();
    if (selectedCallId && queue.some((record) => record.call_id === selectedCallId)) {
      const index = queue.findIndex((record) => record.call_id === selectedCallId);
      await selectCall(selectedCallId, index);
    } else if (queue.length) await selectCall(queue[0].call_id, 0);
    else {
      selectedCallId = null;
      selectedRecord = null;
      detailRoot.hidden = true;
      detailLoading.hidden = false;
      detailLoading.textContent = 'Choose different filters or wait for calls to be processed.';
    }
  } catch (error) {
    queue = [];
    queueList.replaceChildren();
    queueState.hidden = true;
    queueError.hidden = false;
    queueError.textContent = error.message || 'Calls could not be loaded.';
  }
}

function createFindingCard(finding, status) {
  const card = document.createElement('article');
  card.className = `finding ${finding.severity}`;
  const title = document.createElement('div');
  title.className = 'finding-title';
  const badge = document.createElement('span');
  badge.className = `severity ${finding.severity}`;
  badge.textContent = finding.severity;
  const rule = document.createElement('span');
  rule.textContent = `${finding.rule_id} · ${status.replaceAll('_', ' ')}`;
  title.append(badge, rule);
  const message = document.createElement('p');
  message.textContent = finding.message;
  const next = document.createElement('p');
  next.className = 'next-step';
  next.textContent = nextStepFor(status);
  card.append(title, message);
  if (finding.evidence) {
    const evidence = document.createElement('p');
    evidence.className = 'next-step';
    evidence.textContent = `Evidence: ${finding.evidence}`;
    card.append(evidence);
  }
  card.append(next);
  return card;
}

function appendHighlightedText(target, text, evidence) {
  if (!evidence) { target.textContent = text; return; }
  const index = text.toLocaleLowerCase().indexOf(evidence.toLocaleLowerCase());
  if (index < 0) {
    const mark = document.createElement('mark');
    mark.className = 'flagged-text';
    mark.textContent = text;
    target.append(mark);
    return;
  }
  target.append(document.createTextNode(text.slice(0, index)));
  const mark = document.createElement('mark');
  mark.className = 'flagged-text';
  mark.textContent = text.slice(index, index + evidence.length);
  target.append(mark, document.createTextNode(text.slice(index + evidence.length)));
}

function renderDetail(record) {
  selectedRecord = record;
  detailError.hidden = true;
  detailLoading.hidden = true;
  detailRoot.hidden = false;
  byId('call-id').textContent = record.call_id;
  byId('machine-status').textContent = record.verdict.status.replaceAll('_', ' ');
  byId('machine-status').className = `status-label ${record.verdict.status}`;
  byId('call-time').textContent = new Date(record.call.started_at).toLocaleString();
  byId('review-state').textContent = record.review
    ? `Latest officer decision: ${record.review.decision}${record.review.reason ? ` · ${record.review.reason}` : ''}`
    : 'No officer decision recorded';
  byId('next-step').textContent = nextStepFor(record.verdict.status);
  findingsRoot.replaceChildren();
  conversationRoot.replaceChildren();
  const findingsByTurn = new Map();
  for (const finding of record.verdict.findings) {
    findingsRoot.append(createFindingCard(finding, record.verdict.status));
    if (finding.turn_index !== null) {
      const existing = findingsByTurn.get(finding.turn_index) ?? [];
      existing.push(finding);
      findingsByTurn.set(finding.turn_index, existing);
    }
  }
  record.call.turns.forEach((turn, index) => {
    const row = document.createElement('article');
    const related = findingsByTurn.get(index) ?? [];
    row.className = related.length ? 'turn flagged' : 'turn';
    const speaker = document.createElement('span');
    speaker.className = 'speaker';
    speaker.textContent = turn.speaker;
    const text = document.createElement('p');
    text.className = 'turn-text';
    appendHighlightedText(text, turn.text, related[0]?.evidence ?? '');
    row.append(speaker, text);
    const note = document.createElement('aside');
    note.className = 'inline-note';
    note.textContent = related.map((finding) => finding.message).join(' ');
    if (related.length) row.append(note);
    else row.append(document.createElement('span'));
    conversationRoot.append(row);
  });
  if (!record.verdict.findings.length) {
    const note = document.createElement('p');
    note.className = 'state-message';
    note.textContent = 'No findings were recorded for this call.';
    findingsRoot.append(note);
  }
  const reviewable = ['VIOLATION', 'NEEDS_REVIEW'].includes(record.verdict.status);
  byId('confirm-button').disabled = !reviewable || busy;
  byId('dismiss-button').disabled = !reviewable || busy;
  decisionFeedback.textContent = '';
  renderQueue();
}

async function selectCall(callId, index) {
  selectedCallId = callId;
  renderQueue();
  detailRoot.hidden = true;
  detailError.hidden = true;
  detailLoading.hidden = false;
  detailLoading.textContent = 'Loading call details…';
  try {
    const record = await requestJson(`/api/calls/${encodeURIComponent(callId)}`);
    renderDetail(record);
    if (Number.isInteger(index) && index >= 0) queueIndex = index;
  } catch (error) {
    detailLoading.hidden = true;
    detailError.hidden = false;
    detailError.textContent = error.message || 'Call details could not be loaded.';
  }
}

let queueIndex = 0;
async function recordDecision(decision) {
  if (!selectedRecord || busy) return;
  const reason = byId('dismiss-reason').value.trim();
  if (decision === 'dismiss' && !reason) {
    decisionFeedback.textContent = 'Enter a reason before dismissing this finding.';
    byId('dismiss-reason').focus();
    return;
  }
  busy = true;
  byId('confirm-button').disabled = true;
  byId('dismiss-button').disabled = true;
  decisionFeedback.textContent = 'Saving review decision…';
  try {
    const result = await requestJson(`/api/calls/${encodeURIComponent(selectedRecord.call_id)}/review`, {
      method: 'POST', body: JSON.stringify(decision === 'dismiss' ? { decision, reason } : { decision })
    });
    selectedRecord.review = result.review;
    selectedRecord.verdict = result.verdict;
    byId('review-state').textContent = `Latest officer decision: ${result.review.decision}${result.review.reason ? ` · ${result.review.reason}` : ''}`;
    decisionFeedback.textContent = `Decision recorded. Machine verdict remains ${result.verdict.status.replaceAll('_', ' ')}.`;
    byId('dismiss-reason').value = '';
  } catch (error) {
    decisionFeedback.textContent = error.message || 'The decision could not be saved.';
  } finally {
    busy = false;
    const reviewable = ['VIOLATION', 'NEEDS_REVIEW'].includes(selectedRecord.verdict.status);
    byId('confirm-button').disabled = !reviewable;
    byId('dismiss-button').disabled = !reviewable;
  }
}

byId('refresh-button').addEventListener('click', () => { void loadQueue(); void checkHealth(); });
byId('status-filter').addEventListener('change', () => { selectedCallId = null; void loadQueue(); });
byId('severity-filter').addEventListener('change', () => { selectedCallId = null; void loadQueue(); });
byId('confirm-button').addEventListener('click', () => void recordDecision('confirm'));
byId('dismiss-button').addEventListener('click', () => void recordDecision('dismiss'));
document.addEventListener('keydown', (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return;
  if (event.key.toLowerCase() === 'n') {
    if (queue.length) {
      queueIndex = (queue.findIndex((record) => record.call_id === selectedCallId) + 1) % queue.length;
      void selectCall(queue[queueIndex].call_id, queueIndex);
    }
  } else if (event.key.toLowerCase() === 'c') void recordDecision('confirm');
  else if (event.key.toLowerCase() === 'd') void recordDecision('dismiss');
});

void checkHealth();
void loadQueue();
