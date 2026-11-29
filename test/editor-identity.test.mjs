import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pinEditor } from '../lib/editor-identity.mjs';

const parent = path.resolve('output');
const root = path.join(parent, 'Tuanjie 测试');
const alias = path.join(parent, 'junction to fixture');
const other = path.join(parent, 'different project');
const port = 8090;
const pid = 43;
const localPort = 54300;
const v4 = '127.0.0.1';
const v6 = '::1';
const secret = 'DO-NOT-LEAK-HUB-TOKEN';

function processRow(ProcessId = pid, target = alias, flags = '') {
  return { ProcessId, CreationDate: `63800000000${ProcessId}`, CommandLine: `"C:/Editor/Tuanjie.exe" -createproject "${target}" ${flags} -accessToken ${secret}` };
}
function listener(LocalAddress = v6, OwningProcess = pid) {
  return { LocalAddress, LocalPort: port, OwningProcess };
}
function established(address = v6, owner = pid) {
  return { ...listener(address, owner), RemoteAddress: address, RemotePort: localPort };
}
function fixture() {
  const data = { processes: [processRow(), processRow(55, other), processRow(82, root, '"-adb2" "-batchMode"')], listeners: [listener()], sockets: [established()] };
  const deps = {
    platform: 'win32', projectRoot: async value => { assert.equal(value, root); return root; },
    realpath: async target => target === alias ? root.toUpperCase() : target,
    processes: async () => data.processes,
    tcpRows: async ({ port: queried, remotePort }) => {
      assert.equal(queried, port);
      if (remotePort !== undefined) assert.equal(remotePort, localPort);
      return remotePort === undefined ? data.listeners : data.sockets;
    }
  };
  return { data, deps, bind: host => pinEditor(root, { host, port }, deps) };
}
function socket(address = v6, overrides = {}) {
  return { localPort, remotePort: port, localAddress: address, remoteAddress: address, destroyed: false, connecting: false, ...overrides };
}

test('pins the single canonical project editor, skips import workers, and chooses bracketed IPv6', async () => {
  const { bind } = fixture();
  const proof = await bind('localhost');
  assert.equal(proof.pid, pid);
  assert.equal(proof.host, '[::1]');
  assert.equal(proof.port, port);
  assert.equal(new URL(`ws://${proof.host}:${proof.port}/McpUnity`).hostname, '[::1]');
  await proof.verify();
  await proof.verifySocket(socket());
});

test('selects proved IPv4 and locks explicit IPv6 without DNS or alternate family fallback', async () => {
  const { data, bind } = fixture();
  data.listeners = [listener(v4)];
  assert.equal((await bind()).host, v4);
  await assert.rejects(bind('[::1]'), /No listener/);
  data.listeners = [listener(v4), listener(v6, 55)];
  await assert.rejects(bind('localhost'), /Multiple listeners/);
  assert.equal((await bind(v4)).host, v4);
});

test('rejects remote hosts and invalid ports before OS queries', async () => {
  const { deps, bind } = fixture();
  deps.projectRoot = () => assert.fail('must not read project');
  for (const host of ['192.0.2.4', 'any.example', '127.1', '127.0.0.2', '0.0.0.0', '::', '::ffff:127.0.0.1']) {
    await assert.rejects(bind(host), /literal loopback/);
  }
  for (const invalid of [undefined, 0, 65536, '8090', 1.5]) await assert.rejects(pinEditor(root, { port: invalid }, deps), /valid TCP port/);
  await assert.rejects(pinEditor(root, { port }, { ...deps, platform: 'linux' }), /Windows only/);
});

test('rejects unproved project, duplicate processes, listener mismatches, and wildcard only or alongside exact', async () => {
  const { data, bind } = fixture();
  const editors = data.processes;
  data.processes = [processRow(55, other)];
  await assert.rejects(bind(), /No running editor/);
  data.processes = [...editors, processRow(56, root)];
  await assert.rejects(bind(), /Multiple running editors/);
  data.processes = [...editors, { ProcessId: 99, CommandLine: `hub -accessToken ${secret}` }];
  await assert.rejects(bind(), error => /unverifiable project identity/.test(error.message) && !error.message.includes(secret));
  data.processes = editors;
  for (const address of ['0.0.0.0', '::', '::ffff:127.0.0.1']) {
    data.listeners = [listener(address)];
    await assert.rejects(bind(), /wildcard or mapped/);
    data.listeners = [listener(), listener(address, 55)];
    await assert.rejects(bind(v6), /wildcard or mapped/);
  }
  data.listeners = [listener(v6, 55)];
  await assert.rejects(bind(), /not owned/);
  data.listeners = [listener(), listener()];
  await assert.rejects(bind(), /Multiple listeners/);
});

test('rechecks process instance and the same endpoint, rejecting PID reuse or incorrect ownership', async () => {
  const { data, bind } = fixture();
  const proof = await bind();
  data.listeners = [listener(v4)];
  await assert.rejects(proof.verify(), /No listener/);
  data.listeners = [listener(v6, 55)];
  await assert.rejects(proof.verify(), /not owned/);
  data.listeners = [listener()];
  data.processes[0].CreationDate = '63800000777';
  await assert.rejects(proof.verify(), /process instance changed/);
  await assert.rejects(proof.verifySocket(socket()), /process instance changed/);
  delete data.processes[0].CreationDate;
  await assert.rejects(bind(), /instance could not be verified/);
});

test('requires exact established server-side tuple, not just a prechecked listener', async () => {
  const { data, deps, bind } = fixture();
  const proof = await bind();
  for (const overrides of [{ connecting: true }, { destroyed: true }, { remotePort: 8181 }, { localAddress: v4 }, { remoteAddress: v4 }]) {
    await assert.rejects(proof.verifySocket(socket(v6, overrides)), /connected socket does not match/);
  }
  for (const rows of [[], [established(v6, 55)], [established(v4)], [established(), established()], [{ ...established(), RemotePort: localPort + 1 }], [{ ...established(), LocalPort: localPort, RemotePort: port }], [{ ...established(), RemoteAddress: v4 }]]) {
    data.sockets = rows;
    await assert.rejects(proof.verifySocket(socket()), /established Unity socket owner/);
  }
  const connecting = socket();
  const read = deps.tcpRows;
  const lateProof = await pinEditor(root, { port }, { ...deps, tcpRows: query => {
    if (query.remotePort) { connecting.destroyed = true; return [established()]; }
    return read(query);
  } });
  await assert.rejects(lateProof.verifySocket(connecting), /closed or changed/);
});

test('sanitizes OS errors rather than leaking process or shell arguments', async () => {
  const { deps, bind } = fixture();
  const fail = async () => { throw Error(secret); };
  deps.tcpRows = fail;
  await assert.rejects(bind(), error => error.message === 'Windows TCP ownership could not be verified.' && !error.cause);
  deps.processes = fail;
  await assert.rejects(bind(), error => error.message === 'Windows editor process inventory could not be verified.' && !error.cause);
});
