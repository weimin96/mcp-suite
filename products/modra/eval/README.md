# Modra real-model evaluation

From the repository root, build with `npm run build:modra` if the compiled server and Rust kernel are missing or stale. Use Node.js 22+ and an installed, authenticated `codex` CLI. Run from a host session that can bind and connect to loopback and reach its configured model provider.

```sh
node products/modra/eval/run.mjs                 # full, then compact
node products/modra/eval/run.mjs full            # one real-model host smoke run
MODRA_EVAL_TIMEOUT_MS=300000 node products/modra/eval/run.mjs compact
node --test products/modra/eval/run.test.mjs     # runner helpers and process lifecycle
```

Each profile runs the same two synthetic subtract tasks — a cylindrical through-hole and a rectangular through-slot — with fresh project and object IDs. The runner starts the compiled server on an OS-assigned loopback port and probes both catalogs. The compact Codex client sends `x-modra-tool-profile: compact`. Each model run uses an empty working directory, read-only shell sandbox, no approvals, and an ephemeral Codex session. Codex uses its configured provider and model. The runner does not inspect credential files or collect credential values. Running this benchmark sends the synthetic prompt and its tool traffic to that provider and may consume model quota.

The runner prints one JSON report. Each result includes wall-clock time, Codex's provider-reported usage counters when present, ordered Modra tool names and outcomes, and persisted assertions. A repair attempt is a modeling call following a failed modeling call, with intervening inspection calls allowed. A repair success is a completed call in that position. These counts describe observed call sequences and do not infer intent or imply a passing model. The report omits raw prompts, tool arguments and output, assistant messages, stderr, fixture IDs, and filesystem paths. Server data and model working directories are removed on exit.

A passing run requires Codex completion, observed Modra calls, and an independently read committed revision. The checks require the original box properties, exactly one cutter with the requested dimensions and placement, an enabled linked subtract feature, and a rendered box with unchanged bounds and the expected removed volume within 5% for mesh tessellation. Timing and token counts can vary across runs. Both selected profiles must pass for exit code 0. Missing compact support, unreported usage, approval-required failures, tool failures, model timeout and infrastructure failures are reported explicitly. A failed tool call that Codex rejected for approval is tagged with `failureCategory: "approval_required"` and counted in `approvalFailures`; the model result also carries that category when any approval failure was observed. Usage is `null` when Codex emits no usage counters. A `server_startup` failure can occur in a sandbox that denies loopback binds. Repeat from the host to collect model results.
