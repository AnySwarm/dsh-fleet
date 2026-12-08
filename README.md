# DSH Fleet

`@anyswarm/dsh-fleet` is a DeepSeek Harness plugin for coordinating Workers in Git worktrees.

## W0 live spike

The spike uses `@deepseek-ai/dsh@0.2.2-rc.5` and its Node.js 24.9+ host requirement. The plugin declares `dsh.client.platform` as `"web"`, the format this host accepts.

From the plugin checkout, run `npm ci` and `npm pack`. Install the resulting archive in the DSH Web profile using `dsh plugin --profile web add <absolute-path-to-archive>`. Open `dsh web` from a disposable Git project containing one commit, select a configured model, and ask the Lead to call `fleet_w0_spawn`.

The Lead tool starts a real child Session in a dedicated Worktree. The Worker writes a marker using its effective DSH working directory, receives a guard denial for the outside path, and calls the authenticated loopback HTTP Hub. Closing the DSH plugin scope stops the listener and removes its Worktree. The spike gives Workers only the two probe tools.

The live run on Node.js 24.21.0 used `gpt-6.1-sol` for the Lead and Worker. Chromium found the plugin in the DSH Web boot graph and submitted one Lead prompt. The Worker journal recorded the inside write at sequence 21, the guard denial at 26, and HTTP 200 at 31. A filesystem check found the inside marker and found no outside marker. An unauthenticated Hub request returned 401. After stopping DSH, both listeners closed and Git listed only the original project Worktree.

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
