import path from 'node:path';
import { readFile, stat, realpath, readdir } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const pending = new Set();
const recentLaunches = new Map();
export function launchPending(root) { return pending.has(root.toLowerCase()) || Date.now() - (recentLaunches.get(root.toLowerCase()) ?? 0) < 60000; }
export async function waitForEditor(root, timeoutMs, deps = {}) {
  const { setTimeout: delay } = await import('node:timers/promises');
  const { requestProject, matchingProcess } = await import('./project-lifecycle.mjs');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await matchingProcess(root, deps.processes)) return await requestProject({ projectPath: root, timeoutMs: Math.max(1, deadline - Date.now()) }, 'ready', deps);
    await delay(250);
  }
  throw Error('Editor process did not become available within the wait budget.');
}
async function finishOpen(result, input, deps) {
  try {
    await (deps.waitReady ?? waitForEditor)(result.projectPath, input.timeoutMs ?? 120000, deps);
    return { ...result, status: 'editor_ready', editorReady: true, message: 'Editor responded after import/compilation settled. MCP connectivity is not verified.' };
  } catch (error) {
    return { ...result, status: 'readiness_unconfirmed', running: true, editorReady: null, message: 'Editor process was found or launched, but readiness is unconfirmed: ' + error.message + ' This does not prove it is loading or stopped. Inspect the editor window or retry unity_project action=status; do not relaunch.' };
  }
}
export async function powershell(script) {
  const prefix = '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); $ErrorActionPreference = "Stop"; ';
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prefix + script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15000, maxBuffer: 12 * 1024 * 1024 });
  return JSON.parse(stdout.replace(/^\uFEFF/, '').trim() || 'null');
}
export function projectFromCommandLine(command = '') {
  for (const match of (command ?? '').matchAll(/(?:^|\s)(?:"([^"]*)"|([^\s"]+))/g)) {
    const arg = match[1] ?? match[2];
    if (/^-(?:projectpath|createproject)$/i.test(arg)) {
      return /^\s+(?:"([^"]+)"|([^-\s"][^\s"]*))(?=\s|$)/.exec(command.slice(match.index + match[0].length))?.slice(1).find(Boolean);
    }
  }
}
export function editorProcesses(rows) {
  return (Array.isArray(rows) ? rows : [rows]).filter(row => {
    if (!row) return false;
    const command = row.CommandLine ?? '';
    const executable = row.ExecutablePath?.replaceAll('\\', '/').toLowerCase();
    // Cowork's Hub RPC host shares the editor image name. Require both the known path and its exact invocation.
    if (executable?.endsWith('/tuanjie cowork/hub/tuanjie.exe') && path.win32.isAbsolute(executable)) {
      const hub = /^\s*"([^"]+)"\s+(?:--tjhub-rpc-host|"--tjhub-rpc-host")\s*$/.exec(command);
      if (hub?.[1].replaceAll('\\', '/').toLowerCase() === executable) return false;
    }
    const args = [...command.matchAll(/(?:^|\s)(?:"([^"]*)"|([^\s"]+))/g)]
      .map(match => (match[1] ?? match[2]).toLowerCase());
    // Asset Database import children use both flags; keep unknown and ordinary batch editors.
    return !(args.includes('-adb2') && args.includes('-batchmode'));
  });
}
export async function windowsProcesses(run = powershell) {
  return await run(`
    Get-CimInstance Win32_Process -Filter "Name='Unity.exe' OR Name='Tuanjie.exe'" | ForEach-Object {
      $row = $_
      $creationDate = $null
      if ($row.CreationDate) {
        try {
          $cimTicks = $row.CreationDate.ToUniversalTime().Ticks
          $startTicks = (Get-Process -Id $row.ProcessId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
          # CIM drops sub-microsecond ticks. Cross-check its row before using the full start time.
          if (($startTicks - ($startTicks % 10)) -eq $cimTicks) {
            $creationDate = $startTicks.ToString([Globalization.CultureInfo]::InvariantCulture)
          }
        } catch { # The process disappeared or its start time is unreadable.
        }
      }
      [pscustomobject]@{
        ProcessId = $row.ProcessId
        ExecutablePath = $row.ExecutablePath
        CommandLine = $row.CommandLine
        CreationDate = $creationDate
      }
    } | ConvertTo-Json -Compress
  `) ?? [];
}
async function editorVersion(file) {
  const quoted = file.replaceAll("'", "''");
  return powershell(`(Get-Item -LiteralPath '${quoted}').VersionInfo.ProductVersion | ConvertTo-Json -Compress`);
}
async function discoverEditors() {
  const roots = [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Unity/Hub/Editor'), path.join(process.env.ProgramFiles || 'C:/Program Files', 'Tuanjie/Hub/Editor')];
  const candidates = [];
  for (const root of roots) {
    let entries; try { entries = await readdir(root); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    for (const entry of entries) for (const name of ['Unity.exe', 'Tuanjie.exe']) candidates.push(path.join(root, entry, 'Editor', name));
    for (const name of ['Unity.exe', 'Tuanjie.exe']) candidates.push(path.join(root, name));
  }
  return candidates;
}
export async function openProject(input, deps = {}) {
  const { platform = process.platform, processes = windowsProcesses, versionOf = editorVersion, discover = discoverEditors, launch = launchEditor } = deps;
  if (platform !== 'win32') throw Error('unity_open_project currently supports Windows only.');
  if (!path.isAbsolute(input.projectPath || '')) throw Error('projectPath must be absolute.');
  const projectPath = await realpath(input.projectPath);
  for (const dir of ['Assets', 'ProjectSettings']) if (!(await stat(path.join(projectPath, dir))).isDirectory()) throw Error('Not a Unity/Tuanjie project: ' + dir);
  const text = await readFile(path.join(projectPath, 'ProjectSettings/ProjectVersion.txt'), 'utf8');
  const version = /^m_EditorVersion:\s*(\S+)/m.exec(text)?.[1];
  if (!version || !/^\d+\.\d+\.\d+[a-z]\d+$/i.test(version)) throw Error('Cannot determine exact editor version from ProjectVersion.txt.');
  const key = projectPath.toLowerCase();
  if (pending.has(key)) throw Error('An open request for this project is already in progress.');
  pending.add(key);
  try {
    const rows = editorProcesses(await processes());
    const matchesProject = [];
    for (const row of rows) {
      const target = projectFromCommandLine(row.CommandLine);
      if (target && await realpath(target).then(p => p.toLowerCase() === key, () => false)) matchesProject.push(row);
    }
    if (matchesProject.length > 1) throw Error('Multiple editor processes match this project. Resolve duplicates before acting.');
    if (matchesProject.length === 1) {
      const [row] = matchesProject;
      return await finishOpen({ status: 'already_open', projectPath, editorPath: row.ExecutablePath || '', version, pid: row.ProcessId }, input, deps);
    }
    if (rows.some(row => !projectFromCommandLine(row.CommandLine))) throw Error('An editor has inaccessible project arguments; cannot safely rule out a duplicate launch. Inspect running editor windows.');
    if (Date.now() - (recentLaunches.get(key) ?? 0) < 60000) throw Error('A launch was requested within the last 60 seconds; wait for the editor before retrying.');
    const lock = await stat(path.join(projectPath, 'Temp/UnityLockfile')).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (lock) throw Error('UnityLockfile exists but no matching editor could be confirmed. Refusing duplicate launch; check the editor/lock manually.');
    const explicit = input.editorPath;
    if (explicit && !path.isAbsolute(explicit)) throw Error('editorPath must be absolute.');
    const matches = [];
    for (const candidate of explicit ? [explicit] : await discover()) {
      if (!/^(Unity|Tuanjie)\.exe$/i.test(path.basename(candidate))) continue;
      let info; try { info = await stat(candidate); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      if (!info.isFile()) continue;
      const actual = await versionOf(candidate);
      if (typeof actual === 'string' && (actual === version || actual.startsWith(version + '_'))) matches.push(candidate);
    }
    if (matches.length !== 1) throw Error(`Expected one editor matching ${version}; found ${matches.length}. Provide editorPath to the matching Unity.exe/Tuanjie.exe. No version upgrade is allowed.`);
    const { ensureBridge } = await import('./project-lifecycle.mjs');
    await ensureBridge(projectPath);
    const pid = await launch(matches[0], projectPath);
    for (const [name, time] of recentLaunches) if (Date.now() - time >= 60000) recentLaunches.delete(name);
    recentLaunches.set(key, Date.now());
    return await finishOpen({ status: 'launch_requested', projectPath, editorPath: matches[0], version, pid }, input, deps);
  } finally { pending.delete(key); }
}
async function launchEditor(editor, project) {
  return new Promise((resolve, reject) => {
    const env = {}, keys = new Set();
    for (const [key, value] of Object.entries(process.env)) if (!keys.has(key.toLowerCase())) { keys.add(key.toLowerCase()); env[key] = value; }
    const child = spawn(editor, ['-projectPath', project], { detached: true, stdio: 'ignore', shell: false, env });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(child.pid); });
  });
}
