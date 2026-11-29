import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { connectionConfig } from './connection.mjs';
import { pinEditor } from './editor-identity.mjs';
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

export function createSessionBindings(ctx, config, deps = {}) {
  const entries = new Map(), listeners = new Set(), revisions = new WeakMap();
  let stopped = false;
  const live = agent => !stopped && agent?.session && ctx.agents.get(agent.session.id) === agent;
  const entryOf = agent => {
    const entry = live(agent) ? entries.get(agent.session) : undefined;
    return entry?.agent === agent ? entry : undefined;
  };
  function announce(agent) {
    for (const listener of listeners) {
      try { listener(agent); } catch { ctx.logger.warn('Unity could not refresh session tool visibility.'); }
    }
  }
  function clean(entry) {
    if (entry.cleaning) return entry.cleaning;
    entry.abort.abort();
    entry.tunnel?.close();
    return entry.cleaning = Promise.resolve().then(() => entry.bridge?.dispose()).catch(() => {
      ctx.logger.warn('Unity could not confirm private MCP shutdown.');
    });
  }
  const current = entry => live(entry.agent) && entries.get(entry.agent.session) === entry;
  function lost(entry) {
    if (!current(entry) || !['binding', 'connected'].includes(entry.status)) return;
    const wasConnected = entry.status === 'connected';
    entry.status = 'disconnected';
    entry.tools = noTools;
    if (wasConnected) announce(entry.agent);
    void clean(entry);
  }
  function describe(agent) {
    const entry = entryOf(agent);
    return entry ? { status: entry.status, projectPath: entry.projectPath, ...(entry.pid ? { pid: entry.pid } : {}) } : { status: 'unbound' };
  }
  async function connect(entry, signal, timeoutMs) {
    const { projectPath, agent } = entry;
    const timer = AbortSignal.timeout(timeoutMs ?? 30000);
    const budget = AbortSignal.any([timer, entry.abort.signal, ...(signal ? [signal] : [])]);
    const check = () => { budget.throwIfAborted(); if (!current(entry)) throw Error('Unity binding is no longer current.'); };
    let abort;
    try {
      check();
      const aborted = new Promise((_, reject) => {
        abort = () => reject(budget.reason);
        budget.addEventListener('abort', abort, { once: true });
      });
      const within = work => Promise.race([Promise.resolve().then(() => { check(); return work(); }), aborted]);
      const { host, port, launch } = await within(() => (deps.resolve ?? resolveBinding)(projectPath, config));
      const editor = await within(() => (deps.pin ?? pinEditor)(projectPath, { host, port }));
      entry.pid = editor.pid;
      const tunnel = await within(async () => {
        const opened = await (deps.tunnel ?? oneShotTunnel)(editor, () => lost(entry), budget);
        if (budget.aborted || !current(entry)) { opened.close(); check(); }
        return entry.tunnel = opened;
      });
      check();
      const bridge = entry.bridge = (deps.bridge ?? startBridge)(ctx, { ...launch,
        env: { ...launch.env, UNITY_HOST: '127.0.0.1', UNITY_PORT: String(tunnel.port) }
      }, raw => {
        if (!current(entry) || entry.abort.signal.aborted) return;
        entry.raw = raw;
        if (entry.status !== 'connected') return;
        if (raw && !raw.some(tool => tool.name === 'mcp__unity__get_scene_info')) { lost(entry); return; }
        try { entry.tools = raw ? createEngineTools(raw) : noTools; }
        catch { lost(entry); return; }
        announce(agent);
      });
      await Promise.race([bridge.ready, aborted]);
      check();
      const initial = entry.raw;
      const probe = initial?.find(tool => tool.name === 'mcp__unity__get_scene_info');
      if (!probe) throw Error('The engine scene probe is unavailable.');
      try {
        // Listing MCP tools alone only proves that the Node server started.
        await Promise.race([probe.execute({}, { agent, signal: budget }), aborted]);
      } catch { throw Error('The read-only Unity scene probe failed. Check the editor service and authentication.'); }
      check();
      if (entry.raw !== initial) throw Error('Unity MCP changed its tool inventory during verification. Bind again.');
      entry.tools = createEngineTools(initial);
      entry.status = 'connected';
      announce(agent);
      return describe(agent);
    } catch (error) {
      if (current(entry) && entry.status !== 'unbinding') lost(entry);
      await clean(entry);
      if (timer.aborted) throw Error('Unity binding timed out. Verify the editor and bind again.');
      if (signal?.aborted || !current(entry) || entry.status === 'unbinding') throw Error('Unity binding was canceled.');
      throw error;
    } finally {
      if (abort) budget.removeEventListener('abort', abort);
    }
  }
  async function bind(agent, input, signal) {
    if (!live(agent)) throw Error('Unity binding requires the current live agent.');
    const revision = revisions.get(agent);
    const root = await (deps.root ?? projectRoot)(input.projectPath);
    signal?.throwIfAborted();
    if (!live(agent) || revisions.get(agent) !== revision) throw Error('Unity binding was canceled.');
    const former = entries.get(agent.session);
    const previous = entryOf(agent);
    const released = former && !previous ? release(former.agent) : undefined;
    if (previous) {
      if (previous.status === 'unbinding') throw Error('Unity is unbinding. Wait before binding again.');
      if (projectKey(previous.projectPath) !== projectKey(root)) throw Error('This session already has a different Unity target. Unbind before switching.');
      if (previous.status === 'connected') return describe(agent);
      if (previous.status === 'binding') throw Error('Unity binding is already in progress. Check list before retrying.');
    }
    const entry = { agent, status: 'binding', projectPath: root, abort: new AbortController(), tools: noTools };
    entries.set(agent.session, entry);
    entry.pending = Promise.all([previous?.pending?.catch(() => {}), previous?.cleaning, released])
      .then(() => connect(entry, signal, input.timeoutMs));
    return entry.pending;
  }
  async function unbind(agent) {
    if (!live(agent)) throw Error('Unity unbinding requires the current live agent.');
    revisions.set(agent, (revisions.get(agent) ?? 0) + 1);
    const entry = entryOf(agent);
    if (entry) {
      entry.status = 'unbinding';
      entry.tools = noTools;
      announce(agent);
      await clean(entry);
      await entry.pending?.catch(() => {});
      if (current(entry)) entries.delete(agent.session);
    }
    return describe(agent);
  }
  function release(agent) {
    revisions.set(agent, (revisions.get(agent) ?? 0) + 1);
    const entry = entries.get(agent.session);
    if (entry?.agent !== agent) return;
    entries.delete(agent.session);
    entry.tools = noTools;
    return clean(entry).then(() => entry.pending?.catch(() => {}));
  }
  ctx.effect(() => async () => {
    stopped = true;
    listeners.clear();
    await Promise.all([...entries.values()].map(entry => release(entry.agent)));
  }, 'unity.session-bindings');
  return { bind, unbind, describe, release, tools: agent => entryOf(agent)?.tools ?? noTools,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
  };
}
