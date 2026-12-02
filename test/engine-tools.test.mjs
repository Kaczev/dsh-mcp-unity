import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngineTools, normalizeEngineArgs } from '../lib/engine-tools.mjs';
const prefix = 'mcp__unity__';
const raw = (name, properties = {}, required = []) => ({ name: prefix + name, description: name, parameters: { type: 'object', properties, required, additionalProperties: false }, output: { schema: {}, render: () => [] }, execute: async (args, exec) => ({ content: [{ type: 'text', text: JSON.stringify({ name, args, marker: exec?.marker }) }] }) });
test('transform group maps actions without inventing unused arguments or dropping exec', async () => {
  const tools = createEngineTools([raw('move_gameobject', { instanceId: {}, objectPath: { type: 'string' }, position: {}, space: { type: 'string', enum: ['local', 'world'] }, relative: {} }, ['position']), raw('set_transform', { instanceId: {}, position: {} }), raw('get_scene_info')]);
  const transform = tools.find(t => t.name === 'unity_transform');
  const position = { x: 0, y: 2, z: 3 };
  const result = await transform.execute(Object.freeze({ action: 'translate', instanceId: 42, objectPath: '', space: '', position, relative: false }), { marker: 'forwarded' });
  assert.deepEqual(JSON.parse(result.content[0].text), { name: 'move_gameobject', args: { instanceId: 42, position, relative: false }, marker: 'forwarded' });
  const set = await transform.execute({ action: 'set', instanceId: 42, position, space: '' });
  assert.deepEqual(JSON.parse(set.content[0].text).args, { instanceId: 42, position });
  await assert.rejects(transform.execute({ action: 'set', instanceId: 42, position, space: 'local' }), /space is not valid/);
  await assert.rejects(transform.execute({ action: 'translate', instanceId: 42 }), /position is required/);
  await assert.rejects(transform.execute({ action: 'set', instanceId: 42, relative: true }), /relative is not valid/);
  assert.equal(tools.some(t => t.name === prefix + 'move_gameobject'), false);
});
test('target and dangerous defaults fail before any upstream mutation', () => {
  assert.throws(() => normalizeEngineArgs('delete_gameobject', {}), /exactly one/);
  assert.throws(() => normalizeEngineArgs('update_gameobject', { instanceId: 1, objectPath: 'A' }), /exactly one/);
  assert.throws(() => normalizeEngineArgs('update_gameobject', { instanceId: 1, gameObjectData: { layer: 32 } }), /0 to 31/);
  assert.throws(() => normalizeEngineArgs('reparent_gameobject', { instanceId: 1 }), /explicitly/);
  assert.throws(() => normalizeEngineArgs('reparent_gameobject', { instanceId: 1, newParent: null, worldPositionStays: false }), /AND scale/);
  assert.equal(normalizeEngineArgs('reparent_gameobject', { instanceId: 1, newParent: null }).worldPositionStays, true);
  assert.equal(normalizeEngineArgs('delete_gameobject', { objectPath: '/Root/Child' }).objectPath, 'Root/Child');
});
test('reparent accepts the live nullable schema without weakening parent checks', async () => {
  const tool = createEngineTools([raw('reparent_gameobject', {
    instanceId: { type: 'number' }, newParent: { type: ['string', 'null'] },
    newParentId: { type: ['number', 'null'] }, worldPositionStays: { type: 'boolean' },
  })])[0];
  const sent = async args => JSON.parse((await tool.execute({ instanceId: 1, ...args })).content[0].text).args;
  for (const parent of [{ newParent: 'Root' }, { newParent: null }, { newParentId: -2 }]) {
    assert.deepEqual(await sent(parent), { instanceId: 1, worldPositionStays: true, ...parent });
  }
  assert.deepEqual(await sent({ newParentId: null }), { instanceId: 1, newParent: null, worldPositionStays: true });
  for (const parent of [{}, { newParent: ' ' }, { newParent: 2 }, { newParentId: 1.5 }, { newParentId: 0 }, { newParentId: '2' }, { newParent: null, newParentId: 2 }, { newParent: null, worldPositionStays: false }]) {
    await assert.rejects(sent(parent));
  }
});
test('batch operations preserve exact correlation IDs and opaque parameters', async () => {
  const tool = createEngineTools([raw('batch_execute', { operations: {
    type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, id: { type: 'string' }, params: { type: 'object' } }, required: ['tool'] },
  } }, ['operations'])])[0];
  const args = { operations: [{ tool: 'update_component', id: '', params: { text: '' } }, { tool: 'get_scene_info' }] };
  assert.deepEqual(JSON.parse((await tool.execute(args)).content[0].text).args, args);
});
test('bounded read defaults preserve explicit detailed requests', () => {
  assert.deepEqual(normalizeEngineArgs('get_gameobject', { idOrName: '42' }), { idOrName: '42', maxDepth: 0, includeComponents: true, includeComponentProperties: false });
  assert.equal(normalizeEngineArgs('get_gameobject', { idOrName: '42', includeComponentProperties: true }).includeComponentProperties, true);
  assert.equal(normalizeEngineArgs('get_console_logs', {}).includeStackTrace, false);
  assert.throws(() => normalizeEngineArgs('modify_material', { materialPath: 'Packages/X.mat', properties: { _Metallic: 0 } }), /Assets/);
  assert.throws(() => normalizeEngineArgs('modify_material', { materialPath: 'Assets/X.mat', properties: { _MainTex: null } }), /cannot clear/);
});
test('adapter validates types and preserves output projection before upstream writes', async () => {
  const calls = [];
  const def = raw('move_gameobject', { instanceId: { type: 'number' }, position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'y', 'z'], additionalProperties: false }, relative: { type: 'boolean' } }, ['position']);
  def.execute = async args => { calls.push(args); return { content: [] }; };
  def.projectContent = (exec, value) => [{ type: 'text', text: exec.marker + value.marker }];
  const tool = createEngineTools([def])[0];
  await assert.rejects(tool.execute({ action: 'translate', instanceId: 1, position: { x: 1, y: 2, z: 3 }, relative: 'false' }), /boolean/);
  await assert.rejects(tool.execute({ action: 'translate', instanceId: 1, position: { x: 1, y: 2 } }), /z is required/);
  await assert.rejects(tool.execute({ action: 'translate', instanceId: 1, position: { x: Infinity, y: 2, z: 3 } }), /finite/);
  assert.equal(calls.length, 0);
  assert.deepEqual(tool.projectContent({ arguments: { action: 'translate' }, marker: 'a' }, { marker: 'b' }), [{ type: 'text', text: 'ab' }]);
});
test('Play action reaches upstream action rather than being consumed by grouping', async () => {
  const tool = createEngineTools([raw('get_play_mode_status'), raw('set_play_mode_status', { action: {} }, ['action'])])[0];
  assert.equal(tool.name, 'unity_play');
  assert.deepEqual(JSON.parse((await tool.execute({ action: 'pause' })).content[0].text).args, { action: 'pause' });
  assert.deepEqual(JSON.parse((await tool.execute({ action: 'status' })).content[0].text).args, {});
  assert.throws(() => tool.execute({ action: 'stop', typo: true }), /only action/);
});
test('verified Play and compilation are routed to the editor operation, including argument validation', async () => {
  const calls = [];
  const exec = { marker: 'exec' };
  const [play, compile, batch] = createEngineTools([
    raw('get_play_mode_status'), raw('set_play_mode_status', { action: {} }, ['action']),
    raw('recompile_scripts'), raw('batch_execute', { operations: { type: 'array' } }, ['operations'])
  ], async (action, input, context) => {
    assert.equal(context, exec);
    calls.push([action, input]);
    return { status: 'completed' };
  });
  assert.equal((await play.execute({ action: 'play' }, exec)).status, 'completed');
  assert.equal((await play.execute({ action: 'stop', timeoutMs: 2000 }, exec)).status, 'completed');
  assert.match((await play.execute({ action: 'pause' }, exec)).content[0].text, /set_play_mode_status/);
  assert.throws(() => play.execute({ action: 'status', timeoutMs: 2000 }, exec), /only action/);
  assert.equal((await compile.execute({ returnWithLogs: false, logsLimit: 0 }, exec)).status, 'completed');
  await assert.rejects(compile.execute({ logsLimit: 1.5 }, exec), /integer/);
  await assert.rejects(batch.execute({ operations: [{ tool: 'recompile_scripts' }] }, exec), /directly/);
  assert.deepEqual(calls, [
    ['play', { action: 'play' }], ['stop', { action: 'stop', timeoutMs: 2000 }],
    ['compile', { returnWithLogs: false, logsLimit: 0 }]
  ]);
});

test('Play preserves upstream rendering and content projection', () => {
  const status = raw('get_play_mode_status'), control = raw('set_play_mode_status', { action: {} });
  status.output.render = args => ({ status: args });
  control.output.render = args => ({ control: args });
  const exec = { arguments: { action: 'pause' } }, value = {};
  control.projectContent = (actualExec, actualValue) => { assert.equal(actualExec, exec); assert.equal(actualValue, value); return ['projected']; };
  const tool = createEngineTools([status, control])[0];
  assert.deepEqual(tool.output.render({ action: 'status' }, value), { status: {} });
  assert.deepEqual(tool.output.render({ action: 'pause' }, value), { control: { action: 'pause' } });
  assert.deepEqual(tool.projectContent(exec, value), ['projected']);
});
