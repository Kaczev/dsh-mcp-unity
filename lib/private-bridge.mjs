import { randomBytes } from 'node:crypto';
import * as mcp from '@deepseek-ai/dsh-mcp-client';

export function privateBridgeContext(ctx, tools) {
  return ctx.isolate('mcpResources').isolate('systemPrompt').isolate('tools').extend({ tools });
}

export function startBridge(ctx, config, publish) {
  const serverName = 'unity_' + randomBytes(6).toString('hex');
  const prefix = `mcp__${serverName}__`;
  const tools = new Map();
  let stopped = false, queued = false;
  function changed() {
    // Immediately invalidate old wrappers, but only publish complete discovery batches.
    publish(null);
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!stopped) publish([...tools.values()]);
    });
  }
  const registry = { register(definition) {
    if (stopped || !definition.name.startsWith(prefix)) throw Error('Unexpected Unity MCP registration.');
    const name = 'mcp__unity__' + definition.name.slice(prefix.length);
    if (tools.has(name)) throw Error('Duplicate Unity MCP registration.');
    const entry = { ...definition, name };
    tools.set(name, entry);
    changed();
    return () => {
      if (tools.get(name) !== entry) return;
      tools.delete(name);
      if (!stopped) changed();
    };
  } };
  const fiber = privateBridgeContext(ctx, registry).plugin(async scoped => {
    await mcp.apply(scoped, mcp.Config({ ...config, serverName, reconnect: { enabled: false }, failOnStartupError: true }));
  });
  return { ready: Promise.resolve(fiber), dispose() {
    stopped = true;
    tools.clear();
    return fiber.dispose();
  } };
}
