import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSessionBindings } from '../lib/session-bindings.mjs';

const rawName = 'mcp__unity__get_scene_info';
const raw = execute => ({ name: rawName, parameters: { type: 'object', properties: {} }, execute });

function harness(deps = {}, config = {}) {
  const agent = { session: { id: 'session' } };
  let dispose;
  const ctx = { agents: { get: id => id === agent.session.id ? agent : undefined }, effect: install => { dispose = install(); } };
  const manager = createSessionBindings(ctx, config, { root: async value => value, ...deps });
  return { manager, agent, dispose: () => dispose(), bind: (projectPath = 'target') => manager.bind(agent, { projectPath }) };
}

test('unbind during canonicalization prevents a delayed bind from starting', async () => {
  const root = Promise.withResolvers();
  let launches = 0;
  const h = harness({ root: () => root.promise, resolve: () => { launches++; } });
  const pending = h.bind();
  assert.deepEqual(await h.manager.unbind(h.agent), { status: 'unbound' });
  root.resolve('target');
  await assert.rejects(pending, /canceled/);
  assert.equal(launches, 0);
  await h.dispose();
});

test('unbind cancels an in-flight startup and late inventories cannot republish tools', async () => {
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  let closed = 0, disposed = 0, probes = 0;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 }),
    tunnel: async () => ({ port: 5555, close: () => { closed++; } }),
    bridge: (_, __, publish) => {
      started.resolve(publish);
      return { ready: ready.promise, dispose: () => { disposed++; } };
    }
  });
  const pending = assert.rejects(h.bind(), /canceled/);
  const publish = await started.promise;
  assert.equal(h.manager.describe(h.agent).status, 'binding');
  assert.deepEqual(await h.manager.unbind(h.agent), { status: 'unbound' });
  publish([raw(() => { probes++; })]);
  ready.resolve();
  await pending;
  assert.deepEqual(h.manager.tools(h.agent), []);
  assert.deepEqual([closed, disposed, probes], [1, 1, 0]);
  await h.dispose();
});

test('canceling socket setup closes a late tunnel without starting a private bridge', async () => {
  const started = Promise.withResolvers(), tunnel = Promise.withResolvers(), closed = Promise.withResolvers();
  let launches = 0;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 }),
    tunnel: async () => { started.resolve(); return tunnel.promise; },
    bridge: () => { launches++; }
  });
  const controller = new AbortController();
  try {
    const pending = assert.rejects(h.manager.bind(h.agent, { projectPath: 'target' }, controller.signal), /canceled/);
    await started.promise;
    controller.abort();
    await pending;
    tunnel.resolve({ port: 5555, close: closed.resolve });
    await closed.promise;
    assert.equal(launches, 0);
    assert.equal(h.manager.describe(h.agent).status, 'disconnected');
  } finally { await h.dispose(); }
});

test('MCP discovery alone does not expose editor tools after a failed scene probe', async () => {
  let ready = false, disposeCount = 0;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 }),
    tunnel: async () => ({ port: 5555, close() {} }),
    bridge: (_, __, publish) => {
      publish([raw(() => { if (!ready) throw Error('editor unavailable'); })]);
      return { ready: Promise.resolve(), dispose: () => { disposeCount++; } };
    }
  });
  try {
    await assert.rejects(h.bind(), /read-only Unity scene probe failed/);
    assert.equal(h.manager.describe(h.agent).status, 'disconnected');
    assert.deepEqual(h.manager.tools(h.agent), []);
    assert.equal(disposeCount, 1);
    ready = true;
    assert.equal((await h.bind()).status, 'connected');
  } finally { await h.dispose(); }
});

test('an explicit retry waits for old private MCP shutdown and verifies a new scene read', async () => {
  const disposed = Promise.withResolvers();
  let launches = 0, closes = 0, probes = 0, lose;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 }),
    tunnel: async (_, lost) => { lose = lost; return { port: 5555, close: () => { closes++; } }; },
    bridge: (_, __, publish) => {
      const id = ++launches;
      publish([raw(async () => { probes++; })]);
      return { ready: Promise.resolve(), dispose: () => id === 1 ? disposed.promise : undefined };
    }
  });
  await h.bind(); lose();
  assert.equal(h.manager.describe(h.agent).status, 'disconnected');
  await assert.rejects(h.bind('different'), /Unbind before switching/);
  const retry = h.bind();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches, 1);
  disposed.resolve();
  assert.equal((await retry).status, 'connected');
  await h.dispose();
  assert.deepEqual([launches, closes, probes], [2, 2, 2]);
});

test('only matching profile hints can override project MCP paths and endpoint', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'unity-bind-'));
  try {
    const local = path.join(temp, 'local'), other = path.join(temp, 'other');
    const server = path.join(local, 'Packages/com.gamelovers.mcp-unity/Server~/build/index.js');
    const override = path.join(other, 'server.js'), auth = path.join(other, 'local-token');
    await mkdir(path.dirname(server), { recursive: true });
    await mkdir(path.join(local, 'ProjectSettings')); await mkdir(other);
    await Promise.all([
      writeFile(server, ''), writeFile(override, ''),
      writeFile(path.join(local, 'ProjectSettings/McpUnitySettings.json'), '{"Host":"localhost","Port":"8990"}')
    ]);
    const localRoot = await realpath(local), otherRoot = await realpath(other);
    const launches = [];
    const h = harness({
      pin: async (_, endpoint) => { launches.push({ endpoint }); return { pid: 42 }; },
      tunnel: async () => ({ port: 9999, close() {} }),
      bridge: (_, config, publish) => {
        launches.at(-1).config = config;
        publish([raw(() => ({}))]);
        return { ready: Promise.resolve(), dispose() {} };
      }
    }, { projectPath: other, serverPath: override, host: '127.0.0.1', port: 8991, authTokenPath: auth });
    try {
      await h.bind(localRoot); await h.manager.unbind(h.agent); await h.bind(otherRoot);
      assert.deepEqual(launches.map(run => run.endpoint), [{ host: 'localhost', port: 8990 }, { host: '127.0.0.1', port: 8991 }]);
      assert.deepEqual(launches.map(({ config }) => config.env.MCP_UNITY_AUTH_TOKEN_PATH), [path.join(localRoot, 'Library/McpUnity/bridge-token'), auth]);
      assert.deepEqual(launches.map(({ config }) => config.args[0]), [path.join(localRoot, path.relative(local, server)), override]);
      assert.ok(launches.every(({ config }) => config.env.UNITY_HOST === '127.0.0.1' && config.env.UNITY_PORT === '9999'));
    } finally { await h.dispose(); }
  } finally { await rm(temp, { recursive: true, force: true }); }
});
