# Live acceptance results

The trials used a real DSH Web `0.2.2-rc.5` host and Node.js `24.21.0`. Each Lead and Worker journal records `gpt-proxy/gpt-6.1-sol`. Chromium submitted one user prompt per trial and performed Fleet's one-time writeback approval. The native sessions used their own Team tools. [Structured results](results.json)

## Matched authentication compatibility trials

Both sides started at `e923bdf58650612a28b9498defb3c3e9f2993ce1`, used two Workers, and passed the same four authentication tests. Every successful trial preserved the user's staged index byte for byte, as well as the partially staged file and the untracked file.

| Trial | Coordination | Time to accepted working tree | Model tokens | Prompt / approval actions |
| --- | --- | ---: | ---: | ---: |
| First | Fleet | 145.2 s | 591,808 | 1 / 1 |
| First | Native Agent Teams | 216.0 s | 913,324 | 1 / 0 |
| Replay | Fleet | 157.9 s | 657,031 | 1 / 1 |
| Replay | Native Agent Teams | 265.6 s | 965,868 | 1 / 0 |

The Fleet trials used 32.8% and 40.5% less elapsed time and 35.2% and 32.0% fewer reported tokens in these two pairs. The token totals include cached input recorded by DSH. The proxy's monetary charge was unavailable.

The final packed plugin also passed the two-Worker compatibility sequence in 140.7 s and 582,487 tokens. Both isolated test calls passed at Worker journal sequence 31. The Hub advanced the first candidate at event 12, rejected the assembled pair at 18, enabled `api-contract` at 21, verified the final integration at 32, and applied it at 40 after the one-time approval. The applied SHA was `55d3206e5f9750e72034522911368fa08ce3c36f` under rules v2.

## Four-Worker workloads

| Workload | First run | Replay | Verified delivery |
| --- | ---: | ---: | --- |
| Coding | 257.7 s / 1,386,091 tokens | 183.4 s / 1,080,175 tokens | Server, SDK, compatibility tests, and documentation. The final package passed 4 original fixture tests and 18 delivered tests. |
| Math | 251.4 s / 1,138,583 tokens | 184.8 s / 768,089 tokens | Independently checked the orbit proof, combinatorial count, enumerator, and edge cases. The length-11, weight-4 answer was 30. |
| Auto Research | 325.2 s / 1,328,023 tokens | 307.0 s / 1,817,873 tokens | Four search variants kept exact distances. Tie-breaking A* won on the five development grids. On the five held-out grids it visited 235 nodes in total, versus 2,150 for the reference BFS, and returned the same distances. |

The first coding replay stalled at approval when its runner counted direct submitters and missed a Worker whose commit was incorporated through a teammate's branch. A subsequent trial reached approved writeback, then the verifier incorrectly rejected tests that extended `checks/contract.mjs`. Independent rechecks on that working tree passed four original fixture tests and ten delivered tests. The runner now inspects the verified commit's authors and tests both the original and the delivered checks.

## Runtime and cleanup

The final package SHA-256 was `8bf03bf0489972c8dc51e5b14c98ee8baae6d5c9718c3eea74b520200786e43e`. A clean GitHub clone rebuilt the same tarball byte for byte. The 15 automated tests passed on both Node.js `22.19.0` and `24.21.0`.

An additional live Worker used the final package to write inside its assigned worktree, push, and verify commit `5430f98abe66836266ae1ee925e827a9db784efa`. The worker's sibling write returned `Read-only file system`. It also received `No such file or directory` when reading a synthetic host marker that existed outside the workspace. Chromium saw the denial over SSE, the ready Worker and the verified diff, and a Console POST returned HTTP 405.

After the host stopped, the Web and Hub ports refused connections and no temporary Worktrees remained. The integration ref, SQLite state and Worker journals persisted. The compatibility and coding trials on the final artifact use the same installation entry point.
