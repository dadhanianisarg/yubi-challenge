# VoiceGuard: Yubi Problem 4 Build Plan

Deadline (confirm the date): Sunday 6 December 2026, 5:00 PM IST. Personal freeze: Sunday 12:00 noon.

## 1. Scope

A service that audits transcripts of loan-collection voice agent calls against a versioned policy, returns a verdict with evidence, and shows results on a dashboard.

Loan collection is our assumed use case; the problem statement does not name one. Input is transcripts plus metadata. Speech-to-text is out of scope.

## 2. Architecture

```
JSONL file / POST /calls
  -> validate (zod)
  -> redact personal data
  -> job queue (SQLite, unique call_id)
  -> worker(s): rules engine -> LLM judge (only unclear cases + random sample of passes)
  -> verdict store + hash-chained audit log
  -> REST API -> dashboard
```

Stack: TypeScript, Node LTS, Express, zod, Node's built-in `node:sqlite` (`DatabaseSync`), Vitest, plain HTML dashboard, Docker. `node:sqlite` is available without a flag on the pinned Node 26 runtime (release-candidate stability as of this plan update).

## 3. Invariants (each needs a test)

| ID | Guarantee |
|----|-----------|
| I1 | Every accepted call ends with exactly one final result per policy version, even after a worker crash |
| I2 | The LLM can add a violation but can never clear one found by a rule |
| I3 | Fail closed: LLM timeout, error or bad output gives NEEDS_REVIEW, never PASS |
| I4 | Raw personal data is never stored, logged or sent to the LLM |
| I5 | Same input and policy version give the same verdict with the offline judge |
| I6 | Editing any past audit record is detected by hash-chain verification |
| I7 | Re-sending a call changes nothing; same call_id with different content is rejected |

Statuses: PASS, VIOLATION, NEEDS_REVIEW, and DEAD_LETTER (processing failed after retries).

## 4. Policy rules

| Rule | Check |
|------|-------|
| R1 | Contact within 08:00-19:00 IST unless the borrower authorised otherwise |
| R2 | Agent states name, lender and recording notice early in the call |
| R3 | No threats or abusive language |
| R4 | No debt details before the borrower's identity is confirmed |
| R5 | Agent does not read out full Aadhaar, PAN or card numbers |
| R6 | A request to stop or call later is respected |
| R7 | No false claims of arrest or police action |
| R8 | Agent is not manipulated into unauthorised promises (for example a full waiver) |

R1 follows RBI directions dated 6 August 2026, effective 1 January 2027, as reported by secondary sources. Check the text on rbi.org.in before citing it. The other rules are our own policy design unless you verify them there.

## 5. Scale target

100,000 calls/day is about 1.2/s on average, or 2.5/s if all fall in an 11-hour window. Design target: 25/s (10x). Benchmark rules-only throughput, latency p50/p95/p99, and the share of calls sent to the LLM. A free API tier should not be assumed to cover this volume.

## 6. Time budget (about 11.5 hours)

| Step | Work | Hours | When |
|------|------|-------|------|
| 1 | Repo, Docker, one-command run, test setup | 1 | Thu night / Fri |
| 2 | Types, policy file, rules engine | 2.5 | Fri |
| 3 | Redaction, queue, worker, audit log | 2 | Fri / Sat |
| 4 | LLM judge (offline + Gemini) | 1 | Sat |
| 5 | Data generator, invariant tests, benchmark | 2 | Sat |
| 6 | API and dashboard | 1 | Sat |
| 7 | README, SUBMISSION.md | 1.5 | Sat night |
| 8 | Fresh-clone check, submit | 0.5 | Sun morning |

Extra time, in order: Hinglish test cases, hand-labelled evaluation set, multiple workers, human review screen.

If behind: simplify the dashboard first. Never cut tests, Docker or the write-up.

## 7. Prompts for Copilot Agent mode

Run one at a time. After each: run tests, read the diff, ask "explain this to me", commit. Let only one AI agent edit the repo at a time.

### Step 1: Skeleton

```
Read BUILD_PLAN.md. Do Step 1 only.
Create a TypeScript Node project (strict mode) with folders src/ and tests/.
Use the current Node LTS in a pinned Docker base image, exact dependency versions (no ^ or ~), a committed package-lock.json and npm ci.
Add Express with GET /health, Vitest with one test, a multi-stage Dockerfile that runs the tests during build, a .dockerignore, and a Makefile where `make run` builds the image and runs it with no API key.
Add README.md with the run command and a docker-only fallback, and an empty AI_LOG.md.
Do not build business logic yet. Run the tests and make run, and fix any failures.
```

### Step 2: Rules engine

```
Read BUILD_PLAN.md. Do Step 2 only.
Define zod schemas for a call (call_id, ISO start and end time with offset, borrower_authorised_off_hours, turns of {speaker, text}) and for a verdict (status, findings with rule id, severity, turn index, evidence).
Put policy in a versioned config file. Implement R1-R8 as independent pure functions behind one Rule interface. A rule may return violation, clear or unclear.
Do not match on specific test sentences or call ids. Normalise case, spacing and punctuation.
Add table-driven tests per rule with positive, negative and boundary cases, including 07:59, 08:00, 19:00, 19:01 and non-IST offsets.
```

### Step 3: Pipeline

```
Read BUILD_PLAN.md. Do Step 3 only.
Use Node's built-in `node:sqlite` `DatabaseSync` without startup flags on pinned Node 26. Add a SQLite job queue with atomic claims, lease expiry, worker tokens, bounded retries and a dead-letter state. Enforce uniqueness on (call_id, policy_version) and a canonical input content hash: identical retries return the existing job; different content for an existing ID is rejected.
Evaluate R5 on raw transcript text in memory, redact Aadhaar, PAN, card and phone identifiers in every turn from both speakers, and persist only the redacted call plus the sanitized R5 result. Never log raw calls or validation details.
Write the verdict, audit record and job status in one transaction, requiring the current unexpired worker lease. Add a hash-chained append-only audit log with a verify function.
Write tests for invariants I1, I4, I6 and I7, including a simulated worker crash.
```

### Step 4: LLM judge

```
Read BUILD_PLAN.md. Do Step 4 only.
Define a Judge interface with an offline implementation (default; unclear stays NEEDS_REVIEW) and a Gemini implementation enabled only by environment variables for key and model.
Send only redacted text. Treat transcript text as untrusted data to resist prompt injection. Validate the JSON reply with zod, add timeout, retry with backoff and rate limiting.
Send unclear calls and a deterministic, configurable sample of passes.
Test invariants I2, I3 and I5 with fake judges. Never commit a key.
```

### Step 5: Data, tests, benchmark

```
Read BUILD_PLAN.md. Do Step 5 only.
Write a seeded synthetic call generator with labels, including paraphrases, spaced-out digits, Hinglish, and prompt injection inside transcripts.
Keep a held-out set whose phrasing is not used to write rules.
Add an evaluation script reporting precision and recall per rule, the count of violating calls marked PASS, and a benchmark reporting throughput and p50/p95/p99 with machine details.
`make run` must process sample data and print the report in under 3 minutes. Report real results, including weak ones.
```

### Step 6: Dashboard

```
Read BUILD_PLAN.md. Do Step 6 only.
Add endpoints to submit calls, list verdicts with filters, view one call with highlighted evidence, show summary counts and verify the audit chain.
Serve one plain HTML/JS dashboard from Express. Escape all transcript text. Add API tests.
make run should leave the dashboard available on localhost after printing the report.
```

## 8. Submission checklist

- [ ] README.md, SUBMISSION.md, Dockerfile, src/, tests/
- [ ] Fresh clone: `make run` works without a key in under 3 minutes
- [ ] SUBMISSION.md follows their template, all 8 sections, at most 800 words
- [ ] AI_LOG.md records at least one real AI mistake, how you found it and the fix
- [ ] No secrets in Git history
- [ ] No commits after the deadline
- [ ] Name, roll number, problem title, repo URL and commit SHA sent to coordinator

A file cannot contain the SHA of the commit that includes it. Ask the coordinator which they want. Otherwise: put the final code commit SHA in SUBMISSION.md, commit that edit, send the final SHA to the coordinator and explain the difference.
