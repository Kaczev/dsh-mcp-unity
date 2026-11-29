import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { oneShotTunnel } from '../lib/one-shot-tunnel.mjs';

const request = 'GET /McpUnity HTTP/1.1\r\nHost: 127.0.0.1:1234\r\nX-Test: retained\r\n\r\n';

test('one-shot tunnel withholds bytes until proof, fixes authority, and refuses reconnections', { timeout: 3000 }, async () => {
  let accepts = 0, peer, data = '';
  const editor = createServer(socket => {
    accepts++;
    peer = socket;
    socket.on('data', chunk => { data += chunk; if (data.endsWith('frame')) socket.write('response'); });
  });
  editor.listen(0, '127.0.0.1');
  await once(editor, 'listening');
  const { port } = editor.address();
  let grant, proofStarted, lost;
  const verify = new Promise(resolve => { proofStarted = resolve; });
  const disconnected = new Promise(resolve => { lost = resolve; });
  const pendingTunnel = oneShotTunnel({ host: '127.0.0.1', port, verifySocket(socket) {
    assert.equal(socket.remotePort, port);
    proofStarted();
    return new Promise(resolve => { grant = resolve; });
  } }, lost);
  let exposed = false;
  void pendingTunnel.then(() => { exposed = true; });
  await verify;
  assert.equal(exposed, false); assert.equal(data, '');
  grant();
  const tunnel = await pendingTunnel;
  const client = createConnection(tunnel.port, '127.0.0.1');
  try {
    await once(client, 'connect');
    client.write(request.slice(0, 24));
    const response = once(client, 'data');
    client.write(request.slice(24) + 'frame');
    assert.equal(String((await response)[0]), 'response');
    assert.equal(data, request.replace('1234', String(port)) + 'frame');
    peer.destroy();
    await disconnected;
    const retry = createConnection(tunnel.port, '127.0.0.1');
    retry.on('error', () => {});
    await new Promise(resolve => retry.once('close', resolve));
    assert.equal(accepts, 1);
  } finally { client.destroy(); peer?.destroy(); tunnel.close(); editor.close(); }
});

test('proof rejection never forwards client bytes', { timeout: 3000 }, async () => {
  let bytes = 0;
  const editor = createServer(socket => socket.on('data', chunk => { bytes += chunk.length; }));
  editor.listen(0, '127.0.0.1');
  await once(editor, 'listening');
  let lost = false;
  try {
    await assert.rejects(oneShotTunnel({ host: '127.0.0.1', port: editor.address().port, async verifySocket() { throw Error('wrong owner'); } }, () => { lost = true; }), /wrong owner/);
    assert.equal(bytes, 0); assert.equal(lost, false);
  } finally { editor.close(); }
});
