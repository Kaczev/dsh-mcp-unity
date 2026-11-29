import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';

const headerLimit = 16 * 1024;

// CoderGamester can reconnect and queue commands. Forward through exactly
// one editor socket, and prove its owner before exposing a local listener.
export async function oneShotTunnel(editor, onLost, signal) {
  const host = editor.host === '[::1]' ? '::1' : editor.host;
  const upstream = createConnection({ host, port: editor.port });
  upstream.pause();
  let client, server, closed = false, spent = false, ready = false;
  function close() {
    if (closed) return;
    closed = true;
    client?.destroy();
    upstream.destroy();
    server?.close();
  }
  function lost() {
    if (closed) return;
    close();
    if (ready) onLost();
  }
  upstream.on('error', lost);
  upstream.once('close', lost);
  const prepare = async () => {
    await once(upstream, 'connect', { signal });
    await editor.verifySocket(upstream);
    signal?.throwIfAborted();
    if (closed) throw Error('The Unity socket closed before its owner could be verified.');
    server = createServer({ pauseOnConnect: true }, socket => {
      socket.on('error', () => socket.destroy());
      if (closed || spent) { socket.destroy(); return; }
      spent = true;
      client = socket;
      socket.once('close', lost);
      // websocket-sharp checks the upgrade authority against its own port.
      // Change only Host; never inspect or log credentials or frames.
      let pending = Buffer.alloc(0);
      const upgrade = chunk => {
        pending = Buffer.concat([pending, chunk]);
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) { if (pending.length > headerLimit) lost(); return; }
        if (end > headerLimit) { lost(); return; }
        const request = pending.toString('latin1', 0, end);
        const authority = /^Host: [^\r\n]+$/gmi;
        if (!request.startsWith('GET /McpUnity HTTP/1.1\r\n') || [...request.matchAll(authority)].length !== 1) { lost(); return; }
        socket.pause();
        socket.off('data', upgrade);
        upstream.write(Buffer.from(request.replace(authority, `Host: ${editor.host}:${editor.port}`) + '\r\n\r\n', 'latin1'));
        const remainder = pending.subarray(end + 4);
        if (remainder.length) upstream.write(remainder);
        pending = undefined;
        socket.pipe(upstream).pipe(socket);
      };
      socket.on('data', upgrade);
      socket.resume();
    });
    server.on('error', lost);
    const listening = once(server, 'listening', { signal });
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    await listening;
    if (closed) throw Error('The Unity socket closed during setup.');
    ready = true;
    return { port: server.address().port, close };
  };
  const onAbort = () => close();
  if (signal?.aborted) { close(); signal.throwIfAborted(); }
  signal?.addEventListener('abort', onAbort, { once: true });
  try { return await prepare(); }
  catch (error) { close(); throw error; }
  finally { signal?.removeEventListener('abort', onAbort); }
}
