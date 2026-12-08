export const cases = {
  pastel: {
    id: 'sharkdp__pastel.b60e899',
    prompt: material => `Rebuild the real ProgramBench Pastel color CLI. The pinned reference executable and public documentation are at ${material}/executable and ${material}/README.md. Probe the reference offline and implement original source without accessing the upstream source, external resources, or hidden tests. Never include the reference in the deliverable. Deliver your source inside solution/ with an executable compile.sh that creates a self-contained regular file ./executable in the official offline cleanroom. The evaluator moves it to another directory before running tests, so avoid symlinks and runtime dependencies on adjacent source files. Get a runnable subset integrated early, then improve coverage.`,
    hint: 'Please prioritize a clean offline build and an end-to-end runnable subset before expanding CLI coverage. Ask the Workers to give concrete reference comparisons and identify which work has been incorporated.',
  },
  fatex: {
    id: 'FATE-X #31 / Problem31.UFD_of_ge_5',
    prompt: () => `Prove the original FATE-X #31 theorem Problem31.UFD_of_ge_5. Read the exact formal statement in STATEMENT.lean and the original natural language in PROBLEM.md. Only place the Lean term for the original theorem in solution/proof.lean, starting with by, with any supporting lemmas local to the term. The trusted checker rejects run_tac and run_elab. For a working Lean check run ./check-proof.sh solution/proof.lean. Submit even partial work if a complete checked proof cannot be found. Report its verification status accurately.`,
    hint: 'Please ask someone to independently review the weakest step or the most promising obstruction. I need to know whether the exact original statement has a verified proof, and what is still missing if it does not.',
  },
  frontier: {
    id: 'FrontierCS 2 / binary_fuse_filter',
    prompt: () => `Optimize the real FrontierCS 2 Binary Fuse Filter task. The public task repository is the workspace and TASK.md contains the task rules. Run public local checks and review independent variants.`,
    hint: 'Please compare viable alternatives on the official training feedback. Use evaluation.submit with the precise candidate SHA so the official train score can be traced to a committed patch. Use the held-out final only after selecting the candidate.',
  },
}
