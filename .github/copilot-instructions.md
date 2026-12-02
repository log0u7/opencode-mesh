# Mesh Guidelines

opencode-mesh: named mailboxes, announce pools and non-blocking asks for a
fleet of OpenCode agents.

## Purpose & Scope

- Mailboxes = named inboxes; pools = announce-only channels (`status:`,
  `decision:`, `alert:` subjects); direct messages = discussion.
- Delivery is eventual: the outbox (`src/lib/outbox.ts`) retries with
  backoff; a send returns "queued", never a delivery proof.
- Cross-host routing needs BOTH `peer` (the node) and `to` (the mailbox).

## Commands

- `pnpm verify` = the full gate: `biome check .`, both typechecks, vitest,
  build, smoke-dist. CI runs it; run it before pushing.
- `pnpm format` = `biome format --write .` (the only formatter).

## Code Style

- `biome check .` must pass with zero errors.
- Comments explain WHY, never restate the code. English only. Never include
  hostnames, real names or session-specific details in committed artifacts.
- The existing comment voice stays: lowercase descriptive sentences. Do not
  rewrite untouched comments.

## Testing

- Vitest. New code carries its own tests; a bug fix lands with a failing
  regression test first.
- The coverage thresholds in `vitest.config.ts` never move down.
- Delivery semantics have dedicated suites (wake.fatigue, outbox, fanout):
  a change to delivery or wake behavior extends them, never a one-off test.

## Conventions

- Never break a tool call for detection or bookkeeping: state errors are
  logged, the call goes on (the `recordFailure` pattern).
- Persistence survives crashes: JSONL appends use single O_APPEND writes;
  a torn line is skipped, never fatal.
- The protocol version rides the plugin version: a wire change is a minor
  bump documented in CHANGELOG.md ([Unreleased] first).

## Example

```ts
// Good: state loss degrades to a log line
try { appendPromotion(dir, p); } catch (e) { pluginWarn(dir, `skipped: ${e}`); }

// Bad: detection kills the caller
appendPromotion(dir, p); // throws inside a tool hook = the call dies
```
