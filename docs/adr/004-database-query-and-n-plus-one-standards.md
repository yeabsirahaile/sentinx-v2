# ADR-004: Parameterized SQL Queries and N+1 Query Prevention

- **Status:** Accepted
- **Date:** 2026-10-21
- **Category:** performance

## Context
Two of the highest-impact backend defects in TypeScript services are SQL injection via string concatenation and N+1 query storms caused by awaiting database or external HTTP calls sequentially inside loops. Under concurrent webhook or sandbox load, N+1 loops saturate connection pools (including Neon pooled `-pooler` connections) and cause cascading timeouts.

## Decision
1. **Parameterized Queries Only:** All SQL queries executed via `pg` MUST pass user-supplied or PR-derived values as positional parameters (`$1`, `$2`, ...). Building SQL strings with binary concatenation (`+`) or untagged template literal interpolation (`` `SELECT ... ${id}` ``) is a critical violation (`SEC-003`).
2. **No Sequential Async I/O in Loops:** Code MUST NOT `await` database queries, ORM calls, or network fetches inside `for`, `for..of`, `for..in`, `while`, or `do..while` loops when operations can be batched (`WHERE id = ANY($1::uuid[])`, `JOIN`, or bulk `INSERT`).
3. **No Async `forEach`:** Using `array.forEach(async (...) => ...)` is forbidden (`PERF-001`) because `forEach` discards returned promises, creates unhandled rejections, and breaks backpressure. Use bounded concurrency or `Promise.all` over batched queries instead.

## Consequences
- Connection pool utilization stays predictable even on large multi-file PRs.
- SQL injection vectors are eliminated structurally across all routes and repositories.
- Automated `ts-morph` rules catch both classes of defects during Stage 1 before code review.
