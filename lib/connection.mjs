import path from 'node:path';
import { stat, readdir, readFile } from 'node:fs/promises';

export const CODERGAMESTER_PACKAGE = 'com.gamelovers.mcp-unity';

async function isFile(file) { try { return (await stat(file)).isFile(); } catch { return false; } }
async function readPackageJson(file, optional = false) {
  try {
    const value = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected a JSON object.');
    return value;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return;
    throw Error('Could not verify CoderGamester package metadata at ' + file, { cause: error });
  }
}

async function hasCoderGamesterPackage(packages) {
  const entries = await readdir(packages, { withFileTypes: true });
  if (entries.some(entry => entry.name.toLowerCase() === CODERGAMESTER_PACKAGE)) return true;
  for (const name of ['manifest.json', 'packages-lock.json']) {
    const file = path.join(packages, name);
    const metadata = await readPackageJson(file, name === 'packages-lock.json');
    if (!metadata) continue;
    const { dependencies } = metadata;
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
      throw Error('Invalid package dependencies in ' + file);
    }
    if (Object.hasOwn(dependencies, CODERGAMESTER_PACKAGE)) return true;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const metadata = await readPackageJson(path.join(packages, entry.name, 'package.json'), true);
    if (metadata?.name === CODERGAMESTER_PACKAGE) return true;
  }
  return false;
}

export async function resolveServer({ serverPath = '', projectPath = '' }) {
  if (serverPath) {
    if (!path.isAbsolute(serverPath)) throw Error('serverPath must be an absolute path to CoderGamester Server~/build/index.js');
    if (!await isFile(serverPath)) throw Error('CoderGamester server file not found: ' + serverPath);
    return serverPath;
  }
  if (!projectPath) throw Error('Configure projectPath and install/build CoderGamester/mcp-unity in the Unity or Tuanjie project, or set serverPath.');
  const packages = path.join(projectPath, 'Packages');
  const direct = path.join(packages, CODERGAMESTER_PACKAGE, 'Server~/build/index.js');
  if (await isFile(direct)) return direct;
  const cache = path.join(projectPath, 'Library/PackageCache');
  let entries;
  try { entries = await readdir(cache); } catch (error) { if (error.code !== 'ENOENT') throw error; entries = []; }
  const cached = entries.filter(entry => entry === CODERGAMESTER_PACKAGE || entry.startsWith(CODERGAMESTER_PACKAGE + '@'));
  const candidates = [];
  for (const entry of cached) {
    const file = path.join(cache, entry, 'Server~/build/index.js');
    if (await isFile(file)) candidates.push(file);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) throw Error('Multiple cached CoderGamester servers found; set serverPath to select one.');
  if (!cached.length && !await hasCoderGamesterPackage(packages)) {
    throw Error(`codergamester_missing: ${CODERGAMESTER_PACKAGE} is not installed in the target project.`);
  }
  throw Error('Built CoderGamester server not found in this project. Resolve the package in Unity Package Manager and build Server~ if needed. For a build in a custom location, set serverPath.');
}
export async function connectionConfig(config) {
  if (config.projectPath && !path.isAbsolute(config.projectPath)) throw Error('projectPath must be an absolute Unity or Tuanjie project directory.');
  if (config.projectPath && !(await stat(config.projectPath)).isDirectory()) throw Error('projectPath is not a directory.');
  const server = await resolveServer(config);
  const env = { ELECTRON_RUN_AS_NODE: '1' };
  if (config.host) env.UNITY_HOST = config.host;
  if (config.port) env.UNITY_PORT = String(config.port);
  if (config.projectPath) env.MCP_UNITY_SETTINGS_PATH = path.join(config.projectPath, 'ProjectSettings/McpUnitySettings.json');
  if (config.authTokenPath) {
    if (!path.isAbsolute(config.authTokenPath)) throw Error('authTokenPath must be an absolute path.');
    env.MCP_UNITY_AUTH_TOKEN_PATH = config.authTokenPath;
  }
  return { serverName: 'unity', transport: 'stdio', command: process.execPath, args: [server],
    ...(config.projectPath ? { cwd: config.projectPath } : {}), env,
    toolCallTimeoutMs: config.toolCallTimeoutMs ?? 120000, failOnStartupError: false };
}
