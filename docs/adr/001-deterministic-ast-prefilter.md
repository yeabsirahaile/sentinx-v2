# ADR-001: Deterministic AST Pre-Filter Before Probabilistic LLM Calls

- **Status:** Accepted
- **Date:** 2026-10-02
- **Category:** performance

## Context
Sending every Pull Request diff directly to an LLM causes unnecessary token burn, elevated latency (1–4 seconds per run), and non-deterministic detection of trivial security violations such as hardcoded API keys, `eval()`, raw SQL concatenation, and sequential `await` calls inside loops.

## Decision
Stage 1 of the SentinX audit pipeline MUST execute a deterministic `ts-morph` AST analyzer before any embedding generation or LLM inference.

Rules enforced in Stage 1:
- `SEC-001` (`critical`): Hardcoded secrets, API keys, private keys, and high-entropy credentials assigned to sensitive identifiers. Values MUST be masked in finding snippets.
- `SEC-002` (`critical`): Dynamic code execution via `eval()`, `new Function()`, or string-evaluated `setTimeout`/`setInterval`.
- `SEC-003` (`critical`): Raw SQL string concatenation (`+`) or untagged template literal interpolation (`${...}`).
- `PERF-001` (`high`): N+1 sequential `await` expressions inside `for`, `for..of`, `for..in`, `while`, `do..while`, or `.forEach(async ...)` callbacks.

When `shortCircuitOnCritical` is enabled and any `critical` finding is detected, the worker MUST terminate the audit run immediately with status `short_circuited`, `tokens_used = 0`, and `cost_usd = 0`.

## Consequences
- Critical static defects fail in `<20ms` at `$0.00` token cost.
- Gemini free-tier quota is preserved for nuanced architectural drift and prompt-injection analysis.
- The AST analyzer reuses an in-memory `ts-morph` `Project` instance and removes each `SourceFile` after scanning to avoid cold-start overhead and memory leaks.
