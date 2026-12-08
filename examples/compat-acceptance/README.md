# Live DSH acceptance benchmark

[Measured results and verification evidence](results.md)

Run the benchmark with DSH Web `0.2.2-rc.5`, Node.js 24.9 or later, Linux Bubblewrap, Git, `zstd`, and Chromium. Install the dev dependencies with `npm ci` and install the browser with `npx playwright install chromium`. Use an isolated `DSH_HOME` per run with a working provider profile whose default model is `gpt-6.1-sol`. Install the packed plugin in the Fleet profiles using the [DSH Fleet installation instructions](../../README.md).

```bash
workspace=$(mktemp -d)
node examples/compat-acceptance/prepare.mjs "$workspace/project" compat
bash examples/compat-acceptance/run-live.sh \
  "$workspace/project" "$FLEET_DSH_HOME" "$workspace/host.log" compat fleet
```

Use `coding`, `math`, or `research` in both commands for the four-Worker workloads. Use a fresh workspace and profile for every run. Store the profile's credentials and temporary host log privately. For the native comparison, prepare the same `compat` workload, use `native` as the last argument, and use an isolated DSH profile without Fleet and with native Agent Teams enabled. The native Web profile's `cordis.patch.yml` enables this module through a `config` entry.

```yaml
- id: agent-team
  config:
    defaultEnabled: true
```

| Workload | Workers | Acceptance |
| --- | ---: | --- |
| `compat` | 2 | Separate proposals pass their local tests. The assembled first pair fails. The Lead enables `api-contract` and both actors receive the failure. The revised integration passes the tests and is applied after approval. |
| `coding` | 4 | Server, SDK, tests, and docs contribute to one verified patch. The legacy and v2 flows pass the repository contract. |
| `math` | 4 | Orbit proof, count, independent enumeration, and boundary analysis. The exact enumeration confirms 30 classes for length 11 and weight 4. |
| `research` | 4 | Four grid-search variants pass distance checks. The measured development score selects one variant, whose optimal distance and visited-node count are checked on the held-out grids. |

Chromium sends one user prompt. For Fleet it clicks `Allow once` after the candidate has passed the active rules and its Git history includes a commit authored by every required Worker. This also covers a Worker whose contribution was incorporated through a teammate's branch. For the authentication workloads, the runner tests the delivered code against the original fixture checks in a separate directory. The coding workload also runs the new or expanded Worker tests. The runner compares HEAD, the raw Git index and both dirty sentinel files with their original values. The cleanup record checks the DSH Web listener and temporary Worktrees after it stops the host. Review the per-Session provider/model routes in the result to verify that the Lead and Workers actually used the requested model.

Elapsed time is measured from prompt submission to successful business checks in the project. Token counts sum the provider-reported `assistant/message` usage recorded in DSH Session journals at result capture, including cached tokens when included in the provider total. The native case has the same compatibility prompt, baseline, business tests, and index checks. Native uses its own coordination and writes changes through its own tools. A pair of timings is specific to the execution, provider, and load during the measurement.
