# VoiceGuard

VoiceGuard evaluates transcript calls against a versioned policy using the R1–R8 rules. It is currently a rules-only service; the HTTP API does not accept calls yet.

The pipeline validates calls, checks R5 in memory before redaction, stores only redacted turns and a sanitized R5 result in SQLite, and supports idempotent jobs, leased workers and a hash-chained audit log. Workers use the offline judge by default. Gemini is enabled only when `GEMINI_API_KEY` and `GEMINI_MODEL` are supplied in the environment.

## Run

With Docker and GNU Make installed:

```sh
make run
```

This builds the `yubi-challenge` image, prints development and held-out evaluation plus a 10,000-call file-database benchmark, then starts the review desk at <http://localhost:3000>. Check `GET /health` to confirm it is running. If host port 3000 is busy, use `mingw32-make run HOST_PORT=3001` (or set `HOST_PORT` with GNU Make). No API key is needed. Benchmark results exclude LLM time.

The API accepts calls at `POST /api/calls`, lists and filters finished verdicts at `GET /api/calls`, shows one redacted call at `GET /api/calls/:callId`, returns counts at `GET /api/summary`, records officer decisions at `POST /api/calls/:callId/review`, and verifies both audit chains at `GET /api/audit/verify`. Reviews are stored separately and do not replace machine verdicts. **There is no authentication.**

## Docker-only fallback

If Make is unavailable, run these commands from the repository root. They use the same image name and order as `make run`:

```sh
docker build -t yubi-challenge .
docker run --rm yubi-challenge node dist/evaluate.js
docker run --rm -p 3000:3000 yubi-challenge
```

Change the left side of the port mapping if port 3000 is busy (for example, `-p 3001:3000`).

Synthetic examples are deterministic by seed: the evaluator uses 72 distinct development and 72 distinct held-out transcripts, with no shared annotated agent violation sentences. The earlier held-out set was inspected during review, so it is not independent; only a separately collected, independently hand-labelled `eval/manual.jsonl` set should be treated as independent. If that file exists, it is evaluated separately; see [eval/README.md](eval/README.md) for its format. Rule metrics count a finding in `NEEDS_REVIEW` as flagged. Benchmark timings depend on the machine and cover the rules/offline-judge pipeline only.
