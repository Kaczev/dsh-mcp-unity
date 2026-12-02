---
name: unity-project-context
description: Use to inspect a Unity or Tuanjie project, identify its editor and MCP target, or manage its lifecycle safely.
---

# Identify the project and editor

Load `unity` in this agent. Confirm the absolute project path and expected scene before acting. Read `ProjectSettings/ProjectVersion.txt`, the package manifest and lockfile, and only the relevant assets, scripts, or assembly definitions. Match APIs to the project's editor and resolved packages; follow its existing conventions.

## Discovery is not readiness or connection

1. On Windows, use `unity_project` with `action:"list"` for read-only inventory. Report running processes, the current session binding, and saved profile hints separately. `running_not_verified` is not readiness; `project_unknown` means no path was identified. Stop here for inventory-only requests.
2. If readiness is needed, use `status` with the absolute `projectPath`. It does not launch an editor, but can install the DSH lifecycle helper under `Assets/Editor/DshUnityMcp` and trigger compilation. `editor_ready` means the helper replied, not that MCP works. An unconfirmed result does not prove the editor is still loading. If matches are unknown or duplicated, corroborate the main editor with its window, PID, and process role; import workers can share the project path. Do not relaunch or bind to work around ambiguity.
3. Use `open` only when authorized for a trusted project: import can run editor code. Match the version in `ProjectVersion.txt`; use `editorPath` to select an exact executable when needed. After a timeout, repeat inventory before deciding what to do. Lifecycle actions do not bind the session.

For visual evidence, load `capture` and call `unity_capture_window` with the absolute `projectPath`. On Windows it captures the main editor window, not the desktop, without MCP or the lifecycle helper. Capture only when the visible panels are in scope.

## Save or close deliberately

Inspect loaded scenes, dirty state, and editor mode. `unity_project save` saves all loaded named scenes and modified assets; `close` saves first, requests normal exit, and checks that the process ended. Both may install the lifecycle helper. Both reject Play Mode, Prefab Mode, or unnamed loaded scenes. Report blockers; do not discard work or force-kill. After an uncertain result, inspect state before retrying.

## Bind MCP only when authorized

1. Call `unity_project` with `action:"bind"` and the explicit absolute `projectPath`. Binding requires a matching local Windows editor and a verified MCP endpoint. It does not launch the editor or install dependencies. If a prerequisite is missing, use `unity-install-codergamester` to diagnose it; a failed bind alone does not justify installation.
2. Each session can bind one project. Binding the same project while healthy leaves the connection in place. After a loss, `reconnecting` means the plugin is checking the original editor instance and endpoint for up to 60 seconds. Recovery can continue longer during a tracked Play Mode or compilation operation. Use `list` to check progress or bind the same project to wait for that attempt. If the binding becomes `disconnected`, check the editor and explicitly bind again. To switch projects, call `unity_project` with `action:"unbind"` and no `projectPath`, then bind the new project. New sessions and independent forks do not inherit the binding.
3. In the agent that will operate the editor, load `editor` and call `unity_scene` with `action:"info"`. Verify the active and loaded scenes and a distinctive object or asset. A common scene path alone is not enough. If the MCP target is still ambiguous, do not write.

`unity_configure_project` in `setup` saves optional profile hints used only when explicitly binding the matching project. Applying profile changes can reload the plugin and clear existing bindings; use `list` to check. Reloading never connects an editor.
