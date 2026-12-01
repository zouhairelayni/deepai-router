#!/usr/bin/env node
/**
 * DeepAI Router - Standalone server connecting OpenCode to DeepAI
 *
 * Features:
 * - Web dashboard for account pairing
 * - OAuth-style pairing flow (opens /pair?token=... in browser)
 * - Model transport proxy to DeepAI API
 * - OpenAI-compatible endpoint for OpenCode
 * - Token refresh handling
 */

import express from 'express';
import { createServer } from 'http';
import { fileURLToPath } from 'url';
import path, { dirname, join, resolve } from 'path';
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, renameSync, copyFileSync, readdirSync, unlinkSync, chmodSync } from 'fs';
import os from 'os';
import crypto from 'crypto';
import QRCode from 'qrcode';
import open from 'open';
import dns from 'dns';
import { spawn } from 'node:child_process';

import {
  getAccountStatus,
  startPair,
  respondToPair,
  cancelPair,
  completePair,
  unpair,
  getPairFlowState,
  hasActivePairFlow,
  registerBackendHooks,
  stopAccountSession,
} from './deepai/account.mjs';
import { readBootstrapSecret } from './deepai/backend-client.mjs';

dns.setDefaultResultOrder('ipv4first');

// Upstream fetch: use undici's own fetch + Agent so the timeouts are ours (see TIMEOUT_MS below).
// Timeout for every upstream/backend call: DEEPAI_TIMEOUT_MS, default 300000 (5 min), 0 = no limit.
// For streaming it is an idle limit (no data for that long), not a cap on the whole answer.
const TIMEOUT_MS = (() => {
  const v = Number(process.env.DEEPAI_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 300000;
})();
const timeoutSignal = (ms = TIMEOUT_MS) => (ms > 0 ? AbortSignal.timeout(ms) : undefined);

let upstreamFetch = fetch;
let upstreamDispatcher = null;
try {
  const undici = await import('undici');
  upstreamFetch = undici.fetch;
  upstreamDispatcher = new undici.Agent({ headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS, connectTimeout: 30000 });
} catch {
  console.warn('[warn] undici not installed (run: npm install). Upstream keeps the Node default 300s timeouts.');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const HOME = process.env.HOME || os.homedir() || '/root';
const CONFIG_DIR = process.env.DEEPAI_ROUTER_CONFIG || join(HOME, '.deepai-router');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const PORT = parseInt(process.env.PORT || '41200');
const DEEPAI_API_ORIGIN = process.env.DEEPAI_API_ORIGIN || 'https://api.deepai.org';
const DEEPAI_MODEL_BASE = `${DEEPAI_API_ORIGIN}/deepai_code`;
const LANE = '8';
const APP_VERSION = process.env.DEEPAI_APP_VERSION || '0.3.52';

const BACKEND_PORT = 46310;
const BACKEND_DATA_DIR = path.join(HOME, '.deepai-router-backend');
const BACKEND_PID_FILE = path.join(BACKEND_DATA_DIR, 'backend.pid');

mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
mkdirSync(BACKEND_DATA_DIR, { recursive: true });

// Backend process management (spawn works in main module)
function backendPid() {
  try {
    const pid = Number(readFileSync(BACKEND_PID_FILE, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

function isProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Guard against PID reuse (a stale pid file must never make us signal an unrelated process):
// where /proc exists, the process must look like the DeepAI backend.
function pidLooksLikeBackend(pid) {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return /deepai|bin\.mjs/i.test(cmd) || cmd.includes(String(BACKEND_PORT));
  } catch { return true; }
}

export function backendRunning() {
  const pid = backendPid();
  return pid !== null && isProcessAlive(pid) && pidLooksLikeBackend(pid);
}

function resolveCliPath() {
  const candidates = [
    process.env.DEEPAI_CLI_PATH,
    path.join(HOME, '.deepai-code', 'bin', 'deepai'),
    '/root/.deepai-code/bin/deepai',
    '/usr/local/bin/deepai',
  ].filter(Boolean);
  return candidates.find((c) => existsSync(c)) || null;
}

async function startBackendProcess() {
  if (backendRunning()) return { pid: backendPid(), alreadyRunning: true };

  const cliPath = resolveCliPath();
  if (!cliPath) {
    throw new Error(`DeepAI CLI not found (looked in ${path.join(HOME, '.deepai-code/bin/deepai')} and /root/.deepai-code/bin/deepai). Set DEEPAI_CLI_PATH to its location.`);
  }

  // Values travel as environment variables, never spliced into the shell command string.
  const basePath = '/usr/bin:/bin:/usr/local/bin';
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    T3CODE_HOME: BACKEND_DATA_DIR,
    PATH: process.env.PATH ? `${basePath}:${process.env.PATH}` : basePath,
    DEEPAI_BACKEND_CLI: cliPath,
    DEEPAI_BACKEND_PORT: String(BACKEND_PORT),
    DEEPAI_BACKEND_DIR: BACKEND_DATA_DIR,
  };
  const child = spawn(existsSync('/bin/bash') ? '/bin/bash' : 'bash', [
    '-c',
    'exec "$DEEPAI_BACKEND_CLI" serve --mode desktop --port "$DEEPAI_BACKEND_PORT" --host 127.0.0.1 --base-dir "$DEEPAI_BACKEND_DIR" --bootstrap-fd 3 --no-browser --log-level error',
  ], {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });

  const output = [];
  const note = (label, chunk) => { if (output.length < 200) output.push(label + chunk.toString()); };
  let exited = null;
  let spawnError = null;
  child.stderr.on('data', (c) => note('', c));
  child.stdout.on('data', (c) => note('stdout: ', c));
  child.on('error', (err) => { spawnError = err; console.error('[backend] spawn error:', err.message); });
  child.on('exit', (code, signal) => {
    exited = { code, signal };
    try { if (backendPid() === child.pid) rmSync(BACKEND_PID_FILE, { force: true }); } catch {}
  });
  const outputTail = () => output.join('').trim().split('\n').slice(-5).join(' | ').slice(0, 400);

  const bootstrapFd = child.stdio[3];
  if (!bootstrapFd) throw new Error(`could not start the backend: ${spawnError?.message || 'no bootstrap pipe'}`);
  const secret = readBootstrapSecret(); // must be the same secret backend-client.mjs uses
  const windowMs = 432e5;
  const token = crypto.createHmac('sha256', secret)
    .update(`t3-desktop-bootstrap:${Math.floor(Date.now() / windowMs)}`)
    .digest('hex');
  const envelope = JSON.stringify({
    mode: 'desktop',
    noBrowser: true,
    port: BACKEND_PORT,
    host: '127.0.0.1',
    t3Home: BACKEND_DATA_DIR,
    desktopBootstrapToken: token,
    desktopBootstrapSecret: secret,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  }) + '\n';

  // Errors here must reject, never throw from a callback (an uncaught throw kills the router)
  await new Promise((resolve, reject) => {
    bootstrapFd.on('error', reject);
    bootstrapFd.write(envelope, (err) => (err ? reject(err) : resolve()));
  }).catch(async (err) => {
    // Usually the backend died on start-up and the pipe broke: give its own output a moment to arrive
    for (let i = 0; i < 10 && !exited; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (exited) {
      throw new Error(`official backend exited before it was ready (code ${exited.code ?? 'n/a'})${outputTail() ? `: ${outputTail()}` : ''}`);
    }
    throw new Error(`could not send bootstrap data to the backend: ${err.message}${outputTail() ? ` (${outputTail()})` : ''}`);
  });

  if (child.pid) writeFileSync(BACKEND_PID_FILE, String(child.pid), { mode: 0o600 });

  // Wait for readiness, but give up at once if the process has already died
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (exited || spawnError) {
      throw new Error(`official backend exited before it was ready (code ${exited?.code ?? 'n/a'}${spawnError ? `, ${spawnError.message}` : ''})${outputTail() ? `: ${outputTail()}` : ''}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${BACKEND_PORT}/.well-known/t3/environment`, { signal: AbortSignal.timeout(1500) });
      if (res.status >= 200 && res.status < 300) {
        try { await res.json(); } catch {}
        return { pid: child.pid, alreadyRunning: false };
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`official backend did not become ready within 60s${outputTail() ? `: ${outputTail()}` : ''}`);
}

// One guarded start for everybody (router start-up and the Sign in button): concurrent callers share the
// same attempt, and the last failure is remembered so the dashboard can show the real reason.
let backendStarting = null;
let backendStartError = null;
function ensureBackendStarted() {
  if (process.env.DEEPAI_ROUTER_DISABLE_BACKEND === 'true') {
    return Promise.reject(new Error('The official backend is turned off (DEEPAI_ROUTER_DISABLE_BACKEND=true).'));
  }
  if (!backendStarting) {
    backendStarting = startBackendProcess()
      .then((r) => { backendStartError = null; return r; })
      .catch((e) => { backendStartError = e.message; throw e; })
      .finally(() => { backendStarting = null; });
  }
  return backendStarting;
}
registerBackendHooks({
  start: ensureBackendStarted,
  starting: () => !!backendStarting,
  lastError: () => backendStartError,
});

async function stopBackendProcess() {
  const pid = backendPid();
  if (pid === null || !isProcessAlive(pid) || !pidLooksLikeBackend(pid)) {
    try { rmSync(BACKEND_PID_FILE, { force: true }); } catch {}
    return { stopped: false };
  }
  try { process.kill(pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 15; i++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!isProcessAlive(pid)) break;
  }
  if (isProcessAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  try { rmSync(BACKEND_PID_FILE, { force: true }); } catch {}
  return { stopped: true, pid };
}

// Load/save config
function loadConfig() {
  if (existsSync(CONFIG_FILE)) {
    try {
      const loaded = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
      // Migration: convert old single-account format to new multi-account format
      if (loaded.account && !loaded.accounts) {
        const accountId = loaded.account.username || 'default';
        loaded.accounts = {
          [accountId]: {
            ...loaded.account,
            id: accountId,
            label: loaded.account.isPro ? 'Pro' : 'Free',
            pairedAt: loaded.transport?.createdAt || new Date().toISOString(),
          }
        };
        loaded.activeAccountId = accountId;
        // Keep backward compatibility
        loaded.paired = true;
      }
      return loaded;
    } catch (e) {
      // Never silently start from empty: the next save would overwrite the saved accounts/API keys.
      const kept = `${CONFIG_FILE}.corrupt-${Date.now()}`;
      try { copyFileSync(CONFIG_FILE, kept); chmodSync(kept, 0o600); } catch {}
      console.error(`[config] ${CONFIG_FILE} could not be read (${e.message}). A copy was kept at ${kept}; starting with an empty config.`);
    }
  }
  return { email: '', paired: false, accounts: {}, activeAccountId: null, transport: null, checkIn: null };
}

function saveConfig(config) {
  // Atomic + private (file holds the DeepAI API key): write temp file, then rename.
  const tmp = CONFIG_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  renameSync(tmp, CONFIG_FILE);
}

// Copy config.json (accounts + API keys) into backups/ before anything destructive.
// Keeps the 20 newest. `deepai-router restore` puts the newest one back.
const BACKUP_DIR = join(CONFIG_DIR, 'backups');
function backupConfig(reason) {
  try {
    if (!existsSync(CONFIG_FILE)) return null;
    mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
    const name = `config-${new Date().toISOString().replace(/[:.]/g, '-')}-${reason}.json`;
    const file = join(BACKUP_DIR, name);
    copyFileSync(CONFIG_FILE, file);
    chmodSync(file, 0o600);
    const all = readdirSync(BACKUP_DIR).filter((f) => f.startsWith('config-')).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 20))) {
      try { unlinkSync(join(BACKUP_DIR, old)); } catch {}
    }
    return name;
  } catch (e) {
    console.error('[backup] failed:', e.message);
    return null;
  }
}

let config = loadConfig();
{
  const n = Object.keys(config.accounts || {}).length;
  console.log(`[config] ${CONFIG_FILE}: ${n} account(s)${n === 0 ? '' : `, active: ${config.activeAccountId || 'none'}`}`);
  if (n === 0) {
    try {
      const b = existsSync(BACKUP_DIR) ? readdirSync(BACKUP_DIR).filter((f) => f.startsWith('config-')).sort().pop() : null;
      if (b) console.log(`[config] no accounts loaded, but a backup exists (${b}). Run "deepai restore" to put it back.`);
    } catch {}
  }
}

// Get active account
function getActiveAccount() {
  if (!config.activeAccountId || !config.accounts?.[config.activeAccountId]) {
    return null;
  }
  return config.accounts[config.activeAccountId];
}

// Get all accounts
function getAllAccounts() {
  return Object.entries(config.accounts || {}).map(([id, acc]) => ({
    id,
    username: acc.username,
    isPro: acc.isPro || false,
    label: acc.label || (acc.isPro ? 'Pro' : 'Free'),
    pairedAt: acc.pairedAt,
    active: id === config.activeAccountId,
  }));
}

// Machine ID for headers
let cachedMachineId;
function getMachineId() {
  if (cachedMachineId) return cachedMachineId;
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const id = readFileSync(file, 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id)) {
        return (cachedMachineId = crypto.createHash('sha256').update(id).digest('hex'));
      }
    } catch {}
  }
  // No system machine-id (Termux, macOS, some containers). Sending the text "null" was the old
  // behaviour; use a random id created once and kept, in the same 64-hex shape as the real one.
  const file = join(CONFIG_DIR, 'machine-id');
  try {
    const v = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(v)) return (cachedMachineId = v);
  } catch {}
  const v = crypto.randomBytes(32).toString('hex');
  try { writeFileSync(file, v, { mode: 0o600 }); } catch {}
  return (cachedMachineId = v);
}

// Check-in state (belongs to ONE account: it is dropped whenever the active account changes)
let checkInNonce = null;
let checkInSeconds = 600;
let lastCheckIn = 0;
let checkInAccountId = null;
let checkInPromise = null;

function resetCheckIn() {
  checkInNonce = null;
  lastCheckIn = 0;
  checkInAccountId = null;
  checkInPromise = null; // a check-in still in flight for the old account is discarded on arrival
  config.checkIn = null;
}

// Check-in is valid only if it is for the active account and still has a safety margin
// (avoids expiring mid-request). The margin never exceeds half the window.
function checkInValid() {
  if (!checkInNonce || checkInAccountId !== config.activeAccountId) return false;
  const margin = Math.min(30, checkInSeconds / 2);
  return Date.now() - lastCheckIn < (checkInSeconds - margin) * 1000;
}

// One check-in at a time: concurrent requests share the same in-flight promise
function ensureCheckIn(account) {
  if (checkInValid()) return Promise.resolve(true);
  if (!checkInPromise) {
    console.log('Performing check-in...');
    const p = performCheckIn(account).finally(() => { if (checkInPromise === p) checkInPromise = null; });
    checkInPromise = p;
  }
  return checkInPromise;
}

// Headers for DeepAI API
function deepaiHeaders(account) {
  if (!account) return {};
  const headers = {
    'api-key': account.apiKey,
    'X-DeepAI-Code-Theos': LANE,
    'X-DeepAI-Code-Instance': crypto.randomBytes(16).toString('hex'),
    'X-DeepAI-Code-Beacon': `v=${APP_VERSION};up=${Math.floor(process.uptime())};pi=1`,
    'X-DeepAI-Code-Machine': getMachineId(),
  };

  // Add check-in header if we have a valid nonce
  if (checkInValid()) {
    headers['X-DeepAI-Code-Check-In'] = checkInNonce;
  }

  return headers;
}

// Perform check-in with DeepAI
async function performCheckIn(account) {
  const forAccount = config.activeAccountId;
  try {
    const response = await fetch(`${DEEPAI_API_ORIGIN}/deepai_code/theos`, {
      method: 'GET',
      headers: {
        'api-key': account.apiKey,
        'X-DeepAI-Code-Theos': LANE,
        'X-DeepAI-Code-Instance': crypto.randomBytes(16).toString('hex'),
        'X-DeepAI-Code-Beacon': `v=${APP_VERSION};up=${Math.floor(process.uptime())};pi=1`,
        'X-DeepAI-Code-Machine': getMachineId(),
      },
      signal: timeoutSignal(),
    });

    if (response.ok) {
      const data = await response.json();
      if (config.activeAccountId !== forAccount) {
        console.warn('Check-in result discarded: the active account changed while it was in flight');
        return false;
      }
      if (data?.check_in?.nonce) {
        checkInNonce = data.check_in.nonce;
        checkInSeconds = data.check_in.seconds || 600;
        lastCheckIn = Date.now();
        checkInAccountId = forAccount;
        config.checkIn = { nonce: checkInNonce, seconds: checkInSeconds, at: new Date().toISOString() };
        saveConfig(config);
        console.log(`✅ Check-in successful, nonce valid for ${checkInSeconds}s`);
        return true;
      }
      console.error('Check-in failed: response had no nonce');
    } else {
      console.error(`Check-in failed: HTTP ${response.status}`);
    }
  } catch (e) {
    console.error('Check-in failed:', e.name === 'TimeoutError' ? `no answer within ${Math.round(TIMEOUT_MS / 1000)}s` : e.message);
  }
  return false;
}

// Transport token handling: one stable token. Adding/removing accounts must NOT change it,
// otherwise the key saved in OpenCode stops working. Only an explicit rotate creates a new one.
function ensureTransport(rotate = false) {
  if (!config.transport?.token || rotate) {
    config.transport = {
      url: `http://127.0.0.1:${PORT}`,
      token: 'router_' + crypto.randomBytes(24).toString('hex'),
      createdAt: new Date().toISOString(),
    };
  }
  return config.transport;
}

// Bearer check for the OpenAI-compatible endpoints (case-insensitive scheme, constant-time compare)
function authenticate(req, res) {
  const header = req.headers.authorization;
  if (!header || !config.transport?.token) {
    res.status(401).json({ error: { message: 'Not authenticated', type: 'authentication_error' } });
    return false;
  }
  const m = /^Bearer\s+(.+)$/i.exec(header);
  const given = Buffer.from(m ? m[1].trim() : header);
  const want = Buffer.from(config.transport.token);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    res.status(401).json({ error: { message: 'Invalid token', type: 'authentication_error' } });
    return false;
  }
  return true;
}

// Express app
const app = express();

// Loopback hardening: block DNS-rebinding (Host check) and browser cross-site requests
// (CSRF against /pair, /api/account/unpair, ...). CLI/OpenCode clients are unaffected.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);
const isReadMethod = (m) => m === 'GET' || m === 'HEAD' || m === 'OPTIONS';
app.use((req, res, next) => {
  if (!ALLOWED_HOSTS.has(req.headers.host)) {
    return res.status(403).json({ error: { message: 'Forbidden host', type: 'forbidden' } });
  }
  // Browsers too old to send Sec-Fetch-* still send Origin on every state-changing request.
  const origin = req.headers.origin;
  if (origin && !isReadMethod(req.method) && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({ error: { message: 'Cross-site request blocked', type: 'forbidden' } });
  }
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') {
    // A plain top-level page load is allowed in exactly three cases (e.g. a link tapped in Termux
    // or another app). Everything else (API, POSTs, other pages) stays blocked.
    const nav = (req.method === 'GET' || req.method === 'HEAD')
      && req.headers['sec-fetch-mode'] === 'navigate'
      && req.headers['sec-fetch-dest'] === 'document';
    const urlPath = req.path;
    let allowed = false;
    if (nav && (urlPath === '/' || urlPath === '/index.html')) {
      allowed = true; // the dashboard page itself
    } else if (nav && urlPath === '/pair') {
      // the pairing link, only with the token this router currently has
      const t = new URL(req.originalUrl, 'http://x').searchParams.get('token');
      allowed = !!t && !!config.transport?.token && t === config.transport.token;
    } else if (nav && urlPath === '/api/account/pair/callback') {
      allowed = hasActivePairFlow(); // DeepAI's redirect, only while a sign-in is in progress
    }
    if (!allowed) {
      return res.status(403).json({ error: { message: 'Cross-site request blocked', type: 'forbidden' } });
    }
  }
  next();
});

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// Increase body parser limits for large coding-agent conversations (max 50MB)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(join(__dirname, 'public')));

// Request logging middleware
// URLs are logged/stored with secrets masked (pairing token, OAuth callback URL/code/state).
const redactUrl = (u) => String(u).replace(/([?&](?:token|callbackUrl|code|state|access_token|api[-_]?key)=)[^&#]*/gi, '$1[redacted]');
app.use((req, res, next) => {
  const start = Date.now();
  const requestId = crypto.randomBytes(8).toString('hex');
  req.requestId = requestId;
  const safeUrl = redactUrl(req.url);

  // Log request
  const contentLength = req.get('content-length') || 0;
  console.log(`[${new Date().toISOString()}] [${requestId}] ${req.method} ${safeUrl} - ${contentLength} bytes`);

  // Capture response: count bytes and keep only the first 600 characters (for error logging).
  // Buffering whole streamed answers used to grow memory with every long completion.
  const originalWrite = res.write;
  const originalEnd = res.end;
  let responseBytes = 0;
  let responseHead = '';
  const track = (chunk, encoding) => {
    if (!chunk || typeof chunk === 'function') return;
    if (Buffer.isBuffer(chunk)) {
      responseBytes += chunk.length;
      if (responseHead.length < 600) responseHead += chunk.toString('utf8', 0, 600);
    } else {
      const str = String(chunk);
      responseBytes += Buffer.byteLength(str, typeof encoding === 'string' ? encoding : 'utf8');
      if (responseHead.length < 600) responseHead += str.slice(0, 600);
    }
  };

  res.write = function(chunk, encoding, callback) {
    track(chunk, encoding);
    return originalWrite.call(this, chunk, encoding, callback);
  };

  res.end = function(chunk, encoding, callback) {
    track(chunk, encoding);

    const duration = Date.now() - start;
    const statusCode = res.statusCode;
    console.log(`[${new Date().toISOString()}] [${requestId}] ${req.method} ${safeUrl} - ${statusCode} - ${duration}ms - ${responseBytes} bytes`);

    // Store request log
    if (!global.requestLogs) global.requestLogs = [];
    global.requestLogs.unshift({
      timestamp: new Date().toISOString(),
      requestId,
      method: req.method,
      url: safeUrl,
      statusCode,
      duration,
      requestSize: contentLength,
      responseSize: responseBytes,
      model: req.body?.model || null,
    });
    if (global.requestLogs.length > 100) global.requestLogs.pop();

    if (statusCode >= 400) {
      const truncatedBody = responseHead.length > 500 ? responseHead.substring(0, 500) + '...' : responseHead;
      console.error(`[${new Date().toISOString()}] [${requestId}] ERROR ${statusCode}: ${truncatedBody}`);
    }

    return originalEnd.call(this, chunk, encoding, callback);
  };

  next();
});

// Graceful stop for `deepai-router stop` (works even where lsof/ss are missing). The custom header
// cannot be sent by a web page without a CORS preflight, which this router never grants, and the guard
// above already rejects cross-site/foreign-Origin requests.
app.post('/api/shutdown', (req, res) => {
  if (req.headers['x-deepai-router-cli'] !== '1') {
    return res.status(403).json({ error: { message: 'Forbidden', type: 'forbidden' } });
  }
  res.json({ ok: true, message: 'Shutting down' });
  setTimeout(() => shutdown('API'), 100);
});

// Health endpoint
app.get('/health', (req, res) => {
  const activeAccount = getActiveAccount();
  res.json({
    ok: true,
    version: '1.0.0',
    paired: config.paired && !!activeAccount,
    account: activeAccount?.username || null,
    isPro: activeAccount?.isPro || false,
    models: 28,
    transport: config.transport ? { url: `http://127.0.0.1:${PORT}` } : null,
  });
});

// Dashboard page
app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

// Account Status - returns signed-in account info from the official backend
app.get('/api/account/status', async (req, res) => {
  try {
    const status = await getAccountStatus();
    res.json(status);
  } catch (e) {
    res.status(500).json({ signedIn: false, error: e.message });
  }
});

// Pair Account - initiates the official DeepAI browser-based PKCE auth flow
app.post('/api/account/pair', async (req, res) => {
  try {
    const result = await startPair();
    res.json({
      flowId: result.flowId,
      phase: result.phase,
      authorizationUrl: result.authorizationUrl,
      message: result.message || null,
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Pair callback - DeepAI redirects here after browser authentication
app.get('/api/account/pair/callback', async (req, res) => {
  try {
    const { callbackUrl } = req.query;
    if (!callbackUrl) {
      return res.status(400).send('Missing callbackUrl parameter');
    }
    const result = await completePair(callbackUrl);
    res.send(`
<!DOCTYPE html>
<html>
<head><title>DeepAI Pairing Complete</title></head>
<body>
  <h1>Pairing ${result.signedIn ? 'Successful' : 'Failed'}</h1>
  <p>${escapeHtml(result.message)}</p>
  <script>window.close()</script>
</body>
</html>
    `);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Respond to an in-progress browser authentication interaction (accept/decline)
app.post('/api/account/pair/respond', async (req, res) => {
  try {
    const { response } = req.body;
    const result = await respondToPair(response);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Cancel an in-progress pairing flow
app.post('/api/account/pair/cancel', async (req, res) => {
  try {
    const result = await cancelPair();
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Unpair Account - official logout, clears local account session
app.post('/api/account/unpair', async (req, res) => {
  try {
    const result = await unpair();
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pair flow state (for dashboard polling)
app.get('/api/account/pair/state', async (req, res) => {
  try {
    const state = await getPairFlowState();
    res.json(state);
  } catch (e) {
    res.status(500).json({ phase: 'idle', error: e.message });
  }
});

// Pairing flow - legacy token flow (preserved for backward compatibility)
// Reuses the existing transport token; pass {"rotate": true} to deliberately create a new one.
app.post('/api/pair', async (req, res) => {
  try {
    const transport = ensureTransport(req.body?.rotate === true);
    config.paired = true;
    saveConfig(config);

    // Use query parameter instead of hash fragment - hash fragments are never sent to server
    const pairingUrl = `http://127.0.0.1:${PORT}/pair?token=${transport.token}`;
    const qrCode = await QRCode.toDataURL(pairingUrl);

    res.json({
      pairingUrl,
      token: transport.token,
      qrCode,
      message: 'Open the pairing URL in your browser or scan the QR code'
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pairing callback - confirmation page for the link made by /api/pair.
// The token was already saved by /api/pair, so this route only CHECKS it and never sets one
// (a link from anywhere else must not be able to change the router's token).
app.get('/pair', (req, res) => {
  const token = req.query.token;
  if (!token) {
    return res.status(400).send('Missing token parameter');
  }
  if (!/^router_[0-9a-f]{48}$/.test(String(token))) {
    return res.status(400).send('Invalid token format');
  }
  if (!config.transport?.token || token !== config.transport.token) {
    return res.status(400).send('This pairing link is not current. Generate a new one from the dashboard.');
  }

  res.send(`
<!DOCTYPE html>
<html>
<head>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>DeepAI Pairing Complete</title>
  <style>
    body { font-family: system-ui; max-width: 600px; margin: 50px auto; padding: 20px; }
    .success { color: #10b981; }
    .token { background: #f3f4f6; padding: 15px; border-radius: 8px; font-family: monospace; word-break: break-all; }
    .btn { background: #3b82f6; color: white; padding: 10px 20px; border: none; border-radius: 6px; cursor: pointer; }
  </style>
</head>
<body>
  <h1>✅ Pairing Successful</h1>
  <p class="success">Your DeepAI account is now connected to the router.</p>
  <p>You can close this window and return to your terminal.</p>
  <p>Transport token:</p>
  <div class="token">${escapeHtml(token)}</div>
  <br>
  <button class="btn" onclick="window.close()">Close Window</button>
</body>
</html>
  `);
});

// Add (or update) an account by API key. /api/account/add is the legacy path, /api/accounts the current one.
async function addAccountHandler(req, res) {
  try {
    const { apiKey, username, isPro, label } = req.body || {};

    if (typeof apiKey !== 'string' || !apiKey.trim() || typeof username !== 'string' || !username.trim()) {
      return res.status(400).json({ error: 'apiKey and username required' });
    }

    config.accounts = config.accounts || {};
    let accountId = username.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const existing = config.accounts[accountId];
    if (existing && String(existing.username).toLowerCase() !== username.toLowerCase()) {
      // different name that maps to the same id (e.g. "a.b" and "a-b"): keep both
      accountId += '-' + crypto.randomBytes(2).toString('hex');
    } else if (existing) {
      // same account again (new API key): keep the previous one in a backup
      if (!backupConfig('before-replace-account')) {
        return res.status(500).json({ error: 'Could not back up the current config first, so nothing was changed.' });
      }
    }

    // Stable token: adding an account never changes the key saved in OpenCode
    const transport = ensureTransport();

    config.accounts[accountId] = {
      id: accountId,
      apiKey: apiKey.trim(),
      username,
      isPro: !!isPro,
      label: label || (isPro ? 'Pro' : 'Free'),
      pairedAt: new Date().toISOString(),
    };
    config.activeAccountId = accountId;
    config.paired = true;
    resetCheckIn();
    saveConfig(config);

    const pairingUrl = `http://127.0.0.1:${PORT}/pair?token=${transport.token}`;
    const qrCode = await QRCode.toDataURL(pairingUrl);

    res.json({
      success: true,
      account: {
        id: accountId,
        username,
        isPro: !!isPro,
        label: config.accounts[accountId].label,
      },
      pairingUrl,
      token: transport.token,
      qrCode,
      message: 'Account added. Open pairing URL to authorize.'
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
app.post('/api/account/add', addAccountHandler);

// Account management API endpoints

// Get all accounts
app.get('/api/accounts', (req, res) => {
  const accounts = getAllAccounts();
  const activeAccount = getActiveAccount();

  res.json({
    accounts,
    activeAccountId: config.activeAccountId,
    activeAccount: activeAccount ? {
      id: config.activeAccountId,
      username: activeAccount.username,
      isPro: activeAccount.isPro,
      label: activeAccount.label,
    } : null,
    transport: config.transport ? {
      url: config.transport.url,
      createdAt: config.transport.createdAt,
    } : null,
    checkIn: config.checkIn || null,
    theosBalance: null,
  });
});

// Get transport token for dashboard
app.get('/api/token', (req, res) => {
  if (!config.transport) {
    return res.status(404).json({ error: 'No transport configured' });
  }
  res.json({ token: config.transport.token });
});

// Get request logs for dashboard
app.get('/api/logs', (req, res) => {
  const logs = global.requestLogs || [];
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  res.json({ logs: logs.slice(0, limit) });
});

// Get active account info (backward compatibility)
app.get('/api/account', (req, res) => {
  const activeAccount = getActiveAccount();
  if (!activeAccount) {
    return res.status(404).json({ error: 'No account paired' });
  }

  res.json({
    paired: true,
    account: {
      username: activeAccount.username,
      isPro: activeAccount.isPro,
    },
    transport: config.transport ? {
      url: config.transport.url,
      createdAt: config.transport.createdAt,
    } : null,
    checkIn: config.checkIn || null,
    theosBalance: null,
  });
});

// Add a new account (pair)
app.post('/api/accounts', addAccountHandler);

// Switch active account
app.post('/api/accounts/switch', (req, res) => {
  const { accountId } = req.body || {};

  if (!accountId || !config.accounts?.[accountId]) {
    return res.status(404).json({ error: 'Account not found' });
  }

  config.activeAccountId = accountId;
  resetCheckIn();
  saveConfig(config);

  const account = config.accounts[accountId];
  res.json({
    success: true,
    activeAccountId: accountId,
    account: {
      id: accountId,
      username: account.username,
      isPro: account.isPro,
      label: account.label,
    }
  });
});

// Unpair account: removes the saved API key from this router.
// The previous config is copied to backups/ first (restore with: deepai-router restore).
app.post('/api/accounts/unpair', (req, res) => {
  const { accountId } = req.body || {};

  if (!accountId || !config.accounts?.[accountId]) {
    return res.status(404).json({ error: 'Account not found' });
  }

  const backup = backupConfig('before-unpair');
  if (!backup) {
    return res.status(500).json({ error: 'Could not back up the config first, so nothing was removed.' });
  }

  const wasActive = config.activeAccountId === accountId;

  delete config.accounts[accountId];

  // If we removed the active account, pick another or clear. The check-in belonged to the removed
  // account either way, so it is always dropped. The transport token is KEPT so OpenCode keeps working
  // and re-adding an account needs no reconfiguration.
  if (wasActive) {
    const remainingIds = Object.keys(config.accounts);
    config.activeAccountId = remainingIds.length > 0 ? remainingIds[0] : null;
    if (remainingIds.length === 0) config.paired = false;
    resetCheckIn();
  }

  saveConfig(config);

  res.json({
    success: true,
    message: 'Account unpaired successfully',
    activeAccountId: config.activeAccountId,
    backup,
  });
});

// Check if any account exists (for UI)
app.get('/api/account/exists', (req, res) => {
  const activeAccount = getActiveAccount();
  res.json({
    exists: !!activeAccount,
    username: activeAccount?.username || null,
    isPro: activeAccount?.isPro || false,
  });
});

// Detailed health check
app.get('/api/health/detailed', async (req, res) => {
  const services = {};
  const activeAccount = getActiveAccount();

  // Check headless server (DeepAI backend)
  let headlessServerOk = false;
  let headlessServerError = null;
  try {
    const response = await fetch(`${DEEPAI_API_ORIGIN}/deepai_code/theos`, {
      method: 'GET',
      headers: {
        'api-key': activeAccount?.apiKey || '',
        'X-DeepAI-Code-Theos': LANE,
        'X-DeepAI-Code-Instance': crypto.randomBytes(16).toString('hex'),
        'X-DeepAI-Code-Beacon': `v=${APP_VERSION};up=${Math.floor(process.uptime())};pi=1`,
        'X-DeepAI-Code-Machine': getMachineId(),
      },
      signal: AbortSignal.timeout(5000),
    });
    headlessServerOk = response.ok;
    if (!response.ok) {
      const errorText = await response.text();
      headlessServerError = `${response.status}: ${errorText.substring(0, 200)}`;
    }
  } catch (e) {
    headlessServerError = e.message;
  }

  // Check model transport (router itself)
  const transportOk = config.transport !== null;

  // Check router
  const routerOk = true; // If we're responding, router is running

  // Check OpenCode connectivity (if token matches)
  let opencodeOk = false;
  if (config.transport?.token) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
        headers: { 'Authorization': `Bearer ${config.transport.token}` },
        signal: AbortSignal.timeout(3000),
      });
      opencodeOk = response.ok;
    } catch (e) {
      opencodeOk = false;
    }
  }

  // Check account authentication (already declared above)
  const accountAuthOk = !!activeAccount && !!activeAccount.apiKey;

  // Check check-in status (same rule as real requests, so the dashboard never disagrees with them)
  const ciOk = checkInValid();

  services.deepaiBackend = {
    name: 'DeepAI Backend',
    healthy: headlessServerOk,
    error: headlessServerError,
  };

  services.modelTransport = {
    name: 'Model Transport',
    healthy: transportOk,
    error: transportOk ? null : 'No transport configured',
  };

  services.router = {
    name: 'DeepAI Router',
    healthy: routerOk,
    error: null,
  };

  services.opencode = {
    name: 'OpenCode Connectivity',
    healthy: opencodeOk,
    error: opencodeOk ? null : 'Cannot reach router API',
  };

  services.accountAuth = {
    name: 'Account Authentication',
    healthy: accountAuthOk,
    error: accountAuthOk ? null : 'No valid account paired',
  };

  services.checkIn = {
    name: 'Lane Check-In',
    healthy: ciOk,
    error: ciOk ? null : 'Check-in expired or not performed',
    nonce: checkInNonce ? checkInNonce.substring(0, 16) + '...' : null,
    secondsRemaining: ciOk ? Math.max(0, checkInSeconds - Math.floor((Date.now() - lastCheckIn) / 1000)) : 0,
  };

  const overallHealthy = Object.values(services).every(s => s.healthy);

  res.json({
    overall: overallHealthy ? 'healthy' : 'degraded',
    services,
    timestamp: new Date().toISOString(),
    router: {
      pid: process.pid,
      port: PORT,
      uptime: Math.floor(process.uptime()),
      memoryUsage: process.memoryUsage(),
    },
  });
});

// OpenCode-compatible endpoints
const WARN_REQUEST_BYTES = 196000; // reported upstream drop threshold (unverified)
const MAX_REQUEST_BYTES = parseInt(process.env.DEEPAI_MAX_REQUEST_BYTES || '0', 10); // 0 = off

// --- Anti-degeneration sampling (optional) ---
// Injects OpenAI-style frequency/presence penalties to reduce degenerate
// repetition loops. Enabled by default; set DEEPAI_ANTI_DEGEN=0 to disable.
const ANTI_DEGEN_ENABLED = !['0', 'false', 'no', 'off'].includes(
  String(process.env.DEEPAI_ANTI_DEGEN ?? '1').toLowerCase(),
);
const ANTI_DEGEN_DEFAULTS = {
  frequency_penalty: Number.parseFloat(process.env.DEEPAI_FREQUENCY_PENALTY ?? '0.3'),
  presence_penalty: Number.parseFloat(process.env.DEEPAI_PRESENCE_PENALTY ?? '0.15'),
};

function injectAntiDegenDefaults(body) {
  if (!ANTI_DEGEN_ENABLED || !body || typeof body !== 'object') return body;
  const out = { ...body };
  for (const [key, value] of Object.entries(ANTI_DEGEN_DEFAULTS)) {
    if (out[key] === undefined && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

// --- Repetition detector (response-side safety net) ---
// Catches degenerate loops even when upstream ignores sampling penalties.
// Looks for a tail pattern repeated consecutively in the decoded stream text.
function createRepetitionDetector({
  minChars = Number.parseInt(process.env.DEEPAI_REPETITION_MIN_CHARS ?? '12', 10),
  maxChars = Number.parseInt(process.env.DEEPAI_REPETITION_MAX_CHARS ?? '240', 10),
  repeatThreshold = Number.parseInt(process.env.DEEPAI_REPETITION_THRESHOLD ?? '8', 10),
  minTotalChars = Number.parseInt(process.env.DEEPAI_REPETITION_MIN_TOTAL ?? '240', 10),
  windowChars = Number.parseInt(process.env.DEEPAI_REPETITION_WINDOW ?? '6000', 10),
} = {}) {
  let text = '';
  let tripped = null;
  return {
    push(chunkText) {
      if (tripped) return tripped;
      text = (text + chunkText).slice(-windowChars);
      const lenMax = Math.min(maxChars, Math.floor(text.length / repeatThreshold));
      for (let len = minChars; len <= lenMax; len++) {
        const pattern = text.slice(-len);
        const effectiveThreshold = Math.max(repeatThreshold, Math.ceil(minTotalChars / len));
        if (text.length < len * effectiveThreshold) continue;
        let count = 1;
        let pos = text.length - len * 2;
        while (count < effectiveThreshold && pos >= 0) {
          if (text.slice(pos, pos + len) === pattern) {
            count++;
            pos -= len;
          } else {
            break;
          }
        }
        if (count >= effectiveThreshold) {
          tripped = { pattern: pattern.slice(0, 120), count, len };
          return tripped;
        }
      }
      return null;
    },
    get tripped() { return tripped; },
  };
}

function waitForDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.once('drain', done);
    res.once('close', done);
  });
}

app.post('/v1/chat/completions', async (req, res) => {
  if (!authenticate(req, res)) return;

  // Ensure we have an account configured
  const activeAccount = getActiveAccount();
  if (!activeAccount) {
    return res.status(503).json({ error: { message: 'DeepAI account not configured. Please pair your account first.', type: 'service_unavailable' } });
  }

  // Ensure check-in is valid (shared across concurrent requests)
  await ensureCheckIn(activeAccount);

  const rid = req.requestId;
  const ac = new AbortController();
  let finished = false;
  // If OpenCode cancels/retries, stop the upstream request too (no duplicate generations)
  res.on('close', () => {
    if (!finished) {
      ac.abort();
      console.log(`[${rid}] Client closed early; upstream request aborted`);
    }
  });

  const wantsStream = !!req.body?.stream;
  try {
    const reqBody = injectAntiDegenDefaults(req.body ?? {});
    const bodyText = JSON.stringify(reqBody);
    const bytes = Buffer.byteLength(bodyText);
    const model = reqBody?.model || 'unknown';

    console.log(`[${rid}] Request to model: ${model}, size: ${bytes} bytes, check-in header: ${checkInValid() ? 'yes' : 'NO'}, freq_penalty=${reqBody.frequency_penalty}, pres_penalty=${reqBody.presence_penalty}`);
    if (bytes > WARN_REQUEST_BYTES) {
      console.warn(`[${rid}] WARNING: request is ${bytes} bytes (> ${WARN_REQUEST_BYTES}); upstream may drop the start of the conversation`);
    }
    if (MAX_REQUEST_BYTES > 0 && bytes > MAX_REQUEST_BYTES) {
      finished = true;
      console.warn(`[${rid}] Rejected: ${bytes} bytes > DEEPAI_MAX_REQUEST_BYTES=${MAX_REQUEST_BYTES}`);
      return res.status(400).json({ error: {
        message: 'This conversation exceeds the context window. Compact it to continue.',
        type: 'context_length_exceeded',
        code: 'context_length_exceeded',
      } });
    }

    const response = await upstreamFetch(`${DEEPAI_MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...deepaiHeaders(activeAccount),
      },
      body: bodyText,
      signal: ac.signal,
      ...(upstreamDispatcher ? { dispatcher: upstreamDispatcher } : {}),
    });

    console.log(`[${rid}] Upstream response: ${response.status} ${response.statusText}`);

    // Upstream error: preserve status code and body
    if (!response.ok) {
      const errorBody = await response.text();
      console.error(`[${rid}] Upstream error ${response.status}: ${errorBody}`);
      finished = true;
      res.writeHead(response.status, {
        'Content-Type': response.headers.get('content-type') || 'application/json',
        'Cache-Control': 'no-cache',
      });
      res.end(errorBody);
      return;
    }

    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-cache',
    });

    let tail = '';
    const repetitionDetector = wantsStream ? createRepetitionDetector() : null;
    let repetitionTripped = null;
    if (response.body) {
      for await (const chunk of response.body) {
        const chunkText = Buffer.from(chunk).toString('utf8');
        tail = (tail + chunkText).slice(-1500);

        // Response-side repetition guard: abort upstream if the model enters a loop.
        if (repetitionDetector && !repetitionTripped) {
          // Extract delta content/tool-call args from SSE lines for cleaner detection; fall back to raw chunk.
          let deltaText = '';
          for (const line of chunkText.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const payload = line.slice(6).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const evt = JSON.parse(payload);
              const delta = evt?.choices?.[0]?.delta;
              if (typeof delta?.content === 'string' && delta.content) deltaText += delta.content;
              if (Array.isArray(delta?.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const args = tc?.function?.arguments;
                  if (typeof args === 'string' && args) deltaText += args;
                }
              }
            } catch {}
          }
          const hit = repetitionDetector.push(deltaText || chunkText);
          if (hit) {
            repetitionTripped = hit;
            console.warn(`[${rid}] Repetition detected: len=${hit.len} count>=${hit.count} pattern=${JSON.stringify(hit.pattern)}`);
            // Forward what we have, then terminate cleanly so the client doesn't hang.
            if (!res.writableEnded) {
              if (!res.write(chunk)) await waitForDrainOrClose(res);
              try {
                res.write(`data: ${JSON.stringify({ error: { message: 'Upstream generation entered a repetition loop and was terminated by deepai-router.', type: 'repetition_detected', code: 'repetition_detected' } })}\n\n`);
                res.write('data: [DONE]\n\n');
              } catch {}
            }
            finished = true;
            try { ac.abort(); } catch {}
            try { res.end(); } catch {}
            break;
          }
        }

        if (!res.writableEnded) {
          if (!res.write(chunk)) await waitForDrainOrClose(res);
        }
      }
    }
    if (!res.writableEnded) {
      finished = true;
      res.end();
    }

    // Diagnostics: why did generation stop? ("length" = cut off by output cap -> broken tool calls)
    const reasons = tail.match(/"finish_reason"\s*:\s*"([^"]+)"/g);
    const last = reasons ? reasons[reasons.length - 1].replace(/.*:\s*/, '') : 'n/a';
    console.log(`[${rid}] Stream complete, finish_reason=${last}${repetitionTripped ? ', terminated=repetition_detected' : ''}`);
    if (wantsStream && !tail.includes('[DONE]') && !repetitionTripped) {
      console.warn(`[${rid}] WARNING: stream ended without [DONE]`);
    }
  } catch (e) {
    if (ac.signal.aborted) return; // client went away; already logged
    console.error(`[${rid}] Proxy error:`, e.message, e.cause?.code || e.cause?.message || '');
    finished = true;
    if (!res.headersSent) {
      return res.status(502).json({ error: { message: e.message, type: 'bad_gateway' } });
    }
    // Headers already sent: never leave the client hanging on a half-finished response.
    if (wantsStream && !res.writableEnded) {
      try {
        res.write(`data: ${JSON.stringify({ error: { message: `Upstream stream terminated: ${e.message}`, type: 'upstream_stream_error' } })}\n\n`);
      } catch {}
      res.end();
    } else {
      res.destroy(); // non-stream body is incomplete: break the connection so the client sees an error
    }
  }
});

// Model list endpoint
app.get('/v1/models', async (req, res) => {
  if (!authenticate(req, res)) return;

  // Ensure we have an account configured
  const activeAccount = getActiveAccount();
  if (!activeAccount) {
    return res.status(503).json({ error: { message: 'DeepAI account not configured. Please pair your account first.', type: 'service_unavailable' } });
  }

  // Ensure check-in is valid
  await ensureCheckIn(activeAccount);

  try {
    // Fetch models from DeepAI
    const response = await fetch(`${DEEPAI_API_ORIGIN}/deepai_code/models`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...deepaiHeaders(activeAccount),
      },
      body: JSON.stringify({}),
      signal: timeoutSignal(),
    });

    if (response.ok) {
      const data = await response.json();
      if (Array.isArray(data?.providers?.deepai?.models)) {
        const models = data.providers.deepai.models.filter((m) => m && m.id);
        return res.json({
          object: 'list',
          data: models.map(m => ({
            id: `deepai/${m.id}`,
            object: 'model',
            owned_by: 'deepai',
          }))
        });
      }
    }
  } catch (e) {
    console.error('Failed to fetch models:', e.name === 'TimeoutError' ? `no answer within ${Math.round(TIMEOUT_MS / 1000)}s` : e.message);
  }

  // Fallback to hardcoded list
  const models = [
    "glm-5.3-flash", "deepseek-v4.1-flash", "mimo-2.6-flash", "qwen-3.8-flash",
    "minimax-m3.1-flash", "muse-ember", "solar-mini-4", "gpt-6-luna",
    "claude-haiku-5-5", "mimo-2.6-pro", "glyph-cluster", "deepai-cyber",
    "minimax-m3", "gpt-6.1-sol", "gemini-4-argon", "glm-5.3",
    "kimi-k3", "kimi-k3.1-pro", "gpt-6.1-terra", "muse-spark-1.3",
    "gemini-4-hydrogen", "gemini-4-carbon", "claude-sonnet-5-5", "claude-opus-5-5",
    "muse-wonder", "qwen-3.8-max-prime", "claude-fable-5-2", "gpt-6-astra"
  ];

  res.json({
    object: 'list',
    data: models.map(id => ({
      id: `deepai/${id}`,
      object: 'model',
      owned_by: 'deepai',
    }))
  });
});

// Models endpoint (Anthropic format)
app.get('/models', (req, res) => {
  res.redirect('/v1/models');
});

// Start server
const server = createServer(app);
// Idle keep-alive sockets default to 5s: clients reusing one get ECONNRESET and retry. Raise it.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 0;

// A long-running proxy must not die on a stray error in a background task
process.on('unhandledRejection', (r) => console.error('[unhandledRejection]', r));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

// Without this handler a busy port (second router, stale process) left a process that stayed alive
// but never listened, and `deepai-router start` still reported success. Fail loudly instead.
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n❌ Port ${PORT} is already in use. Another router is probably running: run "deepai-router stop" (or set PORT).`);
  } else {
    console.error(`\n❌ Server error: ${e.message}`);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`🚀 DeepAI Router running at http://127.0.0.1:${PORT}`);
  console.log(`📊 Dashboard: http://127.0.0.1:${PORT}`);
  console.log(`🔌 OpenCode endpoint: http://127.0.0.1:${PORT}/v1`);

  if (!config.paired) {
    console.log(`\n📱 To pair your DeepAI account:`);
    console.log(`   1. Open http://127.0.0.1:${PORT} in your browser`);
    console.log(`   2. Click "Pair Account" to generate a pairing link`);
    console.log(`   3. Open the link in your browser to authorize`);
  } else {
    const activeAccount = getActiveAccount();
    console.log(`\n✅ Already paired with account: ${activeAccount?.username || 'unknown'} (${activeAccount?.label || 'Free'})`);
  }

  // Start the official DeepAI backend (non-blocking), only now that we really own the port,
  // so a duplicate router can no longer spawn a second backend.
  if (process.env.DEEPAI_ROUTER_DISABLE_BACKEND !== 'true') {
    ensureBackendStarted().then((backendResult) => {
      if (!backendResult.alreadyRunning) {
        console.log(`\n🔧 Official DeepAI backend started (PID: ${backendResult.pid}, port ${BACKEND_PORT})`);
      } else {
        console.log(`\n🔧 Official DeepAI backend already running (PID: ${backendResult.pid})`);
      }
    }).catch((e) => {
      console.error(`\n⚠️  Could not start official DeepAI backend: ${e.message}`);
      console.error(`   Pair/Unpair and account status will be unavailable until the backend is running.`);
    });
  }

  // Auto-open dashboard
  if (process.env.AUTO_OPEN !== 'false') {
    open(`http://127.0.0.1:${PORT}`).catch(() => {});
  }
});

// Shutdown must never hang on a stuck cleanup: hard exit after 3 s.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => process.exit(0), 3000).unref();
  try { server.close(); } catch {}
  try { await stopAccountSession(); } catch {}
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
