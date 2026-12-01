import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as RpcSerialization from 'effect/rpc/RpcSerialization';

import WebSocket from 'ws';
import { DeepAIRpcGroup } from './rpc.mjs';

const BACKEND_PORT = 46310;
const BACKEND_BASE_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const BACKEND_WS_URL = `ws://127.0.0.1:${BACKEND_PORT}/ws`;
// Same home resolution as server.js / account.mjs (they must always agree on this directory)
const HOME = process.env.HOME || os.homedir() || '/root';
const DATA_DIR = path.join(HOME, '.deepai-router-backend');
const BOOTSTRAP_SECRET_FILE = path.join(DATA_DIR, '.bootstrap-secret');

// Per-call timeout for backend RPC calls (default 5 min, 0 = off). Same variable as server.js.
const TIMEOUT_MS = (() => {
  const v = Number(process.env.DEEPAI_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 0 ? v : 300000;
})();

function rpcError(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * DeepAI official backend in desktop runtime mode, headless.
 *
 * Supervisor spawns Electron's bundled binary in Node mode:
 *
 *   /opt/DeepAI Code/deepai-code \
 *     /opt/DeepAI Code/resources/app.asar/apps/server/dist/bin.mjs \
 *     --mode desktop --port 46310 --host 127.0.0.1 \
 *     --base-dir ~/.deepai-router-backend --cwd <router> \
 *     --bootstrap-fd 3 --no-browser --log-level Error
 *
 * Bootstrap credentials travel only over inherited file descriptor 3. They are
 * never written to router logs, dashboard responses, or git-tracked files.
 *
 * Returns a raw typed RPC client over Effect's JSON WebSocket RPC protocol:
 * POST /oauth/token (bootstrap token exchange) -> bearer token ->
 * POST /api/auth/websocket-ticket -> ticket ->
 * /ws?wsTicket=...&orchestrationProtocol=2 with Effect JSON RPC framing.
 */

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

export function readBootstrapSecret() {
  ensureDir(DATA_DIR);
  try {
    const existing = fs.readFileSync(BOOTSTRAP_SECRET_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  // Missing or empty: create it AND persist it, otherwise server.js and this module would
  // each end up with a different secret and the token exchange could never match.
  const secret = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(BOOTSTRAP_SECRET_FILE, secret, { mode: 0o600 });
  return secret;
}

/* Derive the current 12-hour window token from the secret. Matches the
 * installed backend's desktopBootstrapToken derivation. */
export function currentDesktopBootstrapToken(secret, nowMs = Date.now()) {
  const windowMs = 432e5;
  return crypto.createHmac('sha256', secret)
    .update(`t3-desktop-bootstrap:${Math.floor(nowMs / windowMs)}`)
    .digest('hex');
}

function isProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Guard against PID reuse: where /proc exists, the process must look like the DeepAI backend.
function pidLooksLikeBackend(pid) {
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return /deepai|bin\.mjs|46310/i.test(cmd);
  } catch { return true; } // no /proc (or no access): cannot tell, assume yes
}

function currentBackendPid() {
  try {
    const pid = Number(fs.readFileSync(path.join(DATA_DIR, 'backend.pid'), 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

export function backendProcessRunning() {
  const pid = currentBackendPid();
  return pid !== null && isProcessAlive(pid) && pidLooksLikeBackend(pid);
}

async function httpRequest(url, { method = 'GET', headers = {}, body } = {}, signal, ms = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const combined = AbortSignal.any([signal, controller.signal]);
  try {
    const res = await fetch(url, { method, headers, body, signal: combined });
    const text = await res.text();
    return { status: res.status, text };
  } finally { clearTimeout(timer); }
}

const httpGet = (url, signal, ms) => httpRequest(url, {}, signal, ms);
const httpPostForm = (url, body, signal, ms) => httpRequest(url, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body,
}, signal, ms);

async function waitForBackendReady(signal, ms = 60000) {
  const deadline = Date.now() + ms;
  const url = `${BACKEND_BASE_URL}/.well-known/t3/environment`;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('backend readiness aborted');
    try {
      const { status, text } = await httpGet(url, signal, 1500);
      if (status >= 200 && status < 300) {
        try { JSON.parse(text); } catch { return true; }
        return true;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('official backend did not become ready');
}

async function exchangeBootstrapToken(signal) {
  const credential = currentDesktopBootstrapToken(readBootstrapSecret());
  const params = new URLSearchParams();
  params.set('grant_type', 'urn:ietf:params:oauth:grant-type:token-exchange');
  params.set('subject_token', credential);
  params.set('subject_token_type', 'urn:t3:params:oauth:token-type:environment-bootstrap');
  params.set('requested_token_type', 'urn:ietf:params:oauth:token-type:access_token');
  params.set('scope', 'orchestration:read orchestration:operate settings:write providers:manage environment:maintain preview:operate diagnostics:read terminal:read terminal:operate source-control:write filesystem:read filesystem:write relay:read');
  params.set('client_label', 'deepai-router');
  params.set('client_device_type', 'desktop');

  const res = await httpPostForm(`${BACKEND_BASE_URL}/oauth/token`, params.toString(), signal, 10000);
  if (res.status >= 400) throw new Error(`bootstrap token exchange failed: ${res.status} ${res.text}`);
  try { return JSON.parse(res.text).access_token; } catch { throw new Error('bootstrap token exchange returned no access_token'); }
}

async function issueWebSocketTicket(bearerToken, signal) {
  if (!bearerToken) throw new Error('bootstrap token exchange returned no access_token');
  // Must be a bearer-authenticated POST (see handoff-001.md). A bare GET falls through to the
  // backend's web-UI fallback, which answers 200 with an HTML page ("<!doctype ..." is not valid JSON).
  const res = await httpRequest(`${BACKEND_BASE_URL}/api/auth/websocket-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerToken}` },
  }, signal, 10000);
  if (res.status >= 400) throw new Error(`websocket ticket failed: ${res.status} ${res.text.slice(0, 200)}`);
  let data;
  try { data = JSON.parse(res.text); } catch {
    throw new Error(`websocket ticket: backend answered HTTP ${res.status} with non-JSON (${res.text.slice(0, 40).replace(/\s+/g, ' ')}...)`);
  }
  const ticket = data?.ticket ?? data?.wsTicket;
  if (!ticket || typeof ticket !== 'string') throw new Error('websocket ticket response had no ticket');
  return ticket;
}

/**
 * Create a typed RPC client connected to the official backend WebSocket.
 *
 * Uses the installed `ws` package for the socket and Effect's official JSON
 * RPC serialization (`effect/rpc/RpcSerialization`). Each frame is one whole
 * JSON message (unframed JSON serialization).
 */
export async function makeRpcClient({ onClose } = {}) {
  const signal = new AbortController().signal;
  const token = await exchangeBootstrapToken(signal);
  const ticket = await issueWebSocketTicket(token, signal);
  const url = `${BACKEND_WS_URL}?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`;

  const ws = new WebSocket(url, [], { handshakeTimeout: 10000 });
  ws.binaryType = 'arraybuffer';

  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('close', () => reject(new Error('WebSocket closed before open')));
  });

  const serialization = RpcSerialization.json;
  const parser = serialization.makeUnsafe();
  const pending = new Map();
  let clientIdCounter = 0;
  let closed = false;

  const settle = (requestId) => {
    const entry = pending.get(requestId);
    if (!entry) return null;
    pending.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    return entry;
  };

  // A dropped socket must fail every waiting call and tell the owner to reconnect next time;
  // otherwise calls hang forever and the dead client stays cached.
  const markClosed = (reason) => {
    if (closed) return;
    closed = true;
    const err = rpcError(`backend connection closed${reason ? ` (${reason})` : ''}`, 'RPC_CLOSED');
    for (const id of [...pending.keys()]) settle(id)?.reject(err);
    try { onClose?.(); } catch {}
  };
  ws.on('close', (code) => markClosed(`code ${code}`));
  ws.on('error', (e) => markClosed(e?.message));

  ws.on('message', (data) => {
    let responses;
    try {
      let buffer = data;
      if (typeof buffer === 'string') buffer = Buffer.from(buffer);
      responses = parser.decode(buffer);
    } catch (e) {
      console.error('[backend-rpc] could not decode a frame:', e.message);
      return;
    }
    for (const response of responses) {
      const requestId = response.requestId;
      if (requestId === undefined) continue;
      const entry = settle(requestId);
      if (!entry) continue;
      if (response._tag === 'Exit') {
        if (response.exit._tag === 'Success') entry.resolve(response.exit.value);
        else entry.reject(new Error(JSON.stringify(response.exit.cause ?? response.exit)));
      } else if (response._tag === 'Defect') {
        entry.reject(new Error(`RPC defect: ${response.defect?.message ?? 'defect'}`));
      } else if (response._tag === 'ClientProtocolError') {
        entry.reject(new Error(`RPC protocol error: ${response.error?.reason?.message ?? response.error?.message}`));
      } else {
        entry.reject(new Error(`unexpected RPC response: ${response._tag}`));
      }
    }
  });

  // RPC_NOT_SENT = nothing reached the backend, so the caller may safely reconnect and retry.
  const send = (tag, payload) => new Promise((resolve, reject) => {
    if (closed || ws.readyState !== WebSocket.OPEN) {
      return reject(rpcError('backend connection is not open', 'RPC_NOT_SENT'));
    }
    const id = clientIdCounter++;
    const timer = TIMEOUT_MS > 0
      ? setTimeout(() => {
          if (settle(id)) reject(rpcError(`backend did not answer ${tag} within ${Math.round(TIMEOUT_MS / 1000)}s`, 'RPC_TIMEOUT'));
        }, TIMEOUT_MS)
      : null;
    pending.set(id, { resolve, reject, timer });
    try {
      ws.send(parser.encode({ _tag: 'Request', id, tag, payload, headers: [] }));
    } catch (e) {
      settle(id);
      reject(rpcError(e.message, 'RPC_NOT_SENT'));
    }
  });

  const client = {};
  for (const rpc of DeepAIRpcGroup.requests.values()) {
    client[rpc._tag] = async (payload) => send(rpc._tag, payload);
  }

  return {
    client,
    isOpen: () => !closed && ws.readyState === WebSocket.OPEN,
    close: () => { try { ws.close(); } catch {} },
  };
}

export const DEEPAI_INSTANCE_ID = 'deepai';
