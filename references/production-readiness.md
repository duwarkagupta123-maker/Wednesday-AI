# Production Readiness & SRE Reference

## 1. Security & Configuration
- Secrets injected via environment variables / secret manager; never committed to Git.
- `.env` and key files (`*.pem`, `*.key`) excluded via `.gitignore` and verified by `npm run security`.
- Strict input validation at all external boundaries (API, CLI, file I/O).

## 2. Reliability & Resilience
- Timeouts set on all outbound network/DB calls.
- Graceful shutdown handlers for `SIGINT` and `SIGTERM` that drain in-flight work.
- Idempotent operations where retries are possible.

## 3. Observability
- Structured logs (JSON) with `timestamp`, `level`, `message`, and `correlationId`.
- Never log tokens, passwords, or PII.
- Health (`/healthz`) and readiness (`/readyz`) endpoints for services.

## 4. Release & Rollback
- Automated CI (`npm run validate`) must pass on `main` before release.
- Every release is tagged (`vX.Y.Z`) with a documented rollback path in `Workflows.md`.
