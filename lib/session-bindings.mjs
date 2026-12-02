import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { connectionConfig } from './connection.mjs';
import { pinEditor } from './editor-identity.mjs';
import { createEditorOperations } from './editor-operations.mjs';
import { createEngineTools } from './engine-tools.mjs';
import { oneShotTunnel } from './one-shot-tunnel.mjs';
import { startBridge } from './private-bridge.mjs';
import { projectRoot } from './project-lifecycle.mjs';

const noTools = Object.freeze([]);
const projectKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

async function resolveBinding(projectPath, config) {
  const hint = path.isAbsolute(config.projectPath ?? '') ? await realpath(config.projectPath).catch(() => '') : '';
  const matching = hint && projectKey(hint) === projectKey(projectPath);
  const text = await readFile(path.join(projectPath, 'ProjectSettings/McpUnitySettings.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}';
    throw Error('The project MCP settings could not be read.');
  });
  let settings;
  try { settings = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw Error('The project MCP settings are not valid JSON.'); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('Invalid project MCP settings.');
  const host = (matching && config.host) || (settings.Host ?? 'localhost');
  let port = (matching && config.port) || (settings.Port ?? 8090);
  if (typeof host !== 'string') throw Error('The project MCP host must be a loopback address.');
  if (typeof port === 'string' && /^\d+$/.test(port.trim())) port = Number(port.trim());
  const launch = await connectionConfig({
    projectPath, serverPath: matching ? config.serverPath : '',
    authTokenPath: matching ? config.authTokenPath : '', toolCallTimeoutMs: config.toolCallTimeoutMs
  });
  // Select project-local authentication even when an unrelated parent environment exists.
  launch.env.MCP_UNITY_AUTH_TOKEN_PATH ??= path.join(projectPath, 'Library/McpUnity/bridge-token');
  return { host: host.trim(), port, launch };
}

// Keep the reconnect budget separate from individual startup attempts. No calls
// are queued or replayed, including the call that might have closed the socket.
const reconnectTimeoutMs = 60_000;
const retryAttemptMs = 20_000;

async function within(signal, work) {
  signal.throwIfAborted();
  let abort;
  try {
    const canceled = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    const running = Promise.resolve().then(() => { signal.throwIfAborted(); return work(); });
    return await Promise.race([running, canceled]);
  } finally { signal.removeEventListener('abort', abort); }
}

export function createSessionBindings(ctx, config, deps = {}) {
  const entries = new Map(), listeners = new Set(), revisions = new WeakMap();
  let stopped = false;
  const operations = deps.operations ?? createEditorOperations();
  const live = agent => !stopped && agent?.session && ctx.agents.get(agent.session.id) === agent;
  const entryOf = agent => {
    const entry = live(agent) ? entries.get(agent.session) : undefined;
    return entry?.agent === agent ? entry : undefined;
  };
  const current = entry => entryOf(entry.agent) === entry;
  function announce(agent) {
    for (const listener of listeners) {
      try { listener(agent); } catch { ctx.logger.warn('Unity could not refresh session tool visibility.'); }
    }
  }
  function setTools(entry, definitions) {
    const slots = new Map();
    for (const definition of definitions) {
      const { name, execute, projectContent, output, ...schema } = definition;
      const shape = { ...schema, output: output.schema };
      const prior = entry.slots.get(name);
      if (prior && isDeepStrictEqual(prior.shape, shape)) {
        prior.definition = definition;
        slots.set(name, prior);
        continue;
      }
      const executed = new WeakMap();
      const slot = { shape, definition, tool: {
        name, ...schema,
        output: { ...output, render: (args, value) => slot.definition.output.render(args, value) },
        async execute(args, exec) {
          if (entryOf(exec?.agent) !== entry || entry.slots.get(name) !== slot) throw Error('Unity tool is unavailable for this agent or binding.');
          if (entry.status === 'reconnecting') throw Error('Unity editor is reconnecting. This call was not sent. Check unity_project list.');
          if (entry.status !== 'connected' || !entry.attempt?.raw || entry.attempt.abort.signal.aborted) throw Error('Unity editor tools are temporarily unavailable. This call was not sent. Check unity_project list.');
          const active = slot.definition;
          // DSH projects content after execution; a refresh may have swapped the
          // executor by then. Use the projector that handled this particular call.
          if (active.projectContent) executed.set(exec, active.projectContent.bind(active));
          return active.execute(args, exec);
        },
        projectContent(exec, result) {
          const project = executed.get(exec);
          executed.delete(exec);
          return project?.(exec, result);
        },
      } };
      slots.set(name, slot);
    }
    const changed = slots.size !== entry.slots.size || [...slots].some(([name, slot]) => entry.slots.get(name) !== slot);
    entry.slots = slots;
    if (changed) {
      entry.tools = [...slots.values()].map(slot => slot.tool);
      announce(entry.agent);
    }
  }
  function cleanAttempt(attempt) {
    if (!attempt) return;
    if (attempt.cleaning) return attempt.cleaning;
    attempt.cleaning = Promise.resolve().then(() => attempt.bridge?.dispose()).catch(() => {
      ctx.logger.warn('Unity could not confirm private MCP shutdown.');
    });
    attempt.abort.abort();
    attempt.tunnel?.close();
    attempt.raw = null;
    return attempt.cleaning;
  }
  function describe(agent) {
    const entry = entryOf(agent);
    return entry ? { status: entry.status, projectPath: entry.projectPath, ...(entry.pid ? { pid: entry.pid } : {}) } : { status: 'unbound' };
  }
  const sceneProbe = raw => raw?.find(tool => tool.name === 'mcp__unity__get_scene_info');
  function definitions(entry, raw, editor) {
    return createEngineTools(raw, async (action, input, exec) => {
      const signal = AbortSignal.any([entry.abort.signal, ...(exec.signal ? [exec.signal] : [])]);
      const started = Date.now();
      const result = await operations.start({ agent: entry.agent, projectPath: entry.projectPath, editor, signal,
        beforeInstall: async () => {
          signal.throwIfAborted();
          if (!current(entry) || entry.status !== 'connected') throw Error('Unity is disconnected. Bind the editor before installing the operation helper.');
          const read = entry.attempt.raw?.find(tool => tool.name === 'mcp__unity__get_play_mode_status');
          const report = await read?.execute({}, { ...exec, signal });
          if (report?.isError || !report?.content?.some(part => part.type === 'text' && part.text === 'Edit mode')) {
            throw Error('Install the Editor helper in confirmed Edit Mode before running this operation.');
          }
        }
      }, action, input);
      if (result.status === 'completed' && current(entry) && entry.status === 'reconnecting') {
        const remaining = Math.max(1, (input.timeoutMs ?? 600_000) - (Date.now() - started));
        try { await within(AbortSignal.any([signal, AbortSignal.timeout(remaining)]), () => entry.pending); }
        catch { /* the verified editor result remains available */ }
      }
      return { ...result, bindingStatus: describe(entry.agent).status };
    });
  }
  async function connect(entry, signal, target) {
    const { projectPath, agent } = entry;
    const attempt = entry.attempt = { abort: new AbortController() };
    const budget = AbortSignal.any([signal, attempt.abort.signal]);
    const check = () => { budget.throwIfAborted(); if (!current(entry)) throw Error('Unity binding is no longer current.'); };
    const run = work => within(budget, async () => { check(); return work(); });
    function lost() {
      if (!current(entry) || entry.attempt !== attempt || attempt.abort.signal.aborted) return;
      if (entry.status === 'connected') {
        entry.status = 'reconnecting';
        entry.pending = recover(entry, { launch, editor });
      } else void cleanAttempt(attempt);
    }
    let launch, editor;
    try {
      if (target) {
        ({ launch, editor } = target);
        // This closes over the original PID, creation time, project and endpoint.
        await run(() => editor.verify());
      } else {
        const resolved = await run(() => (deps.resolve ?? resolveBinding)(projectPath, config));
        ({ launch } = resolved);
        editor = await run(() => (deps.pin ?? pinEditor)(projectPath, { host: resolved.host, port: resolved.port }));
        entry.pid = editor.pid;
      }
      const tunnel = await run(async () => {
        const opened = await (deps.tunnel ?? oneShotTunnel)(editor, lost, budget);
        if (budget.aborted || !current(entry)) { opened.close(); check(); }
        return attempt.tunnel = opened;
      });
      check();
      await run(() => {
        const bridge = attempt.bridge = (deps.bridge ?? startBridge)(ctx, { ...launch,
          env: { ...launch.env, UNITY_HOST: '127.0.0.1', UNITY_PORT: String(tunnel.port) }
        }, raw => {
          if (!current(entry) || entry.attempt !== attempt || attempt.abort.signal.aborted) return;
          attempt.raw = raw;
          // The private registry invalidates executors during a swap. Keep public
          // definitions stable until it publishes a complete batch.
          if (entry.status !== 'connected' || !raw) return;
          if (!sceneProbe(raw)) { lost(); return; }
          try { setTools(entry, definitions(entry, raw, editor)); }
          catch { lost(); }
        });
        return bridge.ready;
      });
      const initial = attempt.raw;
      const probe = sceneProbe(initial);
      if (!probe) throw Error('The engine scene probe is unavailable.');
      try {
        // Listing MCP tools alone only proves that the Node server started.
        await run(() => probe.execute({}, { agent, signal: budget }));
      } catch { throw Error('The read-only Unity scene probe failed. Check the editor service and authentication.'); }
      check();
      if (attempt.raw !== initial) throw Error('Unity MCP changed its tool inventory during verification. Bind again.');
      const tools = definitions(entry, initial, editor);
      entry.status = 'connected';
      setTools(entry, tools);
      return describe(agent);
    } catch (error) {
      void cleanAttempt(attempt);
      throw error;
    }
  }
  async function recover(entry, target) {
    const timer = AbortSignal.timeout(Math.max(deps.reconnectTimeoutMs ?? reconnectTimeoutMs,
      operations.recoveryBudget(entry.projectPath, target.editor)));
    const signal = AbortSignal.any([entry.abort.signal, timer]);
    try {
      for (let backoff = 500; ; backoff = Math.min(backoff * 2, 4000)) {
        const cleaning = cleanAttempt(entry.attempt);
        await within(signal, () => cleaning);
        await within(signal, () => (deps.delay ?? delay)(backoff, undefined, { signal }));
        if (!current(entry)) return;
        try {
          return await connect(entry, AbortSignal.any([signal, AbortSignal.timeout(deps.retryAttemptMs ?? retryAttemptMs)]), target);
        } catch { signal.throwIfAborted(); }
      }
    } catch {
      if (current(entry) && entry.status === 'reconnecting') {
        entry.status = 'disconnected';
        setTools(entry, noTools);
      }
    }
  }
  async function bind(agent, input, signal) {
    if (!live(agent)) throw Error('Unity binding requires the current live agent.');
    const revision = revisions.get(agent);
    const root = await (deps.root ?? projectRoot)(input.projectPath);
    signal?.throwIfAborted();
    const canceled = () => Error('Unity binding was canceled.');
    if (!live(agent) || revisions.get(agent) !== revision) throw canceled();
    const former = entries.get(agent.session);
    const previous = entryOf(agent);
    const released = former && !previous ? release(former.agent) : undefined;
    if (previous) {
      if (previous.status === 'unbinding') throw Error('Unity is unbinding. Wait before binding again.');
      if (projectKey(previous.projectPath) !== projectKey(root)) throw Error('This session already has a different Unity target. Unbind before switching.');
      if (previous.status === 'connected') return describe(agent);
      if (previous.status === 'binding') throw Error('Unity binding is already in progress. Check list before retrying.');
    }
    const timer = AbortSignal.timeout(input.timeoutMs ?? 30000);
    if (previous?.status === 'reconnecting') {
      const budget = AbortSignal.any([timer, previous.abort.signal, ...(signal ? [signal] : [])]);
      try {
        const restored = await within(budget, () => previous.pending);
        budget.throwIfAborted();
        if (!current(previous)) throw canceled();
        if (restored && previous.status === 'connected') return describe(agent);
        throw Error('Unity automatic reconnection did not succeed. Verify the editor and bind again.');
      } catch (error) {
        if (!current(previous) || previous.abort.signal.aborted || signal?.aborted) throw canceled();
        if (timer.aborted) throw Error('Unity is still reconnecting. Check unity_project list.');
        throw error;
      }
    }
    const entry = { agent, status: 'binding', projectPath: root, abort: new AbortController(), tools: noTools, slots: new Map() };
    // Preserve the shutdown barrier even if this request times out before it can
    // open a new socket. Another bind must still wait for the old bridge.
    entry.predecessor = Promise.all([previous?.predecessor, cleanAttempt(previous?.attempt), released]);
    entries.set(agent.session, entry);
    const budget = AbortSignal.any([timer, entry.abort.signal, ...(signal ? [signal] : [])]);
    entry.pending = (async () => {
      try {
        await within(budget, () => entry.predecessor);
        entry.predecessor = undefined;
        return await connect(entry, budget);
      } catch (error) {
        if (current(entry) && entry.status === 'binding') entry.status = 'disconnected';
        const cleaning = cleanAttempt(entry.attempt);
        try { await within(budget, () => cleaning); } catch { /* retained for the next bind or disposal */ }
        if (signal?.aborted || !current(entry) || entry.abort.signal.aborted) throw canceled();
        if (timer.aborted) throw Error('Unity binding timed out. Verify the editor and bind again.');
        throw error;
      }
    })();
    return entry.pending;
  }
  async function stop(entry) {
    entry.abort.abort();
    await Promise.all([entry.predecessor, cleanAttempt(entry.attempt), entry.pending?.catch(() => {})]);
  }
  async function unbind(agent) {
    if (!live(agent)) throw Error('Unity unbinding requires the current live agent.');
    revisions.set(agent, (revisions.get(agent) ?? 0) + 1);
    const entry = entryOf(agent);
    if (entry) {
      entry.status = 'unbinding';
      setTools(entry, noTools);
      await stop(entry);
      if (current(entry)) entries.delete(agent.session);
    }
    return describe(agent);
  }
  function release(agent) {
    revisions.set(agent, (revisions.get(agent) ?? 0) + 1);
    const entry = entries.get(agent.session);
    if (entry?.agent !== agent) return;
    entries.delete(agent.session);
    return stop(entry);
  }
  ctx.effect(() => async () => {
    stopped = true;
    listeners.clear();
    await Promise.all([...entries.values()].map(entry => release(entry.agent)));
  }, 'unity.session-bindings');
  return { bind, unbind, describe, release, waitOperation: (agent, ...args) => {
    if (!live(agent)) throw Error('Unity operation lookup requires the current live agent.');
    return operations.wait(agent, ...args);
  }, tools: agent => entryOf(agent)?.tools ?? noTools,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
  };
}
