# My Mate ADE SDK

This ESM client works with Node.js 22.12 or newer and an authorized ADE host. It has no runtime dependencies. Use the local package produced by `npm run sdk:pack` in the ADE source tree.

```sh
npm install ./dist/my-mate-ade-sdk-1.0.0.tgz
```

The path above is relative to the ADE checkout. From another project, use the absolute path to the same archive. Verify the archive against the trusted release checksum before installing.

Start a host with `ade serve --access read --workspace .`. Read the pairing code from that host. In a trusted Node.js application, pass it directly to `pair` without logging it or putting it on the command line.

```js
import { ADEClient, UncertainDeliveryError } from "@my-mate-ade/sdk";
import { randomUUID } from "node:crypto";

export async function ask(code) {
  const ade = new ADEClient({ origin: "http://127.0.0.1:6385" });
  await ade.pair(code);
  const { agents, workspaces } = await ade.overview();
  const agent = agents.find(a => a.available && a.id === "codex");
  if (!agent || !workspaces.length) throw Error("A paired project and Codex are required");
  const requestId = randomUUID();
  try {
    const {session} = await ade.create({
      provider: agent.id, workspaceId: workspaces[0].id,
      mode: "read-only", prompt: "Summarize the test entry points."
    }, {requestId});
    for await (const snapshot of ade.watch(session.session_id)) {
      // Values are snapshots. Replace the previous rendering for this session.
      console.log(snapshot.revision, snapshot.status, snapshot.team?.phase);
    }
  } catch (error) {
    if (!(error instanceof UncertainDeliveryError)) throw error;
    return ade.receipt(error.requestId, error.sessionId);
  }
}
```

The example keeps the request ID and credentials in memory and covers recovery within one process. To recover after a restart, provide a private `store` directory when pairing. Save the request ID and target session ID in your application before each write. For a new session, use an empty session ID until the host assigns one. On restart, use the same store and origin, call `connect()`, then check `receipt(requestId, sessionId)` before deciding whether to retry. Windows uses DPAPI. Use `unpair()` to revoke the device. Only use HTTP for loopback hosts. Redirections are rejected.

`get(id)` reads current details. Pass the returned snapshot to `send(session, { prompt })` or `interrupt(session)` for revision checking. For a new task in a writable project, the host default mode can edit files. Select the provider's supported read-only or planning mode when appropriate. The host always enforces its device and project permissions.

Use `watch(id, {signal})` for snapshots and `wait(id)` to stop at idle, review, failure or interruption. Aborting observation leaves the task running. Check `status` and `team.phase` before reporting success. Save a unique request ID before each write. A negative receipt after a disconnect can be transient. Inspect the task before retrying, reuse the original ID with the identical payload, and never replay an approval against a newer revision.

## Templates

The read-only host in the example does not allow template installation. An administrator can install templates locally with `ade playbooks preview` followed by `ade playbooks install`, or start a trusted, isolated host with `ade serve --access shell --workspace .`. Shell access also enables terminal and Git operations. Keep that endpoint private.

Pass a parsed JSON object to `preview(file)` and `install(file, approval)`. For a local file, use `const file = JSON.parse(await readFile(path, "utf8"))` with `readFile` imported from `node:fs/promises`.

Use `templates(workspaceId)` and inspect `bundle(id, workspaceId)`, including node instructions, tools and write scopes. To import a package, call `preview(file)` and present the returned bundle and action to the operator. A checksum detects content changes. It does not authenticate the author. After explicit approval, call `install(file, {sha256: preview.bundle.sha256, previous: preview.previous})` on a host allowing template administration.

`plan({provider, workspaceId, prompt, templateId, sha256})` requires a checked template digest and creates a strict DAG. Inspect the plan and call `dispatch(session)` only when ready. When a human gate is reached, inspect that exact snapshot before calling `review(session, stepId, {approve:true})` or `review(session, stepId, {changes:"Add a test"})`. These operations require the corresponding host permissions. No secrets or arbitrary shell commands are part of the SDK interface.
