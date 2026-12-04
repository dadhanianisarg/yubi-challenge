# Hand-labelled evaluation data

Place an optional `manual.jsonl` file in this directory. The evaluator reads one JSON object per non-empty line. Each object must have:

- `call`: a valid VoiceGuard `Call` object (`call_id`, offset-bearing `started_at` and `ended_at`, `borrower_authorised_off_hours`, and non-empty `turns` with `speaker` and `text`).
- `labels`: an array of rule IDs (`R1` through `R8`) that independently describe every policy violation present in that call. Use an empty array for a clean call.

Do not put comments or blank JSON values in a record. Keep call IDs unique within the file. The evaluator reports this file separately from the synthetic development and held-out sets. Do not include real personal data; identifiers should be synthetic and safe.
