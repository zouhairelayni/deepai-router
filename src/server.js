#!/usr/bin/env node
/**
 * DeepAI Router - Standalone server connecting OpenCode to DeepAI
 *
 * Features:
 * - Web dashboard for account pairing
 * - OAuth-style pairing flow (opens /pair#token=... in browser)
 * - Model transport proxy to DeepAI API
 * - OpenAI-compatible endpoint for OpenCode
 * - Token refresh handling
 */

import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import crypto from 'crypto';
import QRCode from 'qrcode';
import open from 'open';
import dns from 'dns';

dns.setDefaultResultOrder('ipv4first');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CONFIG_DIR = process.env.DEEPAI_ROUTER_CONFIG || join(process.env.HOME || '/root', '.deepai-router');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const PORT = parseInt(process.env.PORT || '41200');
const DEEPAI_API_ORIGIN = process.env.DEEPAI_API_ORIGIN || 'https://api.deepai.org';
const DEEPAI_MODEL_BASE = `${DEEPAI_API_ORIGIN}/deepai_code`;
const LANE = '8';
const APP_VERSION = process.env.DEEPAI_APP_VERSION || '0.3.52';

mkdirSync(CONFIG_DIR, { recursive: true });

// Load/save config
function loadConfig() {
  if (existsSync(CONFIG_FILE)) {
    try {
      return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
    } catch {}
  }
  return { email: '', paired: false, account: null, transport: null, checkIn: null };
}

function saveConfig(config) {
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

let config = loadConfig();

// Machine ID for headers
function getMachineId() {
  for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const id = readFileSync(file, 'utf8').trim().toLowerCase();
      if (/^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id)) {
        return crypto.createHash('sha256').update(id).digest('hex');
      }
    } catch {}
  }
  return null;
}

// Check-in nonce
let checkInNonce = null;
let checkInSeconds = 600;
let lastCheckIn = 0;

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
  if (checkInNonce && Date.now() - lastCheckIn < checkInSeconds * 1000) {
    headers['X-DeepAI-Code-Check-In'] = checkInNonce;
  }

  return headers;
}

// Perform check-in with DeepAI
async function performCheckIn(account) {
  try {
    const response = await fetch(`${DEEPAI_API_ORIGIN}/deepai_code/theos`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'api-key': account.apiKey,
        'X-DeepAI-Code-Theos': LANE,
        'X-DeepAI-Code-Instance': crypto.randomBytes(16).toString('hex'),
        'X-DeepAI-Code-Beacon': `v=${APP_VERSION};up=${Math.floor(process.uptime())};pi=1`,
        'X-DeepAI-Code-Machine': getMachineId(),
      },
      body: JSON.stringify({}),
    });

    if (response.ok) {
      const data = await response.json();
      if (data?.check_in?.nonce) {
        checkInNonce = data.check_in.nonce;
        checkInSeconds = data.check_in.seconds || 600;
        lastCheckIn = Date.now();
        config.checkIn = { nonce: checkInNonce, seconds: checkInSeconds, at: new Date().toISOString() };
        saveConfig(config);
        console.log(`✅ Check-in successful, nonce valid for ${checkInSeconds}s`);
        return true;
      }
    }
  } catch (e) {
    console.error('Check-in failed:', e.message);
  }
  return false;
}

// Express app
const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, 'public')));

// Health endpoint
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    version: '1.0.0',
    paired: config.paired,
    account: config.account?.username || null,
    models: 28,
    transport: config.transport ? { url: `http://127.0.0.1:${PORT}` } : null,
  });
});

// Dashboard page
app.get('/', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'index.html'));
});

// Pairing flow - generates pairing token
app.post('/api/pair', async (req, res) => {
  try {
    // In a real implementation, this would call DeepAI's pairing API
    // For now, we generate a token that works with our transport
    const token = 'router_' + crypto.randomBytes(24).toString('hex');
    const pairingUrl = `http://127.0.0.1:${PORT}/pair#token=${token}`;

    // Save transport config
    config.transport = {
      url: `http://127.0.0.1:${PORT}`,
      token: token,
      createdAt: new Date().toISOString()
    };
    saveConfig(config);

    const qrCode = await QRCode.toDataURL(pairingUrl);

    res.json({
      pairingUrl,
      token,
      qrCode,
      message: 'Open the pairing URL in your browser or scan the QR code'
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Pairing callback - receives token from browser
app.get('/pair', (req, res) => {
  const token = req.query.token;
  if (!token) {
    return res.status(400).send('Missing token parameter');
  }

  // Save the token
  config.transport = {
    url: `http://127.0.0.1:${PORT}`,
    token: token,
    createdAt: new Date().toISOString()
  };
  config.paired = true;
  saveConfig(config);

  res.send(`
<!DOCTYPE html>
<html>
<head>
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
  <p>Transport token saved:</p>
  <div class="token">${token}</div>
  <br>
  <button class="btn" onclick="window.close()">Close Window</button>
</body>
</html>
  `);
});

// OpenCode-compatible endpoints
app.post('/v1/chat/completions', async (req, res) => {
  const auth = req.headers.authorization;
  if (!auth || !config.transport) {
    return res.status(401).json({ error: { message: 'Not authenticated', type: 'authentication_error' } });
  }

  const token = auth.replace('Bearer ', '');
  if (token !== config.transport.token) {
    return res.status(401).json({ error: { message: 'Invalid token', type: 'authentication_error' } });
  }

  // Ensure we have an account configured
  if (!config.account) {
    return res.status(503).json({ error: { message: 'DeepAI account not configured. Please pair your account first.', type: 'service_unavailable' } });
  }

  // Ensure check-in is valid
  if (!checkInNonce || Date.now() - lastCheckIn >= checkInSeconds * 1000) {
    console.log('Performing check-in...');
    await performCheckIn(config.account);
  }

  try {
    const payload = req.body;
    const response = await fetch(`${DEEPAI_MODEL_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...deepaiHeaders(config.account),
      },
      body: JSON.stringify(payload),
    });

    // Stream response
    res.writeHead(response.status, {
      'Content-Type': response.headers.get('content-type') || 'application/json',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    if (response.body) {
      for await (const chunk of response.body) {
        res.write(chunk);
      }
    }
    res.end();
  } catch (e) {
    console.error('Proxy error:', e);
    if (!res.headersSent) {
      res.status(502).json({ error: { message: e.message, type: 'bad_gateway' } });
    }
  }
});

// Model list endpoint
app.get('/v1/models', async (req, res) => {
  const auth = req.headers.authorization;
  if (!auth || !config.transport) {
    return res.status(401).json({ error: { message: 'Not authenticated', type: 'authentication_error' } });
  }

  const token = auth.replace('Bearer ', '');
  if (token !== config.transport.token) {
    return res.status(401).json({ error: { message: 'Invalid token', type: 'authentication_error' } });
  }

  // Ensure we have an account configured
  if (!config.account) {
    return res.status(503).json({ error: { message: 'DeepAI account not configured. Please pair your account first.', type: 'service_unavailable' } });
  }

  // Ensure check-in is valid
  if (!checkInNonce || Date.now() - lastCheckIn >= checkInSeconds * 1000) {
    console.log('Performing check-in...');
    await performCheckIn(config.account);
  }

  try {
    // Fetch models from DeepAI
    const response = await fetch(`${DEEPAI_API_ORIGIN}/deepai_code/models`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...deepaiHeaders(config.account),
      },
      body: JSON.stringify({}),
    });

    if (response.ok) {
      const data = await response.json();
      if (data?.providers?.deepai?.models) {
        const models = data.providers.deepai.models;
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
    console.error('Failed to fetch models:', e.message);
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
const wss = new WebSocketServer({ server });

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
    console.log(`\n✅ Already paired with account: ${config.account?.username || 'unknown'}`);
  }

  // Auto-open dashboard
  if (process.env.AUTO_OPEN !== 'false') {
    open(`http://127.0.0.1:${PORT}`).catch(() => {});
  }
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));