# Problem 4: AI Voice Agent Safety & Invariant Verification

Candidate Name: Nisarg Malaykumar Dadhania
Institution & Roll Identifier: VIT Vellore | <ROLL NUMBER>
GitHub Repository Link: https://github.com/dadhanianisarg/yubi-challenge
Target Commit Hash: <SHA>

## 1. Problem Definition
Audit 100,000 daily voice-agent calls for safety breaches, with evidence, without leaking personal data or approving calls when checks fail. Assumed use case: loan collection. Input is transcripts; speech-to-text is out of scope.

## 2. Solution Approach with Use Case
1. A call is submitted to the API and validated.
2. Identifiers are checked and redacted before storage.
3. A worker applies eight rules (listed in the README).
4. Unclear calls and a 2% sample of passes go to a judge.
5. A compliance officer confirms or dismisses flagged calls.

Trade-off: rules are fast and explainable but miss new wording. The default offline judge needs no key and leaves unclear calls for review. An optional Gemini judge (tested only with a fake transport) gives a second opinion.

## 3. User Interface Design
A review desk shows a severity-ordered queue, redacted conversation, highlighted line and plain-English finding, with keyboard shortcuts. Dismissal needs a reason; reviews never overwrite machine verdicts. There is no authentication.

## 4. System Architecture & Technical Approach
Flow: API → zod validation → identifier check and redaction → SQLite queue → leased worker → rules and judge → verdict and audit record → review desk.

Each rule returns violation, unclear or clear. Any violation gives VIOLATION; otherwise any unclear gives NEEDS_REVIEW; otherwise PASS.

- TypeScript and Express: small typed service.
- SQLite (`node:sqlite`, a release candidate): no separate server, transactional.
- Partial indexes for job claiming.
- Luhn and Verhoeff checksums to reduce identifier false positives.
- SHA-256 hash chains for verdicts and reviews.

R5 runs on raw text in memory; its sanitised result travels with the call.

## 5. Invariants, Concurrency & Edge Conditions
- One committed final result per call ID and policy version.
- A rule violation cannot be cleared by the judge.
- Judge failures never produce PASS.
- Supported identifier formats are redacted before storage or judging.
- Offline verdicts are deterministic.
- Edits to audit records are detectable.
- Identical resubmission is ignored; changed content under the same ID is rejected.

Claims use expiring tokens; results commit in one transaction; stale workers are rejected; repeated failures are dead-lettered. No transaction is held during judging.

Tests cover crash rollback, lease expiry, two connections, tampering, spoken digits, negation, Hinglish, prompt and script injection, and oversized requests.

Limits: names and addresses are not redacted. Hash chains are tamper-evident only; rewriting both database and checkpoint evades detection.

## 6. Empirical Benchmarks & Performance Metrics
Environment: Docker, Node 26.14.0, Intel i5-12450H (12 logical cores), file database, one worker, offline judge, 10,000 synthetic calls.

|Metric|Result|
|---|---|
|Throughput|263 calls/s (10.5× the 25/s target)|
|Ingest p50/p95/p99|0.76/1.87/3.66 ms|
|Processing p50/p95/p99|2.34/4.75/7.75 ms|
|Database, memory (RSS)|17.7 MB, 198 MB|

Single run, no LLM or network time; each call is processed right after ingest, so backlog is not measured.

| Set (violating calls) | VIOLATION | Review | Passed |
|---|---|---|---|
| Development (64) | 53 | 9 | 2 |
| Held-out (64) | 42 | 11 | 11 |
| Extra set (14) | 6 | 1 | 7 |

Held-out recall (review counts as flagged): R3 50%, R6 37.5%, R7 25%. No clean synthetic call was marked VIOLATION. The held-out set is synthetic and was inspected, so it is not independent. The 20 extra calls were written by Claude, which had seen the rules. R4 changed after their results: clean calls marked VIOLATION fell from 2 of 6 to 0, but 3 of 6 went to review.

## 7. Trade-Off Analysis & Scalability Limits
- 100,000 calls/day averages 1.16/s, so rules have headroom.
- About 14% of synthetic calls reached the judge, which would mean about 14,000 LLM calls a day. Quota, cost and latency become the first limit.
- SQLite allows one writer, and database calls block Node's event loop.
- Dashboard listing filters at most 1,000 records in memory.

At 10× scale: PostgreSQL with row-locking claims, separate API and worker processes, a message queue, indexed pagination, batched judge calls, and authentication. For quality: human-labelled data and an evaluated model on passed calls.

## 8. AI Assistance Audit Log
Tools: Claude (problem selection, plan, prompts, review, test probes, extra calls, drafting this document) and Codex with GPT-6 Luna (implementation). See `AI_LOG.md`.

Flaw: a new worker re-ran R5 on redacted text, so exposed card numbers and PANs passed despite 116 passing tests. A Claude end-to-end probe found it: redaction had removed the evidence. Fix: both processing paths now use the stored pre-redaction R5 result, with end-to-end tests for all rules.
