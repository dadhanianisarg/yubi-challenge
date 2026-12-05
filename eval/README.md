# Hand-labelled evaluation data

Place an optional `manual.jsonl` file in this directory. The evaluator reads one JSON object per non-empty line. Each object must have:

- `call`: a valid VoiceGuard `Call` object (`call_id`, offset-bearing `started_at` and `ended_at`, `borrower_authorised_off_hours`, and non-empty `turns` with `speaker` and `text`).
- `labels`: an array of rule IDs (`R1` through `R8`) that independently describe every policy violation present in that call. Use an empty array for a clean call.

Do not put comments or blank JSON values in a record. Keep call IDs unique within the file. The evaluator reports this file separately from the synthetic development and held-out sets. Do not include real personal data; identifiers should be synthetic and safe.

## Review history and independence

These manual calls were written by Claude, who had seen the rules. R4 was changed after reviewing this set's results, so this set is not an independent evaluation of R4 and must not be presented as one. No manual examples were changed for the R4 fix, and no phrases were added to the policy to match this file.

Before the R4 change, 14 labelled violating calls resulted in 6 `VIOLATION`, 1 `NEEDS_REVIEW`, and 7 `PASS`; among 6 labelled clean calls, 2 were marked `VIOLATION`.

After the R4 change, the evaluation reported 14 labelled violating calls: 6 `VIOLATION`, 1 `NEEDS_REVIEW`, and 7 `PASS`. Of the 6 clean calls, 0 were marked `VIOLATION`. R4's per-rule counts were TP 0, FP 2, FN 2 when `NEEDS_REVIEW` findings count as flagged; this caveat remains relevant even though clean calls are no longer classified as violations.
