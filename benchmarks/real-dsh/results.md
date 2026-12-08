# DSH Web benchmark results

The live runs used DSH `0.2.2-rc.5` and Fleet commit `184aa7b`. The installed
Fleet package SHA-256 was `1b4d7b8fd4901fa735473d68cac0891bc391559c081619f96a0776012d558519`.
The benchmark [instructions](README.md) describe the pinned tasks, the Hub
operations and the operator evidence retained for each run.

## ProgramBench Pastel

The work window closed after 47 minutes and 43 seconds, following the Lead's
selection of `25b9e3c1f03807e415c4a4284efbad49723cef9b`. An independent official
run passed **1,100 of 1,114 tests
(98.74%)** with zero branch errors. The raw evaluator result SHA-256 was
`0c084465d71f88e78b8dabcdcf8a2b194f8c72dfa2a51a7082aa3c14a04c8483`.

All five DSH sessions recorded `gpt-proxy/gpt-6.1-sol`. The Lead opened the
Fleet, chose four Workers and used Fleet tools throughout. All four Workers
contributed commits to the selected candidate. There were 381 Hub messages
and zero native child closing summaries injected into the Lead chat.

The Lead acknowledged the browser hint and directed a separate Worker to
validate the relocated executable. The browser stop appears in the journal
as a user cancellation. The next user turn received a checkpoint response.
The Lead answered the subsequent resume request in the same session. After
shutdown, the operator reopened the session and read all four Worker chats
in the DSH Web sidebar. The journals preserve each session and the Hub
records link messages, commits and score requests. The listener closed and
all Worker worktrees were removed.

| Development check | Candidate | Official result |
| --- | --- | --- |
| 1 | `9751dbd` | Evaluation process timed out at 30 minutes |
| 2 | `7f160ca` | 539 / 1,114 |
| 3 | `9b27cdc` | 941 / 1,114 |
| 4 | `9f7ff1c` | 1,090 / 1,114 |

The first development check ran one test branch at a time in one-CPU
containers. Checks two through four ran up to four branches concurrently.
The third and fourth checks and the independent final used four CPUs per
container. The first check left an identified container and image, which
were removed. The later scoring script records cleanup and labels resources
by scoring process. The independent final completed cleanly in 67 seconds.

In an earlier Pastel attempt, a browser automation timeout aborted the run.
Independent scoring of its last candidate returned `hash_executable_failed`
because the build produced a relative symlink that broke when ProgramBench
moved it. The run above includes the regular-file build gate and a successful
relocation check on the final candidate.

## FrontierCS 2 Binary Fuse Filter

The Lead selected `9f6213c79491a4e67415ceb74934adc410b5a97d` after 28 minutes
and 58 seconds. The separate official held-out final returned **55.7446,
strict PASS** against a reference score of 50. Each of the five metrics met
its target on all 144 held-out cases. Pumpkin logged one final call and verified
the finalized payload SHA-256 `fef8a217b622f2ae93e8205d5642e5ec8a755220b4767eaa6da6d3fa5450d957`.
The selected patch and the last train used the identical payload.

| Train job | Candidate | Official score |
| --- | --- | ---: |
| 0 | `2b42ea8` | 52.1961 |
| 1 | `95ced6b` | 52.3004 |
| 2 | `2bf34de` | 55.3558 |
| 3 | `9f6213c` | 55.7855 |

The Lead started three Workers. They exchanged 210 Hub messages. A provider
WebSocket close with code `1012` ended the Primary Worker's turn. The Lead
closed that Worker and completed selection with the other two. The Lead
confirmed the user hint, paused on request and cited the first official train
receipt in its same-session resume reply. All four DSH sessions recorded
`gpt-proxy/gpt-6.1-sol`. The operator captured three complete Worker chats
in DSH Web. DSH and both Pumpkin runs retained cleanup receipts with zero
remaining benchmark worktrees or containers.

The selected candidate passed the official judge and the required public
query build. An independent build of the public `make test` target returned
exit 2 at `tests/unit.c:362` because the test reads `binary_fuse8_t.SegmentCount`,
which the selected candidate removed.

## FATE-X #31

The Lead selected `a35d7f0038896308640d405949f4f4d33d8063f5`. The work window
closed after 59 minutes and 41 seconds. The final verifier returned
**`LEAN_REJECTED`**, with deterministic elaboration exceeding Lean's default
200,000-heartbeat limit. The submitted proof SHA-256 was
`a27d462c8e55d0af4216f69365bf221bae3be28fa6092f06e4f80632469f859a`.

An independent Worker checked the same term against the original theorem
with command-level limits of 2,000,000 elaboration heartbeats and 200,000
typeclass synthesis heartbeats. That check exited successfully and reported
only `propext`, `Classical.choice`, and `Quot.sound`. The formal statement
was identical in both checks.

The Lead started four Workers. They exchanged 328 Hub messages and made
seven development checks. One check rejected a `run_tac` wrapper under the
proof policy. The other six returned `LEAN_REJECTED`. The Lead answered the
initial hint, checkpoint and resume in the same browser session. The Web
action log also records a late policy clarification sent from a second
browser tab. That extra message does not appear in the Lead journal.
The operator captured the four Worker chats. All five active model sessions
recorded `gpt-proxy/gpt-6.1-sol` and the appropriate Fleet role instructions.
The listener closed and all Worker worktrees were removed.

An initial launch stopped before the first evaluator call because the browser
collector tried to read the worker table during Fleet initialization. The
completed run used a fresh workspace and waited for the schema to be ready.

## Deadline policy replay

The saved Pastel Fleet provided an integration history with distinct user HEAD
and Fleet baseline commits. A one-second evaluator window rejected late job
requests and late Lead selections. The automatic cutoff froze the verified
integration at `25b9e3c1f03807e415c4a4284efbad49723cef9b`. The replay used
the existing Fleet state and made no model requests or official scoring calls.
