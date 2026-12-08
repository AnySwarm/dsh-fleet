# How the DSH benchmark is configured

The benchmark uses DSH Web and the Fleet plugin. The operator selects the
provider in the Web profile, creates one fresh project, and opens a Lead
Session. The first browser message supplies the benchmark task and
deliverable. A Worker's first message supplies the task delegated by its Lead.

## Where the rules live

- **System instructions.** Fleet adds the `fleet:coordination` section to
  DSH's prompt assembly. It renders the appropriate policy for the current
  Agent. It tells a Lead how to start and coordinate a Fleet and tells a Worker
  how to use its worktree, report results, and submit a pushed commit.
  First-party Agent Teams uses the same conditional section pattern for its
  collaboration policy. Plan Mode renders a configured policy based on current
  mode. Schedule renders shared scheduling guidance when relevant tools are
  available.
  [Agent Teams](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/team/tool-agent-team/src/index.ts#L112-L116)
  [Plan Mode](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/plan/plan-mode/src/index.ts#L197-L204)
  [Schedule](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/schedule/tool-schedule/src/index.ts#L359-L366)
- **Tool behavior.** Hub operations document their inputs, check role and
  payload, and record calls and selection. The profile enforces the Lead
  tool allowlist and the maximum active and total Worker counts.
  `evaluation.info` returns the current deadline and remaining admissions.
  A long evaluator call becomes a job. `evaluation.status` returns the
  feedback to an Agent that knows its job ID.
- **Run deadline.** The controller starts a monotonic timer at the initial
  browser send, with 3,600 seconds by default. Its evaluator stops admitting
  requests at the same cutoff. The controller freezes either the selected or
  eligible fallback commit, stops the DSH process group, confirms cleanup and
  runs the final evaluator. DSH's tool timeout policy aborts individual
  operations. The Schedule plugin delivers future inputs. These are different
  lifecycle boundaries from a complete benchmark.
  [Timeout implementation](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/util/timeout/src/index.ts#L89)
  [Tool timeout policy](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/guard/timeout-policy/src/index.ts#L51)
- **Role composition.** DSH also supports the `agentPreset` option for a
  different child composition. Fleet uses a conditional prompt section and
  the existing DSH Agent composition for this benchmark. The section
  preserves the standard DSH system prompt, tool schemas and provider
  selection. DSH writes actual prompt changes as `system/message` records.
  [Prompt section API](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/system-prompt/src/index.ts#L478-L528)
  [System message persistence](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/core/agent-loop/src/agent.ts#L448-L477)

## When the Fleet starts

1. DSH loads the plugin, which starts one loopback Hub listener per host.
2. A Lead tool call enters Fleet's identity handler. On its first call, the
   plugin resolves the Git project, creates a Fleet ID, snapshots the Git
   baseline and working tree, registers Hub modules and binds a Lead token to
   the Session. Concurrent first calls to the same Session share that setup.
3. `agent.spawn` allocates a Worker ID and worktree, then activates a DSH
   child Session. The Hub authorizes Worker operations using its role and
   token. The Lead coordinates through Hub messages and score receipts.
4. The owner's DSH Web browser can open child conversations in the Lead's
   subagent catalog. Private journals retain the model requests, system
   prompts, tool use and cancellation. Hub events link commits, evaluator
   requests and the selection.
