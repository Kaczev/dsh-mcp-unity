import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEditorOperations } from '../lib/editor-operations.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-operation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'Library/DshUnityMcp');
  const agent = { session: {} };
  const editor = { pid: 42, creationDate: '638000000000000000', async verifyInstance() {} };
  let now = 0, tick = async () => {};
  const operations = createEditorOperations({ now: () => now, install: async () => {}, async delay(ms) {
    now += ms;
    await tick();
  } });
  const file = (id, suffix) => path.join(dir, `${id}.${suffix}.json`);
  const requests = async () => (await readdir(dir)).filter(name => name.endsWith('.operation.json'));
  async function claim() {
    const entries = await requests();
    assert.equal(entries.length, 1);
    const request = JSON.parse(await readFile(path.join(dir, entries[0]), 'utf8'));
    assert.equal(request.pid, editor.pid);
    assert.equal(request.creationDate, editor.creationDate);
    await rename(file(request.id, 'operation'), file(request.id, 'claimed'));
    return request;
  }
  async function publish(request, suffix, value) {
    const { id, pid, action } = request;
    await writeFile(file(id, suffix), JSON.stringify({ id, pid, action, ...value }));
  }
  return { operations, agent, editor, file, claim, publish, requests, onTick: handler => { tick = handler; },
    start: (action, input = {}) => operations.start({ agent, editor, projectPath: root }, action, input) };
}

const playing = { status: 'completed', success: true, message: 'Entered Play Mode', isPlaying: true, isPaused: false };

test('one Play request waits through progress and preserves the reply until the editor releases its claim', async t => {
  const h = await fixture(t);
  let request, checks = 0;
  h.onTick(async () => {
    if (++checks === 1) {
      request = await h.claim();
      assert.equal(request.expires, 600_000);
      await h.publish(request, 'progress', { status: 'switching', message: 'Switching' });
    } else {
      assert.deepEqual(await h.requests(), []);
      await h.publish(request, 'response', playing);
    }
  });
  const result = await h.start('play');
  assert.equal(checks, 2);
  assert.equal(result.status, 'completed');
  assert.equal(result.operationId, request.id);
  assert.equal(JSON.parse(await readFile(h.file(request.id, 'response'), 'utf8')).status, 'completed');
  assert.deepEqual(await h.operations.wait(h.agent, request.id, 1000), result);
});

test('claimed timeouts and invalid evidence preserve the operation ID for a read-only follow-up', async t => {
  const h = await fixture(t);
  let request;
  h.onTick(async () => {
    if (request) return;
    request = await h.claim();
    await h.publish(request, 'progress', { status: 'switching', message: 'Switching' });
    await h.publish(request, 'response', { ...playing, isPlaying: false });
  });
  const result = await h.start('play', { timeoutMs: 1000 });
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.operationId, request.id);
  assert.match(result.message, /evidence could not be verified/);
  await assert.rejects(h.start('play'), /previous Unity operation has no confirmed outcome/);
  await assert.rejects(h.operations.wait({ session: {} }, request.id, 1000), /this session/);
  await h.publish(request, 'response', playing);
  assert.equal((await h.operations.wait(h.agent, request.id, 1000)).status, 'completed');
  assert.deepEqual(await h.requests(), []);
});

test('unclaimed request is withdrawn at the deadline and can never be accepted later', async t => {
  const h = await fixture(t);
  const result = await h.start('stop', { timeoutMs: 1000 });
  assert.equal(result.status, 'not_started');
  assert.deepEqual(await h.requests(), []);
  assert.deepEqual(await h.operations.wait(h.agent, result.operationId, 1000), result);
});

test('compilation errors and counts survive suppressed diagnostics and are not reported as success', async t => {
  const h = await fixture(t);
  let request;
  h.onTick(async () => {
    request = await h.claim();
    assert.equal(request.action, 'compile');
    assert.equal(request.returnWithLogs, false);
    assert.equal(request.logsLimit, 0);
    await h.publish(request, 'response', {
      status: 'compile_errors', success: false, message: 'Compiler errors', errorCount: 3, warningCount: 5, logs: []
    });
    await rm(h.file(request.id, 'claimed'));
  });
  const result = await h.start('compile', { returnWithLogs: false, logsLimit: 0 });
  assert.deepEqual([result.operationId, result.status, result.success, result.errorCount, result.warningCount, result.logs],
    [request.id, 'compile_errors', false, 3, 5, []]);
});
