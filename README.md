# DeepAI Router

A standalone server that connects OpenCode to your DeepAI account with a web dashboard for pairing and authorization management.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                    DeepAI Router (port 41200)                       │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │  Web Dashboard                                              │   │
│  │  - Pair account via OAuth-style /pair#token=... flow        │   │
│  │  - View connection status, models, activity log             │   │
│  └─────────────────────────────────────────────────────────────┘   │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │  Model Transport Proxy                                      │   │
│  │  - Forwards requests to https://api.deepai.org/deepai_code  │   │
│  │  - Adds lane headers (Theos=8, beacon, machine, check-in)   │   │
│  │  - Handles automatic check-in renewal                       │   │
│  └─────────────────────────────────────────────────────────────┘   │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │  OpenAI-Compatible API (/v1/*)                              │   │
│  │  - /v1/chat/completions  - OpenAI streaming format          │   │
│  │  - /v1/models              - Model list (28 DeepAI models)  │   │
│  └─────────────────────────────────────────────────────────────┘   │
└────────────────────────────────┬────────────────────────────────────┘
                                 │ (Bearer token auth)
                                 ▼
┌─────────────────────────────────────────────────────────────────────┐
│                          OpenCode                                    │
│  - Configured: baseURL=http://127.0.0.1:41200/v1                    │
│  - 28 DeepAI models with deepai/ prefix                             │
│  - Default: deepai/deepseek-v4.1-flash                              │
└─────────────────────────────────────────────────────────────────────┘
```

## Quick Start

```bash
# Start the router
/mnt/deepai-router/deepai-router start

# Check status
/mnt/deepai-router/deepai-router status

# View logs
/mnt/deepai-router/deepai-router logs

# Stop the router
/mnt/deepai-router/deepai-router stop
```

## Pairing Your DeepAI Account

1. **Start the router**: `/mnt/deepai-router/deepai-router start`
2. **Open the dashboard**: http://127.0.0.1:41200
3. **Click "Generate Pairing Link"** - this creates a one-time token
4. **Open the pairing URL in your browser** - this authorizes the router
5. **Done!** The router now has access to your DeepAI account

### Manual Pairing (CLI)
```bash
/mnt/deepai-router/deepai-router pair
```

## OpenCode Configuration

The router provides an OpenAI-compatible endpoint at:
```
http://127.0.0.1:41200/v1
```

OpenCode config (`~/.config/opencode/opencode.jsonc`):
```json
{
  "providers": {
    "deepai": {
      "name": "DeepAI",
      "env": ["DEEPAI_API_KEY"],
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:41200/v1",
        "apiKey": "{env:DEEPAI_API_KEY}"
      },
      "models": { ... }
    }
  }
}
```

Set the API key to the router's transport token (shown after pairing):
```bash
export DEEPAI_API_KEY="router_xxxxxxxxxxxxxxxxxxxxxxxx"
```

## Available Models (28)

All DeepAI account models are accessible:

**Free Models (0 theos):**
- `deepai/glm-5.3-flash`
- `deepai/deepseek-v4.1-flash`
- `deepai/mimo-2.6-flash`
- `deepai/qwen-3.8-flash`
- `deepai/minimax-m3.1-flash`
- `deepai/muse-ember`
- `deepai/solar-mini-4`
- `deepai/gpt-6-luna`
- `deepai/claude-haiku-5-5`
- `deepai/mimo-2.6-pro`
- `deepai/glyph-cluster`
- `deepai/deepai-cyber`

**Premier Models (theos cost):**
- `deepai/minimax-m3` (2 theos)
- `deepai/gpt-6.1-sol` (10 theos)
- `deepai/gemini-4-argon` (10 theos)
- `deepai/glm-5.3` (3 theos)
- `deepai/kimi-k3` (3 theos)
- `deepai/kimi-k3.1-pro` (3 theos)
- `deepai/gpt-6.1-terra` (5 theos)
- `deepai/muse-spark-1.3` (6 theos)
- `deepai/gemini-4-hydrogen` (8 theos)
- `deepai/gemini-4-carbon` (10 theos)
- `deepai/claude-sonnet-5-5` (10 theos)
- `deepai/claude-opus-5-5` (15 theos)
- `deepai/muse-wonder` (15 theos)
- `deepai/qwen-3.8-max-prime` (15 theos)
- `deepai/claude-fable-5-2` (20 theos)
- `deepai/gpt-6-astra` (50 theos, Responses API)

## Commands

| Command | Description |
|---------|-------------|
| `deepai-router start` | Start the router |
| `deepai-router stop` | Stop the router |
| `deepai-router restart` | Restart the router |
| `deepai-router status` | Show status and health |
| `deepai-router logs` | Follow logs |
| `deepai-router pair` | Generate pairing link |
| `deepai-router checkin` | Trigger manual check-in |
| `deepai-router models` | List available models |

## How It Works

### Authentication Flow
1. **Pairing**: Dashboard generates a token → opens `/pair#token=...` in browser
2. **Authorization**: User signs in on DeepAI → router receives token
3. **Transport**: Router uses account's API key + lane headers for all requests

### Lane Headers (Required by DeepAI)
- `X-DeepAI-Code-Theos: 8` (lane version)
- `X-DeepAI-Code-Instance: <random>` (per-request)
- `X-DeepAI-Code-Beacon: v=0.3.52;up=<uptime>;pi=1`
- `X-DeepAI-Code-Machine: <sha256(machine-id)>`
- `X-DeepAI-Code-Check-In: <nonce>` (auto-renewed)

### Automatic Check-In
- Router performs `/theos` check-in every ~10 minutes
- Check-in provides a nonce valid for ~600 seconds
- Automatically retries on expiration before requests

## Files

```
/mnt/deepai-router/
├── deepai-router          # Management script
├── package.json           # Node dependencies
├── src/
│   ├── server.js          # Main server (Express + WS)
│   └── public/
│       └── index.html     # Dashboard UI
└── README.md

/root/.deepai-router/
├── config.json            # Persistent config (account, token, check-in)
├── router.pid             # Process ID
└── router.log             # Logs
```

## Background Operation (Android/Termux)

- Uses `nohup` for process survival
- For background execution when screen off: `termux-wake-lock`
- Binds to `127.0.0.1` only (no public exposure)

## Troubleshooting

**Router won't start:**
```bash
# Check for port conflicts
lsof -i :41200

# Check logs
/mnt/deepai-router/deepai-router logs
```

**"Lane version unsupported" error:**
- The router uses DeepAI app version 0.3.52
- Update `APP_VERSION` env var if DeepAI updates

**Check-in failures:**
```bash
# Manual check-in
/mnt/deepai-router/deepai-router checkin

# Or restart router to force fresh check-in
/mnt/deepai-router/deepai-router restart
```

**Models not loading:**
```bash
# List models via CLI
/mnt/deepai-router/deepai-router models
```

## Testing

```bash
# Test chat completion via curl
curl -X POST http://127.0.0.1:41200/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"Hello"}]}'

# Test via OpenCode
/root/.opencode/bin/opencode run --model deepai/deepseek-v4.1-flash "Reply with exactly: DEEPAI CONNECTION OK"
```