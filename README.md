# VoiceGuard

Step 1 project skeleton for the VoiceGuard transcript auditing service.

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
