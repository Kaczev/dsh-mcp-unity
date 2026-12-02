import path from 'node:path';
import { readFile, realpath } from 'node:fs/promises';
import { windowsProcesses, editorProcesses, projectFromCommandLine, openProject } from './open-project.mjs';
import { requestProject, projectRoot } from './project-lifecycle.mjs';
import { operationTimeout } from './editor-operations.mjs';

export function connectionTarget(ctx) {
  const rows = ctx.configEditor.configuration().filter(row => row.entry.options.name === 'dsh-unity-mcp');
  if (rows.length !== 1) return { status: 'ambiguous', projectPath: '', serverPath: '' };
  const config = { ...rows[0].inherited, ...rows[0].override };
  return { status: config.projectPath || config.serverPath ? 'configured_not_verified' : 'not_configured', projectPath: config.projectPath || '', serverPath: config.serverPath || '' };
}
export async function listProjects(target = {}, deps = {}) {
  if ((deps.platform ?? process.platform) !== 'win32') throw Error('Project discovery currently supports Windows only.');
  const processes = await (deps.processes ?? windowsProcesses)();
  const canonical = async value => value ? realpath(value).catch(() => path.resolve(value)) : '';
  const selected = (await canonical(target.projectPath)).toLowerCase();
  const projects = [];
  for (const row of editorProcesses(processes)) {
    const raw = projectFromCommandLine(row.CommandLine);
    const projectPath = await canonical(raw);
    let version = '';
    if (projectPath) version = /^m_EditorVersion:\s*(\S+)/m.exec(await readFile(path.join(projectPath, 'ProjectSettings/ProjectVersion.txt'), 'utf8').catch(() => ''))?.[1] || '';
    projects.push({ pid: row.ProcessId, projectPath, editorPath: row.ExecutablePath || '', version, state: projectPath ? 'running_not_verified' : 'project_unknown', configuredTarget: Boolean(selected && selected === projectPath.toLowerCase()) });
  }
  projects.sort((a, b) => a.pid - b.pid);
  return { projects: projects.slice(0, 100), total: projects.length, truncated: projects.length > 100, profileHints: target, message: 'Process inventory only. For status, the readiness check can install an Editor bridge and trigger compilation in the selected project.' };
}
export async function manageProject(input, target = {}, deps = {}) {
  if (input.action === 'list') return listProjects(target, deps);
  if (!input.projectPath) throw Error('projectPath is required for this action. Use action=list to discover open projects.');
  if (input.action === 'open') return (deps.open ?? openProject)(input, deps);
  if (input.action === 'save' || input.action === 'close') return (deps.request ?? requestProject)(input, input.action, deps);
  if (input.action === 'status') {
    const root = await projectRoot(input.projectPath);
    const inventory = await listProjects(target, deps);
    if (inventory.truncated) throw Error('Editor inventory exceeds 100 processes; status cannot safely select a project.');
    const matches = inventory.projects.filter(p => p.projectPath.toLowerCase() === root.toLowerCase());
    if (!matches.length) {
      const unknown = inventory.projects.some(p => p.state === 'project_unknown');
      return { status: unknown ? 'process_unconfirmed' : 'not_running', projectPath: root, running: unknown ? null : false, editorReady: unknown ? null : false, profileHints: target, message: unknown ? 'Some editor process arguments are unavailable. Cannot confirm whether this project is running; do not launch a duplicate.' : 'No matching editor process found; MCP connectivity is not verified.' };
    }
    if (matches.length !== 1) throw Error('Multiple editor processes match this project. Resolve duplicates before acting.');
    try {
      await (deps.request ?? requestProject)({ ...input, timeoutMs: input.timeoutMs ?? 10000 }, 'ready', deps);
      return { ...matches[0], state: 'editor_ready', status: 'editor_ready', editorReady: true, profileHints: target, message: 'Editor readiness confirmed; MCP connectivity is not verified.' };
    } catch (error) {
      return { ...matches[0], status: 'readiness_unconfirmed', running: true, editorReady: null, profileHints: target, message: 'Editor process is running; readiness is unknown, not proof of loading. ' + error.message };
    }
  }
  throw Error('Unknown project action.');
}
export function projectTool(ctx, bindings) {
  return { name: 'unity_project', description: 'Discover and manage Windows Unity/Tuanjie projects. list reports processes, the current session binding, and profile hints. bind verifies a running local editor and MCP. unbind disconnects this session. operation waits for the result of an existing script compilation or Play Mode operation. status/open/save/close can install an Editor helper and trigger compilation. save and close reject Play Mode, Prefab Mode and unnamed scenes. close saves first and awaits normal exit.',
    parameters: { type: 'object', properties: {
      action: { type: 'string', enum: ['list', 'status', 'open', 'save', 'close', 'bind', 'unbind', 'operation'], description: 'Use list to discover targets. Bind one explicit project per session. Use operation with the prior operationId to wait for a result.' },
      projectPath: { type: 'string', description: 'Absolute project directory, required except for list, unbind, and operation.' },
      editorPath: { type: 'string', description: 'Only for open: optional absolute exact-version Unity.exe/Tuanjie.exe.' },
      operationId: { type: 'string', pattern: '^[a-f0-9]{32}$', description: 'ID returned by a script compilation or Play Mode operation in this session. Only for operation.' },
      timeoutMs: { ...operationTimeout, description: 'Wait budget in milliseconds. Operations accept up to ten minutes. Bind and lifecycle actions accept up to three minutes.' }
    }, required: ['action'], additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (input, { agent, signal } = {}) => {
      input = { ...input };
      if (input.projectPath === '') delete input.projectPath;
      if (input.editorPath === '') delete input.editorPath;
      const { action } = input;
      if (action === 'operation') {
        if (Object.keys(input).some(key => !['action', 'operationId', 'timeoutMs'].includes(key))) throw Error('operation accepts only operationId and timeoutMs.');
        return bindings.waitOperation(agent, input.operationId, input.timeoutMs, signal);
      }
      if (Object.hasOwn(input, 'operationId')) throw Error('operationId is only used by operation.');
      if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 180000)) {
        throw Error('timeoutMs must be an integer between 1000 and 180000 for this action.');
      }
      if (['list', 'unbind'].includes(action) && ['projectPath', 'editorPath', 'timeoutMs'].some(key => Object.hasOwn(input, key))) throw Error(action + ' accepts no other fields.');
      if (input.editorPath && action !== 'open') throw Error('editorPath is only used by open.');
      if (action === 'bind') return bindings.bind(agent, input, signal);
      if (action === 'unbind') return bindings.unbind(agent);
      const result = await manageProject(input, connectionTarget(ctx));
      return action === 'list' ? { ...result, binding: bindings.describe(agent) } : result;
    } };
}
