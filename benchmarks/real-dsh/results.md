# DSH Web benchmark results

The live runs used DSH `0.2.2-rc.5` and Fleet commit `184aa7b`. The installed
Fleet package SHA-256 was `1b4d7b8fd4901fa735473d68cac0891bc391559c081619f96a0776012d558519`.
The benchmark [instructions](README.md) describe the pinned tasks, the Hub
operations and the operator evidence retained for each run.

## ProgramBench Pastel

The Lead selected `25b9e3c1f03807e415c4a4284efbad49723cef9b` after 47 minutes
and 43 seconds. An independent official run passed **1,100 of 1,114 tests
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
