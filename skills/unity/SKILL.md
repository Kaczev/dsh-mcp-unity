---
name: unity
description: Use for Unity or Tuanjie project discovery, editor connections, scenes, scripts, UI, gameplay, assets, saves, or Play Mode verification. Loads project tools and registers focused topic skills.
---

# Unity and Tuanjie

Load `unity` in the agent that will operate the editor (`skill` or `/unity`). This enables `unity_project`, `unity_load_tools`, and the topic skills below. Copying the text or forking the conversation does not activate them. DSH startup and skill loading never connect Unity MCP. `setup`, `capture`, and `editor` are tool groups, not skills. The `editor` group exposes engine tools after this agent loads it and the session verifies a binding. Tools stay listed during automatic reconnection, but calls are rejected until the binding recovers. New sessions and independent forks do not inherit a binding.

- `unity-project-context`: identify the project and editor, verify the MCP target, manage editor lifecycle.
- `unity-install-codergamester`: prepare and verify an authorized installation.
- `unity-scene-and-code`: work on scenes, objects, scripts, and serialized references.
- `unity-ui-and-input`: choose UI and input APIs and verify interactions.
- `unity-gameplay-and-assets`: implement gameplay and change shared or runtime assets.
- `unity-verification-and-recovery`: test behavior and recover uncertain operations.

For a Windows inventory, call `unity_project` with `action:"list"`; distinguish running editors, the session binding, and saved profile hints. For authorized MCP work, call `unity_project` with `action:"bind"` and the explicit absolute `projectPath`, then load `editor`. Before writing, verify the target scene and a distinctive object or asset. Stop on ambiguous identity. Protect dirty work and the user's current editor mode. Inspect before writing and read back after, including after an error.
