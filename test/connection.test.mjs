import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveServer, connectionConfig } from '../lib/connection.mjs';
import { Config } from '../index.mjs';

test('configuration has no eager-loading option', () => { assert.equal(Config({}).lazyTools, undefined); assert.equal(Config({}).port, 0); });
test('missing configuration gives actionable error', async () => { await assert.rejects(resolveServer({}), /Configure projectPath/); });
test('relative paths are rejected', async () => { await assert.rejects(resolveServer({ serverPath: 'relative.js' }), /absolute/); await assert.rejects(connectionConfig({ projectPath: 'relative' }), /absolute/); });
test('project discovery, ambiguity, explicit override and environment', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-unity-test-'));
  const make = async relative => { const file = path.join(root, relative, 'Server~/build/index.js'); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, ''); return file; };
  try {
    await mkdir(path.join(root, 'Packages'));
    await writeFile(path.join(root, 'Packages/manifest.json'), '{"dependencies":{}}');
    await make('Packages/com.codergamester.mcp-unity');
    await make('Library/PackageCache/com.codergamester.mcp-unity@def');
    await assert.rejects(resolveServer({ projectPath: root }), /\bcodergamester_missing\b/);
    const cached = await make('Library/PackageCache/com.gamelovers.mcp-unity@abc');
    assert.equal(await resolveServer({ projectPath: root }), cached);
    await make('Library/PackageCache/com.gamelovers.mcp-unity@def');
    await assert.rejects(resolveServer({ projectPath: root }), /Multiple cached/);
    const direct = await make('Packages/com.gamelovers.mcp-unity');
    assert.equal(await resolveServer({ projectPath: root }), direct);
    assert.equal(await resolveServer({ projectPath: root, serverPath: cached }), cached);
    const config = await connectionConfig({ projectPath: root, serverPath: cached, port: 8090, host: '127.0.0.1', authTokenPath: path.join(root, 'token') });
    assert.equal(config.env.UNITY_PORT, '8090'); assert.equal(config.env.UNITY_HOST, '127.0.0.1'); assert.equal(config.env.ELECTRON_RUN_AS_NODE, '1');
    assert.equal(config.cwd, root); assert.equal(config.serverName, 'unity'); assert.deepEqual(config.args, [cached]);
    assert.equal(config.env.MCP_UNITY_SETTINGS_PATH, path.join(root, 'ProjectSettings/McpUnitySettings.json'));
    await assert.rejects(connectionConfig({ serverPath: cached, authTokenPath: 'relative' }), /authTokenPath/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('missing package is distinct from an unbuilt server or uncertain metadata', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-unity-package-'));
  try {
    const packages = path.join(root, 'Packages');
    const manifest = path.join(packages, 'manifest.json');
    const lockfile = path.join(packages, 'packages-lock.json');
    const resolve = () => resolveServer({ projectPath: root });
    await mkdir(packages);
    await assert.rejects(resolve, /Could not verify CoderGamester package metadata/);
    await writeFile(manifest, '{}');
    await assert.rejects(resolve, /Invalid package dependencies/);
    await writeFile(manifest, '{"dependencies":{}}');
    await writeFile(lockfile, '{');
    await assert.rejects(resolve, /Could not verify CoderGamester package metadata/);
    await writeFile(lockfile, '\uFEFF{"dependencies":{"com.gamelovers.mcp-unity":{"version":"1.5.0"}}}');
    await assert.rejects(resolve, /^Error: Built CoderGamester server not found/);
    await writeFile(lockfile, '{"dependencies":{}}');
    await assert.rejects(resolve, /\bcodergamester_missing\b/);
    await assert.rejects(resolveServer({ projectPath: root, serverPath: path.join(root, 'absent.js') }), /CoderGamester server file not found/);

    const embedded = path.join(packages, 'custom-checkout');
    await mkdir(embedded);
    await writeFile(path.join(embedded, 'package.json'), '{"name":"com.gamelovers.mcp-unity"}');
    await assert.rejects(resolve, /^Error: Built CoderGamester server not found/);
    await writeFile(path.join(embedded, 'package.json'), '{"name":"another.package"}');
    await mkdir(path.join(root, 'Library/PackageCache/com.gamelovers.mcp-unity@abc'), { recursive: true });
    await assert.rejects(resolve, /^Error: Built CoderGamester server not found/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
