# AI usage log

## Tools used

- Claude: choosing the problem, build plan, prompts, code review, drafting README and SUBMISSION, test calls
- Codex (model: GPT-6 Luna): implementation of Steps 1 to 6 and the backlog load test

## Mistake 1: false positive in PAN detection

- What went wrong: Codex's R5 PAN pattern allowed spaces between any letters, so "Your EMI is 4500 a month" was flagged as a PAN.
- How it was found: all 53 tests passed, but a review with Claude using new sentences exposed it, along with other false positives and missed violations.
- Fix: asked Codex to add regression tests first (20 of 31 failed), then fix negation, identity confirmation, number matching and police-claim logic.
- Result: tests and build passed. Some paraphrases still fail.

## Known gaps found in re-review

- "I will stop. But first pay today or we keep ringing." passes.
- "You could end up in jail if this stays unpaid." passes.
- "Nobody is going to arrest you." is flagged as a violation.
- Identity confirmed as "Haan, bol raha hoon" is not recognised.

## Mistake 2: personal data and audit gaps

- What went wrong: card numbers with dots or extra spaces were stored unredacted, and editing a stored verdict was not detected.
- How it was found: all 96 tests passed, but extra probes during a review with Claude exposed it.
- Fix: added regression tests first (12 of 13 failed), then used one shared identifier detector for R5 and redaction, strengthened audit verification with checkpoints, and ran the container as a non-root user.
- Result: 109 tests and the build passed. Not covered: simultaneous claims from separate processes, all identifier formats and languages, and an attacker who can alter both the database and its checkpoint.

## Mistake 3: tests passed locally but failed in Docker

- What went wrong: a new test read the Dockerfile, which the Docker test stage did not copy.
- How it was found: npm test passed on the host, but docker build failed with ENOENT (108 of 109 tests passed).
- Fix: copied the Dockerfile into the test stage only.

## Mistake 4: worker dropped the card and PAN check

- What went wrong: the new worker re-ran R5 on redacted text, so exposed card numbers and PANs were marked PASS.
- How it was found: all 116 tests passed, but an end-to-end probe during review with Claude exposed it.
- Fix: added end-to-end tests through `CallPipeline.ingest()` and `CallWorker.processOne()` for R1-R8. The worker now uses the same claimed-job verdict combiner as the queue path, which restores the raw-text R5 result after redaction. Judge `NEEDS_REVIEW` now keeps a PASS at `NEEDS_REVIEW`; Gemini receives the rule definitions and strict reply shape, uses policy severities, redacts returned evidence/messages, and sends the key in `x-goog-api-key`.
- Result: Step 4 end-to-end regressions cover R1-R8. The full suite passed (128 tests), the TypeScript build passed, and the container build passed.

## Finding 5: rules do not generalise to new wording

- What happened: on held-out synthetic calls, 34 of 100 violating calls passed; R3, R4, R7 and R8 had 0% recall.
- How it was found: evaluation on phrasing kept separate from the development set.
- Decision: rules were not tuned to the held-out set. This is reported as a limitation.

## Mistake 6: misleading evaluation data

- What went wrong: 100 held-out calls were only 11 distinct texts, and some labels were wrong.
- How it was found: review with Claude, counting unique transcripts and checking each label.
- Fix: replaced the repeated samples with 72 distinct transcripts in each synthetic split, tested transcript uniqueness while ignoring call IDs, and asserted there are no shared annotated agent violation sentences between splits. Corrected labels for missing introductions and overlapping threats/debt disclosures. The evaluation now reports TP/FP/FN, precision/recall, distinct-transcript counts, and whether violating calls were caught, reviewed, or passed. No detection rules were changed. Added the manual JSONL format guide and copied `eval/` into the runtime image without creating manual examples.
- Result: all 130 tests, the TypeScript build, Docker build, and the Node 26 container evaluation passed. In the new held-out set, 11/64 labelled violating calls passed and 11/64 went to review; recall remains weak for R3 (50%), R6 (37.5%), and R7 (25%). The earlier held-out set was inspected, so only a separately hand-labelled manual set can be considered independent.

## Mistake 7: R4 treated an ambiguous identity reply as a definite refusal

- What went wrong: after an identity question, any borrower reply that was not recognized as confirmation effectively left later debt disclosure as a definite R4 violation.
- How it was found: new R4 tests with different wording failed because the rule returned `violation` where the identity response was ambiguous and the result should be reviewed.
- Fix: R4 now tracks an unresolved identity response. Debt disclosure after an ambiguous response is `unclear`; explicit refusal, a general statement that the speaker is someone else, and disclosure without an identity request remain violations. No policy phrases were added to match the manual set.
- Result: 143 tests passed, the TypeScript build passed, Docker build passed, and evaluation completed. The manual data was written by Claude, who had seen the rules, and R4 was changed after reviewing its results; it is not independent. Before: 14 labelled violations yielded 6 `VIOLATION`, 1 `NEEDS_REVIEW`, 7 `PASS`; 2/6 clean calls were `VIOLATION`. After: 6 `VIOLATION`, 1 `NEEDS_REVIEW`, 7 `PASS`; 0/6 clean calls were `VIOLATION`. R4 flagged metrics after the change were TP 0, FP 2, FN 2.
