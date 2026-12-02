import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureBridge } from './project-lifecycle.mjs';

const defaultWaitMs = 600_000;
export const operationTimeout = { type: 'integer', minimum: 1000, maximum: defaultWaitMs, description: 'Maximum time to wait in milliseconds. Defaults to ten minutes. Query an unconfirmed operation through unity_project.' };
const finalStatuses = ['completed', 'compile_errors', 'failed', 'unconfirmed'];
const progressStatuses = ['compiling', 'reloading', 'switching'];

export function operationWaitMs(value = defaultWaitMs) {
  if (!Number.isInteger(value) || value < 1000 || value > defaultWaitMs) throw Error('timeoutMs must be an integer between 1000 and 600000.');
  return value;
}

async function readEvidence(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function validateEvidence(evidence, operation, final) {
  const { id, action, editor } = operation;
  if (evidence.id !== id || evidence.action !== action || evidence.pid !== editor.pid ||
      !(final ? finalStatuses : progressStatuses).includes(evidence.status) || typeof evidence.message !== 'string' ||
      (final && evidence.success !== (evidence.status === 'completed'))) {
    throw Error('Unity operation evidence could not be verified. Inspect the editor before retrying.');
  }
  if (final && evidence.status === 'completed' && action !== 'compile' &&
      (evidence.isPlaying !== (action === 'play') || (action === 'play' && evidence.isPaused !== false))) {
    throw Error('Unity did not confirm the requested Play Mode state. Inspect the editor before retrying.');
  }
  if (final && ['completed', 'compile_errors'].includes(evidence.status) && action === 'compile' &&
      (!Number.isSafeInteger(evidence.errorCount) || evidence.errorCount < 0 ||
       (evidence.errorCount > 0) !== (evidence.status === 'compile_errors') ||
       !Number.isSafeInteger(evidence.warningCount) || evidence.warningCount < 0 || !Array.isArray(evidence.logs))) {
    throw Error('Unity did not confirm the compilation result. Inspect the editor before retrying.');
  }
}

export function createEditorOperations(deps = {}) {
  const latest = new Map();
  const pause = deps.delay ?? delay;
  const now = deps.now ?? Date.now;
  const remove = file => unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const keyOf = root => process.platform === 'win32' ? root.toLowerCase() : root;

  async function evidence(operation) {
    if (operation.result) return operation.result;
    const { response, progress } = operation;
    const reply = await readEvidence(response);
    if (reply) {
      validateEvidence(reply, operation, true);
      operation.finishedAt = now();
      operation.result = { ...reply, operationId: operation.id, projectPath: operation.root };
      delete operation.result.id;
      // The editor writes the response before removing the claim. Keep the
      // response until the claim is gone so recovery cannot recreate a reply.
      const claimGone = await stat(operation.claim).then(() => false, error => error.code === 'ENOENT');
      if (claimGone) await Promise.all([response, progress].map(file => remove(file).catch(() => {})));
      return operation.result;
    }
    const stage = await readEvidence(progress);
    if (stage) {
      validateEvidence(stage, operation, false);
      operation.stage = stage.status;
    }
  }

  async function awaitResult(operation, deadline, signal) {
    let unreadableEvidence = false;
    do {
      try {
        const result = await evidence(operation);
        if (result) return result;
      } catch { unreadableEvidence = true; }
      if (signal?.aborted || now() >= deadline) break;
      try { await pause(Math.min(500, deadline - now()), undefined, { signal }); }
      catch (error) { if (!signal?.aborted) throw error; }
    } while (true);
    return {
      success: false, status: 'unconfirmed', operationId: operation.id, action: operation.action,
      projectPath: operation.root, pid: operation.editor.pid, lastObservedStage: operation.stage ?? 'awaiting_acceptance',
      message: (unreadableEvidence ? 'Unity completion evidence could not be verified. ' : 'Unity completion is unconfirmed. ') +
        'Use unity_project action=operation with this operationId to continue waiting. Inspect the editor before retrying.'
    };
  }

  async function start({ agent, projectPath: root, editor, signal, beforeInstall }, action, input) {
    const timeoutMs = operationWaitMs(input.timeoutMs);
    const deadline = now() + timeoutMs;
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(editor?.pid) || !/^\d+$/.test(editor?.creationDate ?? '') || !editor.verifyInstance) {
      throw Error('A verified Unity process instance is required. Bind the project first.');
    }
    const key = keyOf(root);
    const prior = latest.get(key);
    if (prior?.preparing) throw Error('Another Unity operation is being prepared for this project.');
    const id = randomUUID().replaceAll('-', '');
    const dir = path.join(root, 'Library/DshUnityMcp');
    const request = path.join(dir, id + '.operation.json');
    const operation = {
      id, root, session: agent.session, editor, action, deadline, preparing: true, request,
      claim: path.join(dir, id + '.claimed.json'), response: path.join(dir, id + '.response.json'),
      progress: path.join(dir, id + '.progress.json')
    };
    latest.set(key, operation);
    const temp = request + '.tmp';
    try {
      const replaced = prior && (prior.editor.pid !== editor.pid || prior.editor.creationDate !== editor.creationDate);
      if (prior && !replaced && !await evidence(prior).catch(() => undefined)) {
        const detail = prior.session === agent.session ? ` Query operationId ${prior.id} through unity_project.` : '';
        throw Error('A previous Unity operation has no confirmed outcome.' + detail);
      }
      await editor.verifyInstance();
      signal?.throwIfAborted();
      await (deps.install ?? ensureBridge)(root, { beforeInstall });
      await mkdir(dir, { recursive: true });
      signal?.throwIfAborted();
      if (now() >= deadline) throw Error('The editor operation wait expired before the request was sent.');
      await writeFile(temp, JSON.stringify({
        id, action, pid: editor.pid, creationDate: editor.creationDate, expires: deadline,
        returnWithLogs: input.returnWithLogs ?? true, logsLimit: input.logsLimit ?? 100
      }), { flag: 'wx' });
      signal?.throwIfAborted();
      if (now() >= deadline) throw Error('The editor operation wait expired before the request was sent.');
      await rename(temp, request);
      operation.preparing = false;
    } catch (error) {
      if (prior) latest.set(key, prior);
      else latest.delete(key);
      throw error;
    } finally { await remove(temp).catch(() => {}); }

    const result = await awaitResult(operation, deadline, signal);
    if (result.status === 'unconfirmed' && !operation.result) {
      // Unlink races only the editor's atomic claim. A removed request cannot be applied later.
      try {
        await unlink(request);
        operation.result = { ...result, status: 'not_started', message: 'The unclaimed Unity request was withdrawn before dispatch.' };
        operation.finishedAt = now();
        return operation.result;
      } catch { /* the editor may have claimed it, or withdrawal could not be confirmed */ }
    }
    return result;
  }

  async function wait(agent, id, timeoutMs, signal) {
    if (!/^[a-f0-9]{32}$/.test(id ?? '')) throw Error('A valid Unity operationId is required.');
    const operation = [...latest.values()].find(candidate => candidate.id === id && candidate.session === agent?.session);
    if (!operation || operation.preparing) throw Error('No matching Unity operation is available in this session.');
    return awaitResult(operation, now() + operationWaitMs(timeoutMs), signal);
  }

  function recoveryBudget(root, editor) {
    const operation = latest.get(keyOf(root));
    if (operation?.editor.pid !== editor.pid || operation.editor.creationDate !== editor.creationDate) return 0;
    const end = Math.min(operation.deadline, operation.finishedAt ?? Infinity);
    return Math.max(0, end - now() + 60_000);
  }

  return { start, wait, recoveryBudget };
}
