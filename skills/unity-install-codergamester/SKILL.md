---
name: unity-install-codergamester
description: Use to diagnose missing CoderGamester prerequisites or install the pinned MCP package in an authorized Windows Unity or Tuanjie project.
---

# Install and verify CoderGamester

Load `unity` in this agent. Use `unity-project-context` to identify the absolute project path. Check the manifest, lockfile, and embedded packages before changing anything. A failed connection does not prove the package is missing. Check for the legacy `com.codergamester.mcp-unity` name as well as `com.gamelovers.mcp-unity`; the installer only checks the latter manifest entry. Do not add a second copy or replace a different pin without separate authorization.

For an authorized install, load `setup` and call `unity_install_codergamester` with the absolute `projectPath`. It prepares the pinned Git dependency, a manifest backup for a new dependency, the DSH editor lifecycle helper, and CoderGamester auto-start. The helper can ask a running editor to start CoderGamester; it is not the MCP server. A running editor must pass readiness before dependencies change. This check can already write the lifecycle helper. A closed project stays closed. After an error or timeout, read back the manifest and settings before retrying.

Verify the layers separately:

1. **Editor package:** Check the manifest pin against the resolved lockfile and confirm import/compilation. Report unresolved or uncompiled packages as pending.
2. **Node server:** Find `Server~/build/index.js` from the matching revision. The installer does not build it; upstream may attempt a build during editor initialization. If missing, report the prerequisite or, when authorized, follow the pinned upstream build instructions (`npm install`, then `npm run build` in `Server~`). An explicit `serverPath` is an optional connection hint for that project, not an installer argument.
3. **Editor service and MCP:** Verify the listener belongs to the intended editor PID on the expected address and port. A start request, auto-start setting, or tool listing is not proof of a working connection. Installation does not bind the session. If authorized to connect, follow `unity-project-context` to bind the absolute project path, load `editor` in this agent, and read the active scene and a distinctive object or asset. Otherwise report MCP as unverified. Do not change saved profile hints unless separately authorized.
