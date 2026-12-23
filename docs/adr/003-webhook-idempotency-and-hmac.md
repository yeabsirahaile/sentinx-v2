# ADR-003: Webhook HMAC Verification & Idempotent Queue Execution

- **Status:** Accepted
- **Date:** 2026-10-15
- **Category:** security

## Context
GitHub webhooks are delivered at-least-once and can be replayed or forged by unauthorized callers. Without cryptographic signature verification and strict idempotency, duplicate webhook deliveries or malicious POST requests can trigger redundant LLM audits, corrupt run history, and exhaust API quotas.

## Decision
1. **HMAC-SHA256 Webhook Verification:** Every request to `POST /api/webhooks/github` MUST verify the `X-Hub-Signature-256` header against the raw request body using `GITHUB_WEBHOOK_SECRET` and `crypto.timingSafeEqual`. Standard string equality (`===`) is strictly forbidden for signature comparisons. Missing or mismatched signatures MUST return `401 Unauthorized` before touching the queue or database.
2. **Deterministic Idempotency Key:** Every audit run across webhooks, sandbox, Chrome extension, and CLI MUST compute:
   `idempotency_key = "${repo.toLowerCase()}:${prNumber}:${headSha.toLowerCase()}"`
   This key is enforced as a `UNIQUE` constraint on `audit_runs.idempotency_key` and used as the BullMQ job ID. Duplicate submissions MUST return the existing run record without enqueueing another LLM call (unless `forceFresh` is explicitly authorized on sandbox demos).
3. **Public Sandbox Rate Limiting:** `POST /api/sandbox/run` MUST enforce a Redis sliding-window rate limit per client IP (default: 10 runs/hour/IP).

## Consequences
- Duplicate GitHub deliveries and double-clicks never incur double LLM billing.
- Forged webhooks are rejected in constant time with zero database writes.
- BullMQ Redis instances MUST run with `maxmemory-policy noeviction` so job metadata and locks are never evicted under memory pressure.
