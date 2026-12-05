# Problem 4: AI Voice Agent Safety & Invariant Verification

Candidate Name: Nisarg Malaykumar Dadhania
Institution & Roll Identifier: VIT Vellore | 23BCE2364
GitHub Repository Link: https://github.com/dadhanianisarg/yubi-challenge
Target Commit Hash: f6e3247

## 1. Problem Definition
Audit 100,000 daily voice-agent calls for safety breaches with evidence, without leaking personal data or failing open. Assumed use case: loan collection. Input is transcripts; speech-to-text is out of scope.

## 2. Solution Approach with Use Case
1. A call is submitted to the API and validated.
2. Identifiers are checked and redacted before storage.
3. A worker applies eight rules (listed in the README).
4. Unclear calls and a 2% sample of passes go to a judge.
5. A compliance officer confirms or dismisses flagged calls.

Trade-off: rules are fast and explainable but miss new wording. The default offline judge sends unclear calls to review; optional Gemini was tested only with a fake transport.

## 3. User Interface Design
The review desk has a severity-ordered queue, highlighted evidence, plain-English findings and keyboard shortcuts. Dismissal needs a reason; reviews never overwrite machine verdicts. There is no authentication.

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

Claims use expiring tokens, results commit atomically, stale workers are rejected and repeated failures dead-lettered. No transaction spans judging.

Tests cover rollback, lease expiry, multiple processes, tampering, spoken digits, negation, Hinglish, prompt/script injection and oversized requests.

Limits: names and addresses stay unredacted. Rewriting database and checkpoint evades tamper detection.

## 6. Empirical Benchmarks & Performance Metrics
Environment: Docker, Node 26.14.0, Intel i5-12450H (12 logical cores), file database, one worker, offline judge, 10,000 synthetic calls.

|Metric|Result|
|---|---|
|Throughput|263 calls/s (10.5× my 25/s target)|
|Ingest p50/p95/p99|0.76/1.87/3.66 ms|
|Processing p50/p95/p99|2.34/4.75/7.75 ms|
|Database, memory (RSS)|17.7 MB, 198 MB|

No LLM or network time. Above, each call is processed immediately after ingest.

Backlog test (5,000 queued calls, same machine):

|Workers|Calls/s|p99 ms|
|---|---|---|
|1|325|5|
|2|348|57|
|4|339|181|
|4, one killed|337|131|

All runs completed each job once, with verified audits and matching verdicts. Extra workers raised tail latency, likely from SQLite's single writer. p99 excludes claiming. In the kill test, a worker died holding a job; three others then recovered it.

| Set (violating calls) | VIOLATION | Review | Passed |
|---|---|---|---|
| Development (64) | 53 | 9 | 2 |
| Held-out (64) | 42 | 11 | 11 |
| Claude-written (14) | 6 | 1 | 7 |

Held-out, counting review as flagged: precision 100% for all rules; recall R1/R2/R5 100%, R3 50%, R4 81.8%, R6 37.5%, R7 25%, R8 87.5%. No clean synthetic call was marked VIOLATION. The held-out set is synthetic and inspected, so not independent. Claude wrote the extra calls after seeing the rules; after an R4 change, clean calls marked VIOLATION fell from 2/6 to 0, but 3/6 went to review.

## 7. Trade-Off Analysis & Scalability Limits
- 100,000 calls/day averages 1.16/s, so rules have headroom.
- About 14% of synthetic calls reached the judge, which would mean about 14,000 LLM calls a day. Quota, cost and latency become the first limit.
- SQLite allows one writer, and database calls block Node's event loop.
- Dashboard listing filters at most 1,000 records in memory.

At 10× scale: PostgreSQL with row-locking claims, separate API and worker processes, a message queue, indexed pagination, batched judge calls, and authentication. For quality: human-labelled data and an evaluated model on passed calls.

## 8. AI Assistance Audit Log
Tools: Claude (problem selection, plan, prompts, review, test probes, extra calls, drafting this document) and Codex with GPT-6 Luna (implementation). See `AI_LOG.md`.

Flaw: a new worker re-ran R5 on redacted text, so exposed card numbers and PANs passed despite 116 passing tests. A Claude end-to-end probe found it: redaction had removed the evidence. Fix: both processing paths now use the stored pre-redaction R5 result, with end-to-end tests for all rules.
