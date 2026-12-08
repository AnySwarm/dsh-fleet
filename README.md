# DSH Fleet

`@anyswarm/dsh-fleet` is a DeepSeek Harness plugin for coordinating Workers in Git worktrees.

## Install in DSH Web

The verified host is `@deepseek-ai/dsh@0.2.2-rc.5`, which requires Node.js 24.9 or later. The plugin declares `dsh.client.platform` as `"web"`, the format this host accepts. The Console is mounted on the DSH Web server and its browser assets have no DSH client-module dependencies. Fleet's local Worker shell uses Linux Bubblewrap with working user namespaces. Use an existing DSH provider and select its model in the Lead Session. Fleet defaults to a capacity of four Workers and inherits the Lead's model unless a spawn specifies another model or provider.

From the plugin checkout, run `npm ci` and `npm pack`. Install the archive with `npx @deepseek-ai/dsh@0.2.2-rc.5 plugin --profile web add file:/absolute/path/to/anyswarm-dsh-fleet-0.1.0.tgz`. The installer invokes `pnpm`. Open `npx @deepseek-ai/dsh@0.2.2-rc.5 web` in the project, select the Git workspace, and ask the Lead to use Fleet Workers. The Lead can use `fleet_modules` to discover operations and the read-only Console URL. `fleet_apply` asks the user to approve an exact verified commit before changing the project's working tree.

Fleet state and audit records are stored under `.git/dsh-fleet/<fleetId>`. Lead reattachment is available within the same running DSH host. Workers wait without model calls between turns. Disposing the DSH scope closes the Hub and removes the temporary Worktrees while preserving Fleet state and the integration ref.

### W0 evidence

The first live spike used Node.js 24.21.0 with `gpt-6.1-sol` for Lead and Worker. Chromium found the plugin in the DSH Web boot graph. The Worker journal recorded the inside write at sequence 21, the guard denial at 26, and authenticated HTTP 200 at 31. The filesystem contained the inside marker and no outside marker. An unauthenticated Hub request returned 401. Stopping DSH closed both listeners and left the original project as the only registered Git Worktree.

## Repository checks

Fleet reads the project's `.dsh-fleet/checks.json` from the captured baseline. The repository owner supplies a default check and may register additional named checks. Commands are executable argument arrays.

```json
{
  "defaultCheck": "test",
  "checks": {
    "test": { "command": ["npm", "test"] },
    "api-contract": { "command": ["node", "--test", "test/api-contract.test.mjs"] }
  }
}
```

Run `npm test` to exercise dirty baseline capture, branch publication, combined-tree checks, concurrent integration, merge conflicts, and working-tree application with the original index.

The [live acceptance benchmark](examples/compat-acceptance/README.md) covers compatibility, coding, math, Auto Research, and a matched native DSH Agent Teams run.

The [real benchmark suite](benchmarks/real-dsh/README.md) runs ProgramBench
Pastel, FATE-X #31 and FrontierCS 2 Binary Fuse Filter through DSH Web. It
records user steering, Fleet coordination, approved candidate commits and
independent evaluator outcomes.
