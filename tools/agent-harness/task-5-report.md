# Task 5 implementation report — reusable multi-client agent harness

## Delivered

Added the harness under `tools/agent-harness/` only. `AgentHarnessManager` provides stable case IDs and distinct nonsecret identity labels, per-case state/timestamps/timeout, headless and rendered concurrency caps, captured events/logs, structured outcomes, isolated `case-id/attempt-N` output, cancellation, retry, and resource cleanup. A case failure, timeout, or cancellation is contained to that client. Runner contracts are transport-agnostic; Mineflayer is used only in the optional example runner.

The JSON CLI runs all configured cases, one named case, or only previously failed/timed-out cases with `--failed`. It preserves earlier output attempts and writes per-client `events.jsonl`, `logs.jsonl`, and `result.json`, plus a batch `results.json` with a versioned schema. SIGINT and SIGTERM trigger manager cleanup.

Secret-key fields and inline secret values are redacted from captured values. The config is not copied to output. `context.listen`, `context.onAbort`, timer helpers, cleanup callbacks, and `context.ownChild` define the resources owned by each case. The sample uses distinct offline usernames and output paths. Its runner is headless; the `rendered` scheduler class is available for a future runner that actually owns a renderer.

Shared-server documentation calls for unique identities, serialized global mutations or separate servers, and explicit synchronization points for same-scene collaboration. No npm manifest or Mineflayer shared source file was changed. No server was started and no active user client was touched.

## Test-first evidence

The lifecycle tests were written before `manager.js`. The initial command failed as expected because the implementation module did not yet exist:

```text
node --test tools/agent-harness/test/manager.test.js
exit 1
Error: Cannot find module '../manager'
```

After implementation, the focused suite passed:

```text
node --test tools/agent-harness/test/*.test.js
tests 7
pass 7
fail 0
```

The seven tests cover independent class caps and concurrent scheduling; cancellation and sibling continuation; timeout state; retry, output isolation, event/log capture and redaction; per-case failure containment; and cleanup of owned listeners, timers, and child processes. The CLI test runs a local fake runner to check all-case, failed-only, and single-case selections and that retries use a new output attempt. No Minecraft server is required by these tests.

## Lint and validation

```text
npx standard tools/agent-harness                         passed
npx standard-markdown tools/agent-harness/README.md      passed
node -e "JSON.parse(require('node:fs').readFileSync('tools/agent-harness/examples/parallel-clients.json', 'utf8'))"  passed
git diff --check                                          passed
```

Concurrency limits are configurable, with a conservative default of one per class; they do not infer host CPU, memory, GPU, or VRAM capacity. Actual Mineflayer connection behavior and any real renderer adapter were not exercised, because the required tests use fake runners and this task must not launch a server or touch the active client.

## Review fix — round 1

The first review found that terminal state was visible before a runner's cleanup and output write finished. A retry could therefore mutate the same record and target output directory, and `waitForIdle()` could resolve while cleanup was still pending.

Added a transient `finalizing` state that remains in place through cleanup and result persistence. `retry()` now accepts only fully finalized `failed` or `timed_out` cases, each attempt keeps its own output path, and idle detection includes active runs and finalization. Terminal state is published after the attempt's result file has been written. Event and log capture is sealed after cleanup so late runner continuations cannot mutate a finalized attempt.

The deferred-cleanup regression test was run against the pre-fix manager and failed at the expected state assertion:

```text
node --test --test-name-pattern="keeps a failed attempt finalizing" tools/agent-harness/test/manager.test.js
exit 1
AssertionError: expected 'finalizing', received 'failed'
```

After the fix, the focused regression passed. It checks that immediate retry is rejected during cleanup, `waitForIdle()` stays pending, retry becomes available after persistence, and attempt 1's failure JSON remains unchanged beside attempt 2's success JSON.

The final focused suite and lint checks passed after this fix:

```text
node --test tools/agent-harness/test/*.test.js
tests 8
pass 8
fail 0
npx standard tools/agent-harness                         passed
npx standard-markdown tools/agent-harness/README.md tools/agent-harness/task-5-report.md  passed
git diff --check                                          passed
```
