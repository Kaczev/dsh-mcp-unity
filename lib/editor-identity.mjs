import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { editorProcesses, powershell, projectFromCommandLine, windowsProcesses } from './open-project.mjs';
import { projectRoot } from './project-lifecycle.mjs';

const IPV4 = '127.0.0.1';
const IPV6 = '::1';
const loopbacks = new Set([IPV4, IPV6]);
const ambiguous = new Set(['0.0.0.0', '::', '::ffff:0.0.0.0', '::ffff:127.0.0.1']);
const validPort = port => Number.isInteger(port) && port > 0 && port <= 65535;

async function tcpRows({ port, remotePort }) {
  const filter = remotePort === undefined ? '-State Listen' : `-State Established -RemotePort ${remotePort}`;
  // Get-NetTCPConnection reports a no-match as ObjectNotFound. Do not swallow other errors.
  return await powershell(`
    $rows = @(Get-NetTCPConnection ${filter} -LocalPort ${port} -ErrorAction SilentlyContinue -ErrorVariable lookupErrors)
    if (@($lookupErrors | Where-Object { $_.FullyQualifiedErrorId -ne 'CmdletizationQuery_NotFound,Get-NetTCPConnection' }).Count) { throw 'TCP ownership query failed' }
    ConvertTo-Json -Compress -InputObject @($rows | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess)
  `);
}

// Never forward shell failures or row data: process command lines may contain Hub tokens.
async function fetchRows(read, input, message) {
  try {
    const rows = await read(input);
    if (rows && typeof rows === 'object') return Array.isArray(rows) ? rows : [rows];
  } catch { /* fail closed */ }
  throw Error(message);
}

export async function pinEditor(projectPath, { host = '', port } = {}, deps = {}) {
  if ((deps.platform ?? process.platform) !== 'win32') throw Error('Unity editor endpoint identity is supported on Windows only.');
  if (host === '[::1]') host = IPV6;
  const automatic = host === '' || host === 'localhost';
  if (!automatic && !loopbacks.has(host)) throw Error('Unity binding requires a literal loopback address (127.0.0.1 or [::1]) or automatic local selection.');
  if (!validPort(port)) throw Error('Unity binding requires a valid TCP port.');

  const root = await (deps.projectRoot ?? projectRoot)(projectPath);
  const canonicalPath = deps.realpath ?? realpath;
  const processes = deps.processes ?? windowsProcesses;
  const connections = deps.tcpRows ?? tcpRows;
  const query = remotePort => fetchRows(connections, { port, remotePort }, 'Windows TCP ownership could not be verified.');

  async function findEditor() {
    const rows = editorProcesses(await fetchRows(processes, undefined, 'Windows editor process inventory could not be verified.'));
    const matches = [];
    for (const row of rows) {
      const argument = projectFromCommandLine(row.CommandLine);
      let target;
      if (argument && path.isAbsolute(argument)) {
        try { target = await canonicalPath(argument); } catch { /* unresolved project identity */ }
      }
      if (!target) throw Error('A running editor has an unverifiable project identity; cannot establish a unique binding.');
      if (target.toLowerCase() === root.toLowerCase()) matches.push(row);
    }
    if (matches.length !== 1) throw Error(matches.length ? 'Multiple running editors match this project.' : 'No running editor matches this project.');
    const [{ ProcessId: pid, CreationDate: creationDate }] = matches;
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof creationDate !== 'string' || !/^\d+$/.test(creationDate)) {
      throw Error('The editor process instance could not be verified.');
    }
    return { pid, creationDate };
  }

  const { pid, creationDate } = await findEditor();

  async function verifyInstance() {
    const current = await findEditor();
    if (current.pid !== pid || current.creationDate !== creationDate) throw Error('The bound editor process instance changed.');
  }

  async function verifyListener(address) {
    const rows = (await query()).filter(row => row.LocalPort === port);
    if (rows.some(row => ambiguous.has(row.LocalAddress))) throw Error('A wildcard or mapped listener prevents proving a loopback-only Unity endpoint.');
    const listeners = rows.filter(row => address ? row.LocalAddress === address : loopbacks.has(row.LocalAddress));
    if (listeners.length !== 1) throw Error(listeners.length ? 'Multiple listeners match the Unity endpoint. Select an exact loopback address.' : 'No listener matches the Unity loopback endpoint.');
    const [listener] = listeners;
    if (listener.OwningProcess !== pid) throw Error('The Unity loopback listener is not owned by the matching editor.');
    await verifyInstance();
    return listener.LocalAddress;
  }

  const address = await verifyListener(automatic ? undefined : host);
  return {
    pid, creationDate, host: address === IPV6 ? `[${IPV6}]` : address, port,
    verifyInstance,
    verify: async () => { await verifyListener(address); },
    verifySocket: async socket => {
      const remotePort = socket?.localPort;
      const matchesSocket = () => socket && !socket.destroyed && !socket.connecting
        && socket.localPort === remotePort && socket.remotePort === port
        && socket.localAddress === address && socket.remoteAddress === address;
      if (!validPort(remotePort) || !matchesSocket()) throw Error('The connected socket does not match the bound Unity loopback endpoint.');
      const matches = (await query(remotePort)).filter(row => row.LocalPort === port && row.RemotePort === remotePort
        && row.LocalAddress === address && row.RemoteAddress === address);
      if (matches.length !== 1 || matches[0].OwningProcess !== pid) throw Error('The established Unity socket owner could not be verified.');
      // Check incarnation *after* querying TCP so stale PID ownership cannot prove a new process.
      await verifyInstance();
      if (!matchesSocket()) throw Error('The Unity socket closed or changed while verifying its owner.');
    }
  };
}
