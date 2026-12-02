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

test('automatic recovery waits for shutdown, retries a failed probe and never sends or replays editor calls', { timeout: 4000 }, async () => {
  const disposed = Promise.withResolvers(), probing = Promise.withResolvers(), ready = Promise.withResolvers();
  const runs = [], probes = [], edits = [], tunnels = [], backoffs = [];
  let pins = 0, verifications = 0, announcements = 0;
  const pinned = { pid: 42, verify: async () => { verifications++; } };
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => { pins++; return pinned; },
    delay: async ms => { backoffs.push(ms); },
    tunnel: async (editor, lost) => {
      assert.equal(editor, pinned);
      const tunnel = { lost, closes: 0, port: 5555, close: () => { tunnel.closes++; } };
      tunnels.push(tunnel);
      return tunnel;
    },
    bridge: (_, __, publish) => {
      const id = runs.length + 1;
      const run = { publish, disposals: 0 };
      runs.push(run);
      publish([
        raw(async () => {
          probes.push(id);
          if (id === 2) throw Error('editor still reloading');
          if (id === 3) { probing.resolve(); await ready.promise; }
          return id;
        }),
        { ...raw(() => {
          edits.push(id);
          if (id === 1) { tunnels[0].lost(); throw Error('result unknown'); }
          return id;
        }), name: 'mcp__unity__mock_write', output: { schema: {}, render: () => [] } }
      ]);
      return { ready: Promise.resolve(), dispose() { run.disposals++; return id === 1 ? disposed.promise : undefined; } };
    }
  });
  const unsubscribe = h.manager.subscribe(() => { announcements++; });
  const exec = { agent: h.agent };
  try {
    await h.bind();
    const [scene, edit] = h.manager.tools(h.agent);
    await assert.rejects(edit.execute({}, exec), /result unknown/);
    assert.equal(h.manager.describe(h.agent).status, 'reconnecting');
    assert.deepEqual(h.manager.tools(h.agent), [scene, edit]);
    await assert.rejects(edit.execute({}, exec), /reconnecting.*not sent/);
    await assert.rejects(h.bind('different'), /Unbind before switching/);
    const canceled = new AbortController();
    const waiting = assert.rejects(h.manager.bind(h.agent, { projectPath: 'target' }, canceled.signal), /canceled/);
    await new Promise(resolve => setImmediate(resolve));
    canceled.abort(); await waiting;
    assert.equal(runs.length, 1, 'no private bridge starts before old shutdown completes');
    disposed.resolve();
    await probing.promise;
    assert.deepEqual(probes, [1, 2, 3]);
    assert.deepEqual(backoffs, [500, 1000]);
    runs[0].publish([]); runs[1].publish([]); tunnels[0].lost(); tunnels[1].lost();
    await assert.rejects(scene.execute({ action: 'info' }, exec), /reconnecting.*not sent/);
    const joined = h.bind();
    ready.resolve();
    assert.equal((await joined).status, 'connected');
    assert.equal(pins, 1);
    assert.equal(verifications, 2);
    assert.equal(h.manager.tools(h.agent)[1], edit);
    assert.deepEqual(edits, [1]);
    assert.equal(await edit.execute({}, exec), 3);
    assert.equal(announcements, 1);
  } finally {
    disposed.resolve(); ready.resolve(); unsubscribe(); await h.dispose();
  }
  assert.deepEqual(tunnels.map(run => run.closes), [1, 1, 1]);
  assert.deepEqual(runs.map(run => run.disposals), [1, 1, 1]);
});

test('confirmed Play waits for the same binding to recover without dispatching twice', { timeout: 4000 }, async () => {
  const proof = Promise.withResolvers(), probing = Promise.withResolvers();
  const editor = { pid: 42, verify: async () => {} };
  let lose, attempts = 0, dispatches = 0, settled = false;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => editor,
    delay: async () => {},
    tunnel: async (_, lost) => { lose = lost; return { port: 5555, close() {} }; },
    bridge: (_, __, publish) => {
      const recovering = ++attempts > 1;
      publish([
        raw(async () => { if (recovering) { probing.resolve(); await proof.promise; } }),
        ...['get_play_mode_status', 'set_play_mode_status'].map(name => ({
          ...raw(() => { throw Error('Play should use the editor operation'); }),
          name: 'mcp__unity__' + name,
          output: { schema: {}, render: () => [] }
        }))
      ]);
      return { ready: Promise.resolve(), dispose() {} };
    },
    operations: {
      recoveryBudget: () => 1000,
      async start(context, action) {
        assert.equal(context.editor, editor);
        assert.equal(action, 'play');
        dispatches++;
        lose();
        return { status: 'completed', isPlaying: true };
      }
    }
  });
  try {
    await h.bind();
    const before = h.manager.tools(h.agent);
    const play = before.find(tool => tool.name === 'unity_play');
    const result = play.execute({ action: 'play' }, { agent: h.agent }).finally(() => { settled = true; });
    await probing.promise;
    assert.equal(settled, false);
    assert.equal(h.manager.describe(h.agent).status, 'reconnecting');
    assert.equal(h.manager.tools(h.agent), before);
    proof.resolve();
    assert.deepEqual(await result, { status: 'completed', isPlaying: true, bindingStatus: 'connected' });
    assert.equal(dispatches, 1);
    assert.equal(h.manager.tools(h.agent), before);
  } finally { proof.resolve(); await h.dispose(); }
});

test('default recovery keeps tools through a late listener and bounds a stalled attempt', { timeout: 4000 }, async t => {
  let elapsed = 0;
  const deadlines = [];
  function advance(ms) {
    elapsed += ms;
    for (const { at, controller } of deadlines) {
      if (elapsed >= at && !controller.signal.aborted) controller.abort();
    }
  }
  let lose, sockets = 0, announcements = 0;
  const verifications = [];
  const editor = { pid: 42, async verify() {
    verifications.push(elapsed);
    if (verifications.length === 1) {
      advance(20000);
      return new Promise(() => {});
    }
    if (elapsed < 38000) {
      advance(3000);
      throw Error('no listener');
    }
    advance(4000);
  } };
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => editor,
    delay: async ms => advance(ms),
    tunnel: async (pinned, lost) => {
      assert.equal(pinned, editor);
      lose = lost;
      if (++sockets > 1) advance(8000);
      return { port: 5555, close() {} };
    },
    bridge: (_, __, publish) => {
      publish([raw(() => { if (sockets > 1) advance(1000); return sockets; })]);
      return { ready: Promise.resolve(), dispose() {} };
    }
  });
  h.manager.subscribe(() => { announcements++; });
  try {
    const connected = await h.bind();
    const before = h.manager.tools(h.agent);
    t.mock.method(AbortSignal, 'timeout', ms => {
      const controller = new AbortController();
      deadlines.push({ at: elapsed + ms, controller });
      return controller.signal;
    });
    lose();
    assert.equal(h.manager.describe(h.agent).status, 'reconnecting');
    assert.equal(h.manager.tools(h.agent), before);
    const joined = h.manager.bind(h.agent, { projectPath: 'target', timeoutMs: 90000 });
    assert.deepEqual(await joined, connected);
    assert.deepEqual(verifications, [500, 21500, 26500, 33500, 40500]);
    assert.equal(sockets, 2);
    assert.equal(elapsed, 53500);
    assert.equal(h.manager.tools(h.agent), before);
    assert.equal(announcements, 1);
  } finally { await h.dispose(); }
});

test('a full inventory swap preserves unchanged tools and invalidates changed and removed tools', async () => {
  let update, announcements = 0;
  const make = (name, version, shape = {}) => ({
    ...raw(() => version), name: `mcp__unity__${name}`, description: name,
    output: { schema: {}, render: () => [] }, ...shape
  });
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 }),
    tunnel: async () => ({ port: 5555, close() {} }),
    bridge: (_, __, publish) => {
      update = publish;
      publish([raw(() => 1), make('changed', 1), make('output', 1), make('removed', 1)]);
      return { ready: Promise.resolve(), dispose() {} };
    }
  });
  h.manager.subscribe(() => { announcements++; });
  try {
    await h.bind();
    const before = h.manager.tools(h.agent);
    const [scene, changed, output, removed] = before;
    const exec = { agent: h.agent };
    update(null);
    assert.equal(h.manager.tools(h.agent), before);
    assert.equal(announcements, 1);
    await assert.rejects(scene.execute({ action: 'info' }, exec), /temporarily unavailable.*not sent/);
    update([raw(() => 2), make('changed', 2, { parameters: { type: 'object', properties: { x: { type: 'number' } } } }),
      make('output', 2, { output: { schema: { type: 'number' }, render: () => [] } }), make('added', 2)]);
    const after = h.manager.tools(h.agent);
    assert.deepEqual(after.map(t => t.name), ['unity_scene', 'mcp__unity__changed', 'mcp__unity__output', 'mcp__unity__added']);
    assert.equal(after[0], scene);
    assert.notEqual(after[1], changed);
    assert.notEqual(after[2], output);
    for (const stale of [changed, output, removed]) await assert.rejects(stale.execute({}, exec), /unavailable/);
    assert.equal(await scene.execute({ action: 'info' }, exec), 2);
    assert.equal(await after[1].execute({ x: 3 }, exec), 2);
    assert.equal(announcements, 2);
  } finally { await h.dispose(); }
});

test('a replacement editor is never accepted by automatic recovery, but can be explicitly bound after expiry', { timeout: 4000 }, async () => {
  let pins = 0, verifications = 0, sockets = 0, lose;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42 + pins++, verify: async () => { verifications++; throw Error('editor instance changed'); } }),
    tunnel: async (_, lost) => { lose = lost; sockets++; return { port: 5555, close() {} }; },
    bridge: (_, __, publish) => { publish([raw(() => sockets)]); return { ready: Promise.resolve(), dispose() {} }; },
    reconnectTimeoutMs: 100,
    delay: calls => calls === 500 ? Promise.resolve() : new Promise(() => {})
  });
  const expired = Promise.withResolvers();
  h.manager.subscribe(() => { if (h.manager.describe(h.agent).status === 'disconnected') expired.resolve(); });
  try {
    const initial = await h.bind();
    const [stale] = h.manager.tools(h.agent);
    lose(); await expired.promise;
    assert.deepEqual(h.manager.describe(h.agent), { ...initial, status: 'disconnected' });
    assert.deepEqual(h.manager.tools(h.agent), []);
    assert.deepEqual([pins, verifications, sockets], [1, 1, 1]);
    assert.deepEqual(await h.bind(), { status: 'connected', projectPath: 'target', pid: 43 });
    await assert.rejects(stale.execute({ action: 'info' }, { agent: h.agent }), /unavailable/);
  } finally { await h.dispose(); }
});

test('manual bind deadlines do not discard an old bridge shutdown barrier', { timeout: 4000 }, async () => {
  const stopped = Promise.withResolvers();
  let launches = 0, lose;
  const h = harness({
    resolve: async () => ({ launch: {} }),
    pin: async () => ({ pid: 42, verify: async () => {} }),
    tunnel: async (_, lost) => { lose = lost; launches++; return { port: 5555, close() {} }; },
    bridge: (_, __, publish) => {
      const id = launches;
      publish([raw(() => id)]);
      return { ready: Promise.resolve(), dispose: () => id === 1 ? stopped.promise : undefined };
    },
    reconnectTimeoutMs: 50
  });
  const expired = Promise.withResolvers();
  h.manager.subscribe(() => { if (h.manager.describe(h.agent).status === 'disconnected') expired.resolve(); });
  try {
    await h.bind(); lose(); await expired.promise;
    const shortBind = () => h.manager.bind(h.agent, { projectPath: 'target', timeoutMs: 25 });
    await assert.rejects(shortBind(), /binding timed out/);
    await assert.rejects(shortBind(), /binding timed out/);
    assert.equal(launches, 1);
    const retry = h.bind();
    stopped.resolve();
    assert.equal((await retry).status, 'connected');
    assert.equal(launches, 2);
  } finally { stopped.resolve(); await h.dispose(); }
});

for (const shutdown of ['unbind', 'dispose']) {
  test(`${shutdown} cancels recovery and rejects a late inventory and probe`, { timeout: 4000 }, async () => {
    const probing = Promise.withResolvers(), probe = Promise.withResolvers();
    let tunnels = 0, closes = 0, disposals = 0, lose, latePublish;
    const h = harness({
      resolve: async () => ({ launch: {} }),
      pin: async () => ({ pid: 42, verify: async () => {} }),
      delay: async () => {},
      tunnel: async (_, lost) => { lose = lost; tunnels++; return { port: 5555, close: () => { closes++; } }; },
      bridge: (_, __, publish) => {
        latePublish = publish;
        publish([raw(() => { if (tunnels === 2) { probing.resolve(); return probe.promise; } })]);
        return { ready: Promise.resolve(), dispose: () => { disposals++; } };
      }
    });
    try {
      await h.bind();
      const [stale] = h.manager.tools(h.agent);
      lose(); await probing.promise;
      const joined = assert.rejects(h.bind(), /canceled/);
      await (shutdown === 'dispose' ? h.dispose() : h.manager.unbind(h.agent));
      await joined;
      latePublish([raw(() => 3)]); lose(); probe.resolve();
      assert.deepEqual(h.manager.describe(h.agent), { status: 'unbound' });
      assert.deepEqual(h.manager.tools(h.agent), []);
      await assert.rejects(stale.execute({ action: 'info' }, { agent: h.agent }), /unavailable/);
      assert.deepEqual([tunnels, closes, disposals], [2, 2, 2]);
    } finally { probe.resolve(); await h.dispose(); }
  });
}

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
