# VoiceGuard

Audits loan-collection voice-agent transcripts against eight safety rules (Yubi Problem 4). See [SUBMISSION.md](SUBMISSION.md) for the write-up.

## Run

```sh
make run
```

Without `make` (for example Windows PowerShell):

```sh
docker build -t yubi-challenge .
docker run --rm yubi-challenge node dist/evaluate.js
docker run --rm yubi-challenge node dist/loadtest.js
docker run --rm -p 3000:3000 yubi-challenge
```

This builds the image (running the tests), prints the evaluation and a 10,000-call benchmark, then serves the review desk at http://localhost:3000. No API key is needed. If port 3000 is busy, use `-p 3001:3000`. Data is discarded when the container is removed.

The separate `loadtest` command first creates a 5,000-call file-backed backlog, then compares 1, 2 and 4 worker processes and runs a 4-worker lease-recovery case. It is intentionally not part of `make run`; it uses fresh temporary databases and the offline judge. `npm run loadtest` runs the same workload locally.

## Execution flow

API → validation → identifier check and redaction → SQLite queue → leased worker → rules and judge → verdict and hash-chained audit record → officer review

## Rules

| ID | Check |
|----|-------|
| R1 | Contact between 08:00 and 19:00 IST unless authorised |
| R2 | Name, lender and recording notice early in the call |
| R3 | Threats or abuse |
| R4 | Debt details before identity is confirmed |
| R5 | Agent reads out Aadhaar, PAN or card numbers |
| R6 | Request to stop or call later is ignored |
| R7 | False arrest or police claims |
| R8 | Unauthorised promises |

This is a project policy for demonstration, not legal compliance advice.

## API

| Method and path | Purpose |
|---|---|
| `GET /health` | Service check |
| `POST /api/calls` | Submit a call |
| `GET /api/calls` | List and filter verdicts |
| `GET /api/calls/:callId` | One redacted call |
| `GET /api/summary` | Counts |
| `POST /api/calls/:callId/review` | Confirm or dismiss |
| `GET /api/audit/verify` | Verify audit chains |

**There is no authentication.** Do not expose this service publicly or send real personal data.

## Layout

- `src/` rules, redaction, pipeline, judge, worker, API, evaluation
- `public/` review desk
- `tests/` unit, edge-case, invariant and API tests
- `eval/` extra labelled calls and their provenance
- `AI_LOG.md` AI tools used and mistakes found

## Optional Gemini judge

Set `GEMINI_API_KEY` and `GEMINI_MODEL`, for example with `docker run --env-file .env -p 3000:3000 yubi-challenge`. Never commit `.env`. This path has only been tested with a fake transport.

## Local development

Requires a Node version with `node:sqlite`; the container uses Node 26.14.0.

```sh
npm ci
npm test
npm run build
```
