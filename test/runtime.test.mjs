import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Context, Service } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
import { createScope } from '@deepseek-ai/dsh-scope';
import { installLazyTools } from '../lib/lazy-tools.mjs';
import { createSessionBindings } from '../lib/session-bindings.mjs';
import { readPackagedSkills } from '../lib/packaged-skills.mjs';
import { apply } from '../index.mjs';

const directory = new URL('../skills/', import.meta.url);
const base = ['unity_load_tools', 'unity_project'];
const tool = (name, execute) => ({ name, execute, description: name, parameters: { type: 'object', properties: {} }, output: { schema: {}, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] } });
const valueOf = skill => ({ name: skill.name, content: skill.content, provider: 'runtime', resourceBase: skill.resourceBase });
const render = skill => `<skill_content name="unity">\n<skill_resources>\nBase directory for this skill: ${skill.resourceBase.path.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}\nResolve relative paths mentioned by this skill against the base directory before using them. Load referenced resources only as needed.\n</skill_resources>\n\n<skill_instructions>\n${skill.content}\n</skill_instructions>\n</skill_content>`;
function runtime() {
  const ctx = new Context(), agents = [], scopes = new Map();
  class Prompt extends Service { constructor(ctx) { super(ctx, 'systemPrompt'); } tools() { return () => {}; } }
  class Agents extends Service { constructor(ctx) { super(ctx, 'agents'); } list() { return agents; } get(id) { return agents.find(a => a.session.id === id); } }
  new Prompt(ctx); new ToolRuntime(ctx); new Agents(ctx); new SkillRegistry(ctx);
  let seq = 0, sessionId = 0;
  const add = async (parent, events = []) => {
    const agent = { session: { id: 'session-' + ++sessionId, events } };
    const scope = createScope(ctx, agent, parent ? { parent } : undefined);
    scopes.set(agent, scope); agents.push(agent); agent.ctx = scope.ctx;
    await ctx.serial('agent/created', { agent }); return agent;
  };
  const remove = async agent => {
    const scope = scopes.get(agent);
    if (!scope) return;
    scopes.delete(agent); agents.splice(agents.indexOf(agent), 1); await scope.dispose();
  };
  const catalog = async scope => (await ctx.skills.list({ scope })).map(s => s.name);
  const names = agent => ctx.tools.schemas(agent).map(t => t.name).filter(n => /^(?:unity_|mcp__unity__)/.test(n)).sort();
  const execute = (agent, name, args) => ctx.tools.execute({ callId: `call-${++seq}`, name, arguments: args, agent, signal: new AbortController().signal });
  const dispose = async () => { for (const agent of [...agents].reverse()) await remove(agent); };
  return { ctx, catalog, add, names, execute, remove, dispose };
}

test('offline plugin requires a same-agent packaged load; legacy eager config, copied text and fork history do not activate', async () => {
  const h = runtime(), a = await h.add(), b = await h.add();
  // Deliberately stale shared hints must not be resolved or used at startup.
  let startupReads = 0;
  const config = { get projectPath() { startupReads++; throw Error('Startup must not resolve profile hints.'); } };
  const owner = h.ctx.plugin(ctx => apply(ctx, config)); await owner;
  assert.equal(startupReads, 0);
  const skill = await h.ctx.skills.get('unity'); assert.ok(skill);
  let lookup = () => { throw Error('unavailable'); };
  const undo = h.ctx.tools.register(tool('skill', args => lookup(args.name)));
  const load = agent => h.execute(agent, 'skill', { name: 'unity' });
  const groups = (agent, names) => h.execute(agent, 'unity_load_tools', { groups: names });
  const event = { type: 'user/message', data: { source: { kind: 'skill-invocation', name: 'unity', form: 'instructions' }, content: [{ type: 'text', text: render(skill) }] } };
  try {
    assert.deepEqual(h.names(a), []); assert.deepEqual(h.names(b), []);
    assert.equal((await groups(a, ['setup'])).isError, true);
    assert.equal((await load(a)).isError, true);
    lookup = () => ({ ...valueOf(skill), provider: 'user-dsh' }); await load(a);
    assert.deepEqual(h.names(a), []);
    lookup = () => valueOf(skill); assert.equal((await load(a)).isError, false);
    assert.deepEqual(h.names(a), base); assert.deepEqual(h.names(b), []);
    const child = await h.add(a, [event]); assert.deepEqual(h.names(child), []);
    for (const args of [{}, { groups: [] }, { groups: ['capture', 'all'] }]) {
      assert.equal((await h.execute(a, 'unity_load_tools', args)).isError, true); assert.deepEqual(h.names(a), base);
    }
    const project = h.ctx.tools.get('unity_project', a);
    assert.equal((await groups(a, ['capture'])).isError, false);
    assert.deepEqual(h.names(a), [...base, 'unity_capture_window'].sort());
    assert.deepEqual(h.names(child), []); assert.equal((await groups(child, ['setup'])).isError, true);
    assert.throws(() => project.execute({ action: 'list' }, { agent: child }), /unavailable/);
    await groups(a, ['setup', 'capture']); assert.equal(h.ctx.tools.get('unity_project', a), project);
    assert.deepEqual(h.names(a), [...base, 'unity_capture_window', 'unity_configure_project', 'unity_install_codergamester'].sort());
    await h.ctx.serial('session/event', { id: child.session.id }, event);
    await h.ctx.serial('session/event', child.session, { ...event, data: { ...event.data, source: { kind: 'user' } } });
    assert.deepEqual(h.names(child), []);
    await h.ctx.serial('session/event', child.session, event);
    assert.deepEqual(h.names(child), base); assert.deepEqual(h.names(b), []);
    assert.equal((await groups(child, ['setup'])).isError, false);
    assert.ok(!h.names(child).includes('unity_capture_window'));
    await owner.dispose(); assert.deepEqual(await h.catalog(), []);
    for (const agent of [a, b, child]) assert.deepEqual(h.names(agent), []);
  } finally { await owner.dispose(); undo(); await h.dispose(); }
});

test('topic skills appear only in the loading agent, and exact registrations leave no residue', async () => {
  const h = runtime();
  const a = await h.add(), sibling = await h.add();
  const topic = 'unity-project-context';
  const foreign = { name: topic, source: 'runtime', description: 'Another plugin’s skill', content: 'Unrelated content.' };
  const undoForeign = h.ctx.skills.register(foreign);
  const install = 'unity-install-codergamester';
  const all = ['unity', 'unity-gameplay-and-assets', install, topic, 'unity-scene-and-code', 'unity-ui-and-input', 'unity-verification-and-recovery'];
  const undoSkill = h.ctx.tools.register(tool('skill', async ({ name }, { agent }) => {
    const selected = await h.ctx.skills.get(name, { scope: agent });
    if (!selected) throw Error('Skill not available');
    return valueOf(selected);
  }));
  try {
    for (let i = 0; i < 2; i++) {
      const owner = h.ctx.plugin(ctx => apply(ctx, {})); await owner;
      const loaded = await h.add();
      try {
        assert.deepEqual(await h.catalog(a), ['unity', topic]);
        assert.deepEqual(await h.catalog(loaded), ['unity', topic]);
        assert.equal((await h.execute(loaded, 'skill', { name: install })).isError, true);
        for (let repeat = 0; repeat < 2; repeat++) assert.equal((await h.execute(loaded, 'skill', { name: 'unity' })).isError, false);
        assert.deepEqual(await h.catalog(loaded), all);
        assert.equal((await h.execute(loaded, 'skill', { name: install })).isError, false);
        assert.deepEqual(h.names(loaded), base);
        assert.deepEqual(await h.catalog(), ['unity', topic]);
        assert.deepEqual(await h.catalog(sibling), ['unity', topic]);
        assert.notEqual((await h.ctx.skills.get(topic, { scope: loaded })).content, foreign.content);
        // AgentLoop roots fork scopes at the loop context, not the source Agent.
        const skill = await h.ctx.skills.get('unity');
        const event = { type: 'user/message', data: { source: { kind: 'skill-invocation', name: 'unity', form: 'instructions' }, content: [{ type: 'text', text: render(skill) }] } };
        const fork = await h.add(undefined, [event]);
        assert.deepEqual(await h.catalog(fork), ['unity', topic]);
        await h.ctx.serial('session/event', fork.session, event);
        assert.deepEqual(await h.catalog(fork), all);
        await h.remove(loaded);
        assert.deepEqual(await h.catalog(loaded), ['unity', topic]);
        assert.deepEqual(await h.catalog(fork), all);
        await owner.dispose();
        assert.deepEqual(await h.catalog(fork), [topic]);
        assert.equal((await h.ctx.skills.get(topic, { scope: fork })).content, foreign.content);
        await h.remove(fork);
      } finally { await owner.dispose(); }
    }
  } finally { undoSkill(); undoForeign(); await h.dispose(); }
});

test('bind reports a missing CoderGamester package as a read-only tool error', async () => {
  const h = runtime(), agent = await h.add();
  const root = await mkdtemp(path.join(os.tmpdir(), 'unity-bind-missing-'));
  const manifest = path.join(root, 'Packages/manifest.json');
  const owner = h.ctx.plugin(ctx => apply(ctx, {})); await owner;
  const undoSkill = h.ctx.tools.register(tool('skill', async ({ name }, { agent }) => valueOf(await h.ctx.skills.get(name, { scope: agent }))));
  try {
    for (const dir of ['Assets', 'Packages', 'ProjectSettings']) await mkdir(path.join(root, dir));
    await writeFile(manifest, '{"dependencies":{}}');
    assert.equal((await h.execute(agent, 'skill', { name: 'unity' })).isError, false);
    assert.ok((await h.catalog(agent)).includes('unity-install-codergamester'));
    const bind = () => h.execute(agent, 'unity_project', { action: 'bind', projectPath: root });
    const missing = await bind();
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /\bcodergamester_missing\b/);
    const loaded = await h.execute(agent, 'unity_load_tools', { groups: ['editor'] });
    assert.deepEqual(loaded.value.binding, { status: 'disconnected', projectPath: await realpath(root) });
    assert.deepEqual(h.names(agent), base);
    assert.deepEqual((await readdir(root)).sort(), ['Assets', 'Packages', 'ProjectSettings']);
    assert.deepEqual(await readdir(path.join(root, 'Packages')), ['manifest.json']);
    assert.deepEqual(await readdir(path.join(root, 'Assets')), []);
    assert.deepEqual(await readdir(path.join(root, 'ProjectSettings')), []);

    await writeFile(manifest, '{"dependencies":{"com.gamelovers.mcp-unity":"1.5.0"}}');
    const unbuilt = await bind();
    assert.equal(unbuilt.isError, true);
    assert.match(unbuilt.content[0].text, /Built CoderGamester server not found/);
    assert.doesNotMatch(unbuilt.content[0].text, /\bcodergamester_missing\b/);
  } finally {
    undoSkill(); await owner.dispose(); await h.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('editor groups keep registrations across a refresh and reconnect without exposing them to forks', async () => {
  const h = runtime(), a = await h.add(), b = await h.add(), [skill] = readPackagedSkills(directory);
  const raw = 'mcp__unity__get_scene_info';
  const launches = [];
  let bindings;
  const owner = h.ctx.plugin(ctx => {
    bindings = createSessionBindings(ctx, {}, {
      root: async value => value,
      resolve: async root => ({ launch: { cwd: root } }),
      pin: async () => ({ pid: 42, verify: async () => {} }),
      delay: async () => {},
      tunnel: async (_, lost) => { launches.push({ lost, closes: 0, disposals: 0 }); const run = launches.at(-1); return { port: 1234, close: () => { run.closes++; } }; },
      bridge: (_, config, publish) => {
        const run = launches.at(-1);
        run.publish = publish;
        publish([tool(raw, () => config.cwd)]);
        return { ready: Promise.resolve(), dispose: () => { run.disposals++; } };
      }
    });
    installLazyTools(ctx, { skill, bindings, project: tool('unity_project', () => 'project'), setup: [], capture: tool('unity_capture_window', () => 'capture') });
  }); await owner;
  const undoSkill = h.ctx.tools.register(tool('skill', () => valueOf(skill)));
  const unrelated = h.ctx.tools.register(tool('mcp__other__list', () => 'other'));
  const bind = (agent, projectPath) => bindings.bind(agent, { projectPath });
  try {
    assert.deepEqual(h.names(a), []); assert.deepEqual(h.names(b), []);
    for (const agent of [a, b]) await h.execute(agent, 'skill', { name: 'unity' });
    await h.execute(a, 'unity_load_tools', { groups: ['editor', 'setup'] });
    assert.deepEqual(h.names(a), base); assert.equal(launches.length, 0);
    const first = bind(a, 'A');
    await assert.rejects(bind(a, 'A'), /already in progress/);
    await assert.rejects(bind(a, 'B'), /Unbind before switching/);
    assert.equal((await first).status, 'connected');
    assert.deepEqual(await bind(a, 'A'), bindings.describe(a)); assert.equal(launches.length, 1);
    assert.deepEqual(h.names(a), [...base, 'unity_scene']); assert.deepEqual(h.names(b), base);
    assert.equal(h.ctx.tools.get(raw), undefined);
    assert.equal((await h.execute(a, 'unity_scene', { action: 'info' })).value, 'A');
    const prior = h.ctx.tools.get('unity_scene', a);
    const joined = await h.add(a); assert.deepEqual(h.names(joined), []);
    const fork = await h.add();
    await h.execute(fork, 'skill', { name: 'unity' });
    await h.execute(fork, 'unity_load_tools', { groups: ['editor'] });
    assert.deepEqual(h.names(fork), base); assert.equal(bindings.describe(fork).status, 'unbound');
    assert.throws(() => prior.execute({ action: 'info' }, { agent: fork }), /unavailable/);
    await bind(b, 'B'); assert.deepEqual(h.names(b), base);
    await h.execute(b, 'unity_load_tools', { groups: ['editor'] });
    assert.equal((await h.execute(b, 'unity_scene', { action: 'info' })).value, 'B');
    launches[0].publish(null);
    assert.equal(h.ctx.tools.get('unity_scene', a), prior);
    const unavailable = await h.execute(a, 'unity_scene', { action: 'info' });
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content[0].text, /temporarily unavailable.*not sent/);
    const running = Promise.withResolvers(), done = Promise.withResolvers();
    const sceneTool = (label, execute) => {
      const calls = new WeakSet();
      return { ...tool(raw, (_, exec) => { calls.add(exec); return execute(); }),
        projectContent: (exec, result) => calls.has(exec) && !result.isError ? [{ type: 'text', text: label }] : undefined };
    };
    launches[0].publish([sceneTool('old projection', () => { running.resolve(); return done.promise; })]);
    assert.equal(h.ctx.tools.get('unity_scene', a), prior);
    const inFlight = h.execute(a, 'unity_scene', { action: 'info' });
    await running.promise;
    launches[0].publish(null);
    launches[0].publish([sceneTool('new projection', () => 'refreshed')]);
    done.resolve('old result');
    const beforeSwap = await inFlight;
    assert.equal(beforeSwap.value, 'old result');
    assert.equal(beforeSwap.content[0].text, 'old projection');
    const afterSwap = await h.execute(a, 'unity_scene', { action: 'info' });
    assert.equal(afterSwap.value, 'refreshed');
    assert.equal(afterSwap.content[0].text, 'new projection');
    launches[0].lost();
    assert.deepEqual(h.names(a), [...base, 'unity_scene'], 'a transient disconnect must not unpublish the editor catalog');
    assert.equal(bindings.describe(a).status, 'reconnecting');
    assert.deepEqual(h.names(b), [...base, 'unity_scene']);
    assert.equal(launches.length, 2);
    await bind(a, 'A'); assert.equal(launches.length, 3);
    assert.equal(h.ctx.tools.get('unity_scene', a), prior);
    launches[0].publish([tool(raw, () => 'stale')]);
    assert.equal((await h.execute(a, 'unity_scene', { action: 'info' })).value, 'A');
    await bindings.unbind(a); assert.equal(bindings.describe(a).status, 'unbound');
    await bind(a, 'B'); await h.remove(a);
    assert.equal(bindings.describe(a).status, 'unbound');
    assert.deepEqual(h.names(a), []);
    await owner.dispose(); assert.deepEqual(h.names(b), []);
    assert.equal((await h.execute(joined, 'mcp__other__list', {})).value, 'other');
    assert.deepEqual(launches.map(run => run.disposals), [1, 1, 1, 1]);
    assert.deepEqual(launches.map(run => run.closes), [1, 1, 1, 1]);
  } finally { await owner.dispose(); unrelated(); undoSkill(); await h.dispose(); }
});
