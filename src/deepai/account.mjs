import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  readBootstrapSecret,
  currentDesktopBootstrapToken,
  backendProcessRunning,
  makeRpcClient,
  DEEPAI_INSTANCE_ID,
} from './backend-client.mjs';

const HOME = process.env.HOME || os.homedir() || '/root';
const BACKEND_DIR = path.join(HOME, '.deepai-router-backend');
const ACCOUNT_STATE_FILE = path.join(BACKEND_DIR, 'router-account-state.json');

/**
 * DeepAI account module — single active account per router session.
 *
 * Wraps the official backend's provider-auth RPC operations:
 *   provider.auth.start   -> returns authorization URL for browser login
 *   provider.auth.respond -> accept/decline browser interaction
 *   provider.auth.complete -> complete via loopback callback URL
 *   provider.auth.cancel   -> cancel an in-progress flow
 *   provider.auth.logout   -> official Unpair (clears account session)
 *   deepai.account status  -> read account metadata (username, isPro, Theos)
 *
 * All secrets (bootstrap token/secret, bearer token, WebSocket ticket) stay
 * inside the supervisor module and never reach the dashboard or logs.
 */

function loadAccountState() {
  try {
    if (fs.existsSync(ACCOUNT_STATE_FILE)) {
      return JSON.parse(fs.readFileSync(ACCOUNT_STATE_FILE, 'utf8'));
    }
  } catch {}
  return null;
}

function saveAccountState(state) {
  fs.mkdirSync(path.dirname(ACCOUNT_STATE_FILE), { recursive: true });
  fs.writeFileSync(ACCOUNT_STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

function clearAccountState() {
  try { fs.unlinkSync(ACCOUNT_STATE_FILE); } catch {}
}

// server.js registers how to start the official backend and what went wrong last time,
// so sign-in can start it on demand and the dashboard can show the real reason.
let backendHooks = { start: null, lastError: () => null, starting: () => false };
export function registerBackendHooks(hooks) {
  backendHooks = { ...backendHooks, ...hooks };
}

// A refused connection used to surface as the bare text "fetch failed".
function friendlyBackendError(e) {
  const code = e?.cause?.code || e?.code;
  if (e?.message === 'fetch failed' || ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH'].includes(code)) {
    const err = new Error("Can't reach the official DeepAI backend (port 46310). It is probably not running; check `deepai logs`.");
    err.code = 'BACKEND_UNREACHABLE';
    return err;
  }
  return e;
}

let rpcClient = null;
let rpcPromise = null;

// One shared client. If the backend socket dies, the next call reconnects instead of
// failing forever on a dead cached client; concurrent callers share one connection attempt.
async function getRpcClient() {
  if (rpcClient && rpcClient.isOpen()) return rpcClient;
  rpcClient = null;
  if (!rpcPromise) {
    let created = null;
    rpcPromise = makeRpcClient({ onClose: () => { if (rpcClient === created) rpcClient = null; } })
      .then((c) => { created = c; rpcClient = c; return c; })
      .catch((e) => { throw friendlyBackendError(e); })
      .finally(() => { rpcPromise = null; });
  }
  return rpcPromise;
}

async function closeRpcClient() {
  if (rpcClient) {
    try { rpcClient.close(); } catch {}
    rpcClient = null;
  }
}

// Calls one RPC. Only when the request provably never left (RPC_NOT_SENT) it reconnects and
// retries once; a request that may have reached the backend (e.g. logout) is never repeated.
async function rpc(tag, payload) {
  for (let attempt = 0; ; attempt++) {
    const c = await getRpcClient();
    try {
      return await c.client[tag](payload);
    } catch (e) {
      if (e?.code === 'RPC_NOT_SENT' && attempt === 0) {
        if (rpcClient === c) rpcClient = null;
        try { c.close(); } catch {}
        continue;
      }
      throw e;
    }
  }
}

// Makes sure the official backend is up (starting it, or waiting for a start already in progress).
// It used to do nothing, so Sign in talked to a backend that was never started ("fetch failed").
export async function ensureBackendRunning() {
  if (backendHooks.starting()) {
    await backendHooks.start();
    return { started: true };
  }
  if (backendProcessRunning()) return { started: true };
  if (!backendHooks.start) throw new Error('The official DeepAI backend is not running.');
  await backendHooks.start();
  return { started: true };
}

export async function stopAccountSession() {
  closeRpcClient();
  clearAccountState();
}

export async function getAccountStatus() {
  const notRunning = () => ({
    signedIn: false, username: null, isPro: false, theosBalance: null,
    backendRunning: false,
    backendStarting: !!backendHooks.starting(),
    backendError: backendHooks.lastError() || null,
  });
  if (!backendProcessRunning()) return notRunning();
  let result;
  try {
    result = await rpc('deepai.account', { action: 'status' });
  } catch (e) {
    if (backendHooks.starting()) return notRunning(); // still booting: not an error
    throw e;
  }
  const status = result?.status;
  if (!status) throw new Error('backend returned no account status');
  return {
    backendRunning: true,
    signedIn: !!status.signedIn,
    username: status.username || null,
    isPro: !!status.isPro,
    theosBalance: status.allowance?.balance ?? null,
    cloudSyncEnabled: !!status.cloudSyncEnabled,
    allowanceStale: !!status.allowanceStale,
    accountRecovery: status.accountRecovery || null,
  };
}

// The sign-in link can sit in state.authorizationUrl or inside the browser interaction.
function pickAuthUrl(s) {
  if (!s) return null;
  if (s.authorizationUrl) return s.authorizationUrl;
  const i = s.interaction;
  if (i && typeof i === 'object') return i.url || i.authorizationUrl || null;
  return null;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const AUTH_URL_WAIT_MS = 12000;

export async function startPair() {
  if (backendProcessRunning() && (await getAccountStatus()).signedIn) {
    throw new Error('An account is already paired. Unpair first before pairing another account.');
  }

  await ensureBackendRunning();
  const instanceId = DEEPAI_INSTANCE_ID;

  const startInput = { instanceId, methodId: 'deepai', callbackMode: 'server' };
  let state = await rpc('provider.auth.start', startInput);

  // The first answer is often just { phase: 'starting', message: 'Starting sign-in.' } with no link yet.
  // Asking again (what a page refresh + second click used to do) returns the flow with its link,
  // so wait here until the link exists instead of handing the dashboard a bare message.
  const deadline = Date.now() + AUTH_URL_WAIT_MS;
  while (!pickAuthUrl(state) && Date.now() < deadline) {
    if (state.phase === 'failed') throw new Error(state.message || 'DeepAI sign-in failed to start.');
    if (!['idle', 'starting', 'waiting'].includes(state.phase)) break;
    await sleep(800);
    try {
      state = await rpc('provider.auth.start', startInput);
    } catch {
      break; // keep the last good state; the dashboard offers "Try again"
    }
  }
  const authorizationUrl = pickAuthUrl(state);

  // Keep what the dashboard and respond/complete need: the interaction id (NOT the flow id),
  // the phase, and the sign-in link. None of these are secrets (the link is shown to the user anyway).
  saveAccountState({
    instanceId,
    flowId: state.flowId || null,
    interactionId: state.interaction?.id || null,
    phase: state.phase || 'waiting',
    authorizationUrl,
    message: state.message || null,
    pairingStartedAt: new Date().toISOString(),
  });

  return {
    flowId: state.flowId || null,
    phase: state.phase,
    authorizationUrl,
    message: state.message || null,
    interaction: state.interaction || null,
  };
}

export async function respondToPair(response) {
  const state = loadAccountState();
  if (!state || !state.flowId) throw new Error('No active pairing flow. Start Pair first.');

  // Accept the short forms 'accept' / 'decline' as well as the full {type:'browser', action} object.
  const normalized = (response === 'accept' || response === 'decline')
    ? { type: 'browser', action: response }
    : response;
  const result = await rpc('provider.auth.respond', {
    instanceId: DEEPAI_INSTANCE_ID,
    flowId: state.flowId,
    interactionId: state.interactionId || state.flowId,
    response: normalized,
  });

  saveAccountState({
    ...state,
    phase: result.phase,
    flowId: result.flowId || null,
    authorizationUrl: pickAuthUrl(result) || state.authorizationUrl || null,
    message: result.message || null,
  });

  return {
    phase: result.phase,
    authorizationUrl: pickAuthUrl(result),
    message: result.message || null,
    signedIn: result.phase === 'succeeded',
  };
}

export async function cancelPair() {
  const state = loadAccountState();
  if (!state || !state.flowId) return { phase: 'idle', message: 'No active pairing flow.' };

  const result = await rpc('provider.auth.cancel', {
    instanceId: DEEPAI_INSTANCE_ID,
    flowId: state.flowId,
  });

  clearAccountState();
  return { phase: result.phase, message: result.message || 'Pairing cancelled.' };
}

export async function completePair(callbackUrl) {
  const state = loadAccountState();
  if (!state || !state.flowId) throw new Error('No active pairing flow to complete.');

  const result = await rpc('provider.auth.complete', {
    instanceId: DEEPAI_INSTANCE_ID,
    flowId: state.flowId,
    callbackUrl,
  });

  const signedIn = result.phase === 'succeeded';
  if (signedIn) {
    saveAccountState({ ...state, phase: result.phase, signedIn: true, pairedAt: new Date().toISOString() });
  } else {
    saveAccountState({ ...state, phase: result.phase });
  }

  return {
    phase: result.phase,
    message: result.message || null,
    signedIn,
  };
}

export async function unpair() {
  const state = loadAccountState();

  if (backendProcessRunning()) {
    try {
      await rpc('provider.auth.logout', { instanceId: DEEPAI_INSTANCE_ID });
    } catch (e) {
      // Logout may fail if already logged out; still clear local state.
    }
  }

  clearAccountState();
  return { signedIn: false, message: 'Account unpaired through official logout.' };
}

// True only while a sign-in is genuinely in progress (started in the last 15 minutes and not
// finished). server.js uses this to let DeepAI's browser redirect reach the callback route.
export function hasActivePairFlow() {
  const state = loadAccountState();
  if (!state || !state.flowId) return false;
  if (['succeeded', 'failed', 'cancelled'].includes(state.phase)) return false;
  const started = Date.parse(state.pairingStartedAt || '');
  return Number.isFinite(started) && Date.now() - started < 15 * 60 * 1000;
}

export async function getPairFlowState() {
  const state = loadAccountState();
  if (!state) return { phase: 'idle', flowId: null };
  return {
    phase: state.phase || 'idle',
    flowId: state.flowId || null,
    authorizationUrl: state.authorizationUrl || null,
    message: state.message || null,
    signedIn: !!state.signedIn,
  };
}

export async function getProviderConfig() {
  if (!backendProcessRunning()) return null;
  return await rpc('server.getConfig', {});
}
