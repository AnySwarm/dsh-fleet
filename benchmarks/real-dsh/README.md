# Real benchmarks through DSH Web

Run one benchmark at a time. Each uses one Lead, up to four Worker starts
and a one-hour work window measured from the initial browser message.
See [DSH initialization, policy, and deadlines](dsh-design.md). The
Lead chooses when to create each Worker and what to delegate. The benchmark
profile limits Lead tools to Fleet coordination and approval. Workers use
isolated Git worktrees and send reports and commit IDs through the Hub. The
Lead can review Hub messages and verified diffs. The operator can read the
full session journals after the run. See [live results](results.md) for the
official scores and audit receipts.

| Case | Task | Final evaluator |
| --- | --- | --- |
| `pastel` | ProgramBench `sharkdp__pastel.b60e899` | Pinned official evaluator and cleanroom rebuilding the approved source |
| `fatex` | FATE-X #31, `Problem31.UFD_of_ge_5` | Pinned Lean and Mathlib plus the original statement, kernel replay and axiom checks |
| `frontier` | FrontierCS 2 Binary Fuse Filter | Official Pumpkin train grants and a separate held-out final for the approved patch |

The cases migrate AnySwarm's [ProgramBench Pastel](https://github.com/AnySwarm/anyswarm/tree/bc81d7e67a110abf783df83b58710ecb78e39a27/benchmarks/programbench-pastel),
[FATE-X](https://github.com/AnySwarm/anyswarm/tree/bc81d7e67a110abf783df83b58710ecb78e39a27/benchmarks/fate#fate-x-31)
and [FrontierCS 2 AutoResearch](https://github.com/AnySwarm/anyswarm/tree/bc81d7e67a110abf783df83b58710ecb78e39a27/examples/autoresearch).
They retain the upstream problem and judge while using DSH for model calls,
collaboration, interaction and artifact delivery.

## Set up the browser profile

Use Linux, Node 24.9 or newer, Git, Bubblewrap, zstd, Chromium, Docker,
Python 3.11 and pnpm. From the Fleet checkout, run `npm ci`,
`npx playwright install chromium` and `npm pack`. Use a fresh DSH home for
each case. Configure a working provider and model in its Web profile, then
install the packed Fleet plugin following the [repository instructions](../../README.md).
The benchmark reads actual routes from request journals. The live result
should identify the model used by each Session.

Append this entry to `$DSH_HOME/profiles/web/cordis.patch.yml`.
Use the paths for your case. Omit `readOnlyMaterials` for FrontierCS 2.

```yaml
- id: dsh-fleet
  config:
    maxWorkers: 4
    maxWorkerStarts: 4
    fleetToolsOnlyForLead: true
    readOnlyMaterials:
      - /absolute/path/to/public-material
```

Keep the DSH home, evaluator state and evidence private and outside the project.
For Pastel use the public-material directory passed to the preparation command. For FATE-X use the full list emitted by preparation.
The benchmark only mounts these selected public materials and toolchain files.

## Prepare and run Pastel

```bash
bench=benchmarks/real-dsh
bash "$bench/prepare-pastel.sh" "$run/project" "$run/public"
```

Prepare the official evaluator and cached tests once. The build uses the
digest-verified image, whose tag must also point at the digest.

```bash
git clone https://github.com/facebookresearch/ProgramBench.git "$evaluator"
git -C "$evaluator" checkout --detach 895f65916bc5ba34a915d36da321fde0301125ad
(cd "$evaluator" && uv sync --locked)
(
  cd "$evaluator"
  PROGRAMBENCH_HF_REPO=programbench/ProgramBench-Tests \
  PROGRAMBENCH_HF_REVISION=5954a1957b5e0d770ec2c5523506abd212806315 \
    .venv/bin/programbench blob sync sharkdp__pastel.b60e899
)
image=programbench/sharkdp_1776_pastel.b60e899
docker tag "$image@sha256:e75597f4307bf02746598d2b7eb8ae136b9978f0c2551e04b065b14e9e5f9c4e" "$image:task_cleanroom_v6"
export PROGRAMBENCH_EVALUATOR="$evaluator"
bash "$bench/run-live.sh" pastel "$run/project" "$DSH_HOME" "$run/evidence" "$run/public"
```

Fleet runs `solution/compile.sh` and checks it produced an executable regular file. The ProgramBench cleanroom moves the executable before testing. The
official evaluation applies ProgramBench's branch, expected-test and ignored-test
rules to obtain the score. It evaluates up to four independent test branches at a
time, each in a four-CPU container. The final score is computed after the model
work window closes. Development checks have a 30-minute scoring timeout and
the independent final has 60 minutes. Every scoring process labels and cleans
up its Docker resources and writes a cleanup receipt.

## Prepare and run FATE-X

```bash
bench=benchmarks/real-dsh
git clone https://github.com/frenzymath/FATE-X.git "$fixture"
git -C "$fixture" checkout --detach a6fb49ee85fd05bb8ce9fc66e1c66797b5a0592d
elan toolchain install leanprover/lean4:v4.28.0
(cd "$fixture" && lake exe cache get)
export FATE_FIXTURE="$fixture"
export FATE_LEAN_ROOT="$(dirname "$(dirname "$(cd "$fixture" && elan which lean)")")"
node "$bench/fatex.mjs" prepare "$FATE_FIXTURE" "$FATE_LEAN_ROOT" "$run/project"
```

Set the profile material mounts from the preparation output, then run the
browser. A nonempty proof term can be reviewed through Fleet while incomplete.
The host independently verifies the term from the frozen commit. Its FATE-X
proof policy rejects `run_tac` and `run_elab`, including when Lean accepts the
candidate in a local compilation.

```bash
bash "$bench/run-live.sh" fatex "$run/project" "$DSH_HOME" "$run/evidence" "$run/project"
```

## Prepare and run FrontierCS 2

```bash
bench=benchmarks/real-dsh
export FRONTIER_STATE="$run/pumpkin-state"
node "$bench/frontier.mjs" prepare "$run/project"
bash "$bench/run-live.sh" frontier "$run/project" "$DSH_HOME" "$run/evidence" "$run/project"
```

Preparation sparse-fetches the pinned task, pins Pumpkin and checks the
official grants and judge images. Fleet compiles the public query entrypoint
before integration. The retained unit suite includes optional XOR routines. The `seed` command can create a new project from an already prepared state.
The held-out final runs only after DSH shuts down and preserves the official
outcome and cleanup record.

## Evaluate and submit through Fleet

Lead and Workers discover `evaluation` through `fleet_modules`. Use
`evaluation.info` to read the live deadline and the job budget (4 Pastel
official score requests, 24 FATE-X Lean checks, or 4 FrontierCS 2 train jobs).
Push a candidate commit, call `evaluation.submit` with its `candidateSha`,
then read the returned `jobId` through `evaluation.status`. Pastel returns
aggregate score and build errors. FATE-X returns the Lean verdict and
diagnostic. FrontierCS 2 returns official train feedback, and unconfirmed
admissions stop additional train requests. Agents can discuss the results
through Hub messages.

When the Lead calls `evaluation.select`, Fleet locks that pushed commit and
the controller allows a final user-facing summary. At the deadline, Fleet
prefers the strongest eligible scored candidate, then a verified integration,
then a valid pushed commit. The controller submits it to the final evaluator
after host cleanup. Submission preserves the user's working tree.
`FLEET_BENCH_WORK_SECONDS` controls the hard work window up to 3,600 seconds.

## Review an execution

The browser drives the initial message, hint, checkpoint, stop, resume and
the final selection and any exact candidate approval requested through Fleet. `browser-actions.jsonl` and `browser.txt` show the
operator actions and the final DSH conversation. `console.txt` captures the live
Fleet Console. The Console is a roster, Hub message and diff view. The private
audit uses the full `hub-events.json`, `hub-audit.jsonl` and `sessions/` journals.
`conversation.json` extracts messages and turn endings by Session and sequence.
`review.json` correlates browser messages and cancellation, the post-resume
Lead reply, Lead and Worker model routes and any missing Worker session. Use
`cleanup.json` to confirm the DSH Web listener and temporary worktrees closed.
Keep the separate benchmark score, even if the candidate did not pass.

The evaluator receipts and immutable inputs live in `evaluation/`. `score.json` is the final outcome when a candidate was available.
