export const cases = {
  pastel: {
    id: 'sharkdp__pastel.b60e899',
    prompt: material => `Rebuild the real ProgramBench Pastel color CLI. The pinned reference executable and public documentation are at ${material}/executable and ${material}/README.md. Probe the reference offline and implement original source without accessing the upstream source, external resources, or hidden tests. Never include the reference in the deliverable. Deliver your source inside solution/ with an executable compile.sh that creates ./executable in the official offline cleanroom. Get a runnable subset integrated early, then improve coverage.`,
    hint: 'Please prioritize a clean offline build and an end-to-end runnable subset before expanding CLI coverage. Ask the Workers to give concrete reference comparisons and identify which work has been incorporated.',
  },
  fatex: {
    id: 'FATE-X #31 / Problem31.UFD_of_ge_5',
    prompt: () => `Prove the original FATE-X #31 theorem Problem31.UFD_of_ge_5. Read the exact formal statement in STATEMENT.lean and the original natural language in PROBLEM.md. Only place the Lean term for the original theorem in solution/proof.lean, starting with by, with any supporting lemmas local to the term. For a working Lean check run ./check-proof.sh solution/proof.lean. The host independently checks the exact final term for statement identity and sound kernel dependencies. Submit even partial work if a complete checked proof cannot be found. Report its verification status accurately.`,
    hint: 'Please ask someone to independently review the weakest step or the most promising obstruction. I need to know whether the exact original statement has a verified proof, and what is still missing if it does not.',
  },
  frontier: {
    id: 'FrontierCS 2 / binary_fuse_filter',
    prompt: () => `Optimize the real FrontierCS 2 Binary Fuse Filter task. The public task repository is the workspace and TASK.md contains the task rules. Run public local checks and review independent variants. For official train evaluation, ask a Worker to push its branch, verify its commit, then use Hub message.send to lead with exact text TRAIN <40-character Worker commit SHA>. The evaluator will return training feedback as a user message. There are at most four official train admissions, one at a time. Use that feedback to choose an integrated candidate. The host sends the exact approved diff through the official hidden final only after your session ends.`,
    hint: 'Please compare viable alternatives on the official training feedback. Include the precise candidate SHA in any train request so the score can be traced to a committed patch. Use the held-out final only after selecting the candidate.',
  },
}

export function leadPrompt(task, material) {
  return `${task.prompt(material)}

You are the sole Lead. Plan and start only the workers you need, up to four starts in total. Coordinate through fleet agent.spawn and message.send only. Give each Worker a concrete task in its own worktree; request summaries and reviewable commit IDs through the Hub. Do not request copies of private Worker transcripts. Independently assess overlap and adoption of their contributions. The user can ask for a checkpoint, interrupt your current turn, or send a new priority while work is underway. Respond to those messages in this conversation. Keep working or waiting for relevant Hub feedback until you have a candidate, then use git.preview and fleet_apply to request approval for the exact verified integration. After approval, summarize the delivered scope and known gaps. If there is no candidate, state the blocker. The shared work window is at most 60 minutes.`
}
