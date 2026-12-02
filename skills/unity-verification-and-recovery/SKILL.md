---
name: unity-verification-and-recovery
description: Use to verify Unity or Tuanjie edits and Play Mode behavior, diagnose failures, or recover from timeouts and partial writes.
---

# Verify behavior and recover safely

Load `unity` in this agent, then only the groups needed. Use `unity-project-context` to verify the target before writes or tests that change editor state. Define the expected result, reproduce the fault when feasible, and record relevant starting values and console errors. Do not clear the user's console.

## Check the effect, not the reply

- After a write, read the changed fields, hierarchy, bindings, or asset back. Do this after errors too: updates may partially apply. Batches default to non-atomic; even optional Undo rollback is not a transaction for every operation. Check each affected target before retrying.
- After script edits, wait for import and compilation. Use `mcp__unity__recompile_scripts` in Edit Mode when you need to request compilation explicitly. Check its error count and inspect the relevant diagnostics. Run EditMode tests for editor behavior and PlayMode tests or an authorized live probe for runtime behavior.
- For a live test, start with `unity_play` using `action:"status"`. Preserve an existing user Play session unless authorized to change it. `play` and `stop` wait for the requested editor mode. Exercise the requested behavior and inspect the result and relevant logs. If you started Play Mode, stop it afterward and verify Edit Mode and the expected scene or asset state. After an uncertain `pause` result, read status before toggling again.
- For Play, Stop or compilation that returns `unconfirmed` with an `operationId`, use `unity_project` with `action:"operation"` and that ID in this session. It waits for the existing result. Check the editor before sending another write.
- For visual evidence, use the scoped editor capture in `unity-project-context`. A black or stale Game view alone is inconclusive.

## Recover from the observed failure

- **Timeout or missing reply:** Treat the outcome as unknown. Inspect state before repeating a write, toggle, save, close, or launch. Preserve partial results.
- **Readiness or target:** Recheck process inventory and scene evidence. A lifecycle reply does not prove MCP identity. Do not relaunch or reconfigure to bypass ambiguity.
- **MCP connection lost:** Check `unity_project list`. While the binding is `reconnecting`, editor calls fail without being sent. If it becomes `disconnected`, verify the target and explicitly bind again. Once connected, read scene and Play Mode state and check whether any interrupted write took effect before retrying. The plugin does not replay calls.
- **Import or compile error:** Inspect the first relevant error, source, and package versions. Fix the evidenced cause, then recheck. Do not delete caches, reset packages, or upgrade speculatively.
- **Partial write or uncertain save:** Check affected objects, assets, dirty state, and editor mode. Retry only the missing change. Do not leave Prefab Mode, assign an unnamed scene's path, or force-kill as cleanup.

Report what persisted, the behavior exercised, new errors or test results, and anything still unverified.
