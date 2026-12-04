# VoiceGuard

VoiceGuard evaluates transcript calls against a versioned policy using the R1–R8 rules. It is currently a rules-only service skeleton; no calls are submitted or stored by the API.

The rules use phrase and pattern matching with conservative review results where evidence is ambiguous. Identifier checks validate PAN format, Aadhaar Verhoeff checksums, and card Luhn checksums; matched evidence is masked. These heuristics do not understand every language or conversational context, so they are not a substitute for human review.

The pipeline is available as a TypeScript module. It validates ingested calls, checks R5 in memory before redaction, stores only redacted turns and the sanitized R5 result in a SQLite file, and supports idempotent jobs, leased workers, final verdicts and a verifiable hash-chained audit log. Workers use the offline judge by default; Gemini is enabled only when `GEMINI_API_KEY` and `GEMINI_MODEL` are supplied in the environment. The HTTP API does not expose call submission yet.

## Run

With Docker and GNU Make installed:

```sh
make run
```

This builds the image (including the test stage) and starts the service on
<http://localhost:3000>. Check `GET /health` to confirm it is running. No API
key is required.

## Docker-only fallback

If Make is unavailable, run these commands from the repository root:

```sh
docker build -t voiceguard .
docker run --rm -p 3000:3000 voiceguard
```
