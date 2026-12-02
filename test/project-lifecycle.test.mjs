import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureBridge, requestProject } from '../lib/project-lifecycle.mjs';
import { installCoderGamester } from '../lib/install-codergamester.mjs';
const expectedUpstream = 'https://github.com/CoderGamester/mcp-unity.git#d572dc88f1b982a0fdfc09cd14cfdfd760b658e8';
const previousUpstream = 'https://github.com/CoderGamester/mcp-unity.git#382a43a30f4dab4c7f02d770b4ec7d084813bbe4';
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-lifecycle-'));
  for (const dir of ['Assets', 'ProjectSettings', 'Packages']) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, 'Packages/manifest.json'), JSON.stringify({ dependencies: { other: '1.0' } }));
  return root;
}
test('offline installer uses the updated pin, preserves other packages and is repeatable', async () => {
  const root = await fixture();
  try {
    const deps = { platform: 'win32', processes: async () => [] };
    const result = await installCoderGamester({ projectPath: root }, deps);
    assert.equal(result.ready, false); assert.equal(result.enableStatus, 'pending_editor_start');
    assert.equal(result.dependency, expectedUpstream);
    const manifest = JSON.parse(await readFile(path.join(root, 'Packages/manifest.json')));
    assert.equal(manifest.dependencies.other, '1.0'); assert.equal(manifest.dependencies['com.gamelovers.mcp-unity'], expectedUpstream);
    assert.equal((await installCoderGamester({ projectPath: root }, deps)).dependencyAdded, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('installer does not replace the previous 1.5.0 pin or custom dependencies', async () => {
  const root = await fixture();
  try {
    const file = path.join(root, 'Packages/manifest.json');
    const deps = { platform: 'win32', processes: async () => [] };
    for (const revision of [previousUpstream, 'other-version']) {
      const before = JSON.stringify({ dependencies: { other: '1.0', 'com.gamelovers.mcp-unity': revision } });
      await writeFile(file, before);
      await assert.rejects(installCoderGamester({ projectPath: root }, deps), /Refusing to replace/);
      assert.equal(await readFile(file, 'utf8'), before);
    }
    assert.deepEqual(await readdir(path.join(root, 'Assets')), []);
    assert.deepEqual(await readdir(path.join(root, 'ProjectSettings')), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('installer waits before manifest edits and leaves dependencies unchanged on readiness failure', async () => {
  const root = await fixture();
  try {
    const file = path.join(root, 'Packages/manifest.json');
    const before = await readFile(file, 'utf8');
    const deps = { platform: 'win32', processes: async () => [{ ProcessId: 7, CommandLine: `Unity.exe -projectPath "${root}"` }], waitReady: async () => { assert.equal(await readFile(file, 'utf8'), before); throw Error('still loading'); } };
    await assert.rejects(installCoderGamester({ projectPath: root, timeoutMs: 1000 }, deps), /dependencies were not changed/);
    assert.equal(await readFile(file, 'utf8'), before);
    let checked = false;
    const result = await installCoderGamester({ projectPath: root }, { ...deps, waitReady: async () => { assert.equal(await readFile(file, 'utf8'), before); checked = true; }, request: async () => ({}) });
    assert.ok(checked); assert.equal(result.enableStatus, 'start_requested');
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('operation helper install requires its guard, and never overwrites a customized helper', async t => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = path.join(root, 'Assets/Editor/DshUnityMcp/ProjectBridge.cs');
  let checks = 0;
  await assert.rejects(ensureBridge(root, { beforeInstall: async () => { checks++; throw Error('Editor is not in Edit Mode'); } }), /not in Edit Mode/);
  await assert.rejects(readFile(helper), { code: 'ENOENT' });
  await ensureBridge(root, { beforeInstall: async () => { checks++; } });
  const source = await readFile(helper, 'utf8');
  await ensureBridge(root, { beforeInstall: async () => { checks++; } });
  assert.equal(checks, 2);
  await writeFile(helper, source + '\n// User change\n');
  await assert.rejects(ensureBridge(root), /Existing DSH bridge differs/);
  assert.equal(await readFile(helper, 'utf8'), source + '\n// User change\n');
});

test('lifecycle response identity, failure, success and confirmed exit', async () => {
  const root = await fixture();
  let running = true;
  const deps = { platform: 'win32', processes: async () => running ? [{ ProcessId: 7, CommandLine: `Unity.exe -projectPath "${root}"` }] : [] };
  async function respond(success, close = false) {
    const directory = path.join(root, 'Library/DshUnityMcp');
    for (let i = 0; i < 100; i++) {
      const file = (await readdir(directory).catch(() => [])).find(f => f.endsWith('.request.json'));
      if (file) {
        const request = JSON.parse(await readFile(path.join(directory, file)));
        await rm(path.join(directory, file));
        await writeFile(path.join(directory, request.id + '.response.json'), JSON.stringify({ id: request.id, pid: 7, success, message: 'Unnamed scene' }));
        if (close) running = false;
        return;
      }
      await delay(10);
    }
    throw Error('No request');
  }
  try {
    const failed = requestProject({ projectPath: root, timeoutMs: 2000 }, 'close', deps);
    await respond(false); await assert.rejects(failed, /Unnamed scene/); assert.ok(running);
    const ready = requestProject({ projectPath: root, timeoutMs: 2000 }, 'ready', deps);
    await respond(true); assert.equal((await ready).status, 'editor_ready');
    const save = requestProject({ projectPath: root, timeoutMs: 2000 }, 'save', deps);
    await respond(true); assert.equal((await save).status, 'saved');
    const close = requestProject({ projectPath: root, timeoutMs: 2000 }, 'close', deps);
    await respond(true, true); assert.equal((await close).status, 'closed');
  } finally { await rm(root, { recursive: true, force: true }); }
});
