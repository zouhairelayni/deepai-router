# DeepAI Router

A standalone server that connects OpenCode to your DeepAI account with a web dashboard for pairing and authorization management.

[![GitHub](https://img.shields.io/github/license/zouhairelayni/deepai-router)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-18%2B-green)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Android%20%7C%20Termux-blue)](https://github.com/zouhairelayni/deepai-router)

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
│  - Auto-configured: baseURL=http://127.0.0.1:41200/v1               │
│  - 28 DeepAI models with deepai/ prefix                             │
│  - Default: deepai/deepseek-v4.1-flash                              │
└─────────────────────────────────────────────────────────────────────┘
```

## Quick Start

### One-Line Install (Recommended)

```bash
git clone https://github.com/zouhairelayni/deepai-router.git
cd deepai-router
./install.sh
```

Then start and use:

```bash
# Start the router (auto-configures OpenCode)
deepai-router start

# Open dashboard to pair your account
# http://127.0.0.1:41200

# Use OpenCode normally
opencode run --model deepai/deepseek-v4.1-flash "Hello"
```

### Manual Install

```bash
git clone https://github.com/zouhairelayni/deepai-router.git
cd deepai-router
npm install
# Copy deepai-router to your PATH or use ./deepai-router directly
```

## Pairing Your DeepAI Account

1. **Start the router**: `deepai-router start`
2. **Open the dashboard**: http://127.0.0.1:41200
3. **Click "Generate Pairing Link"** - creates a one-time token
4. **Open the pairing URL in your browser** - authorizes the router
5. **Done!** Router now has access to your DeepAI account

### Manual Pairing (CLI)
```bash
deepai-router pair
```

## Commands

| Command | Description |
|---------|-------------|
| `deepai-router start` | Start router (auto-configures OpenCode) |
| `deepai-router stop` | Stop router (cleans up port) |
| `deepai-router restart` | Restart router |
| `deepai-router status` | Show status and health |
| `deepai-router logs` | Follow logs |
| `deepai-router pair` | Generate pairing link |
| `deepai-router checkin` | Trigger manual check-in |
| `deepai-router models` | List all 28 models |
| `deepai-router-wake` | Termux wake-lock helper (Android) |

All commands work **from any directory** after installation.

## OpenCode Integration

The router auto-configures OpenCode on every `start`:

```json
// ~/.config/opencode/opencode.jsonc (auto-updated)
{
  "providers": {
    "deepai": {
      "settings": {
        "baseURL": "http://127.0.0.1:41200/v1",
        "apiKey": "router_xxxxxxxxxxxxxxxxxxxx"
      }
    }
  }
}
```

Just run `opencode` normally - all 28 models available with `deepai/` prefix.

## Available Models (28)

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

## How It Works

### Authentication Flow
1. **Pairing**: Dashboard generates token → opens `/pair#token=...` in browser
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

## Configuration

### Environment Variables
```bash
export PORT=41200                    # Router port (default: 41200)
export DEEPAI_API_ORIGIN=https://api.deepai.org
export DEEPAI_APP_VERSION=0.3.52     # DeepAI app version for beacon
export DEEPAI_ROUTER_DIR=/path/to/deepai-router
export DEEPAI_CONFIG_DIR=$HOME/.deepai-router
```

### Config File (`~/.deepai-router/config.json`)
```json
{
  "email": "your@email.com",
  "paired": true,
  "account": {
    "apiKey": "your-deepai-api-key",
    "username": "yourusername",
    "isPro": false
  },
  "transport": {
    "url": "http://127.0.0.1:41200",
    "token": "router_xxxxxxxxxxxx",
    "createdAt": "2024-01-01T00:00:00.000Z"
  },
  "checkIn": { "nonce": "...", "seconds": 600, "at": "..." }
}
```

## Files

```
deepai-router/
├── deepai-router          # Management script (installed to ~/.local/bin)
├── install.sh             # Installation script
├── package.json           # Node dependencies
├── README.md              # This file
├── src/
│   ├── server.js          # Main server (Express + WebSocket)
│   └── public/
│       └── index.html     # Dashboard UI with QR code pairing
└── node_modules/

~/.deepai-router/
├── config.json            # Persistent config (account, token, check-in)
├── router.pid             # Process ID
└── router.log             # Logs
```

## Background Operation (Android/Termux)

- Uses `nohup` for process survival
- For background execution when screen off: `termux-wake-lock`
- Binds to `127.0.0.1` only (no public exposure)

### Termux Setup
```bash
# Keep router alive in background
deepai-router-wake
deepai-router start

# Or add to ~/.bashrc for auto wake-lock
echo "deepai-router-wake" >> ~/.bashrc
```

## Troubleshooting

**Router won't start:**
```bash
# Check for port conflicts
lsof -i :41200

# Check logs
deepai-router logs
```

**"Lane version unsupported" error:**
- The router uses DeepAI app version 0.3.52
- Update `DEEPAI_APP_VERSION` env var if DeepAI updates

**Check-in failures:**
```bash
# Manual check-in
deepai-router checkin

# Or restart router to force fresh check-in
deepai-router restart
```

**Models not loading:**
```bash
# List models via CLI
deepai-router models
```

**Port already in use:**
```bash
# Force cleanup
lsof -ti :41200 | xargs -r kill -9
deepai-router start
```

## Testing

```bash
# Test chat completion via curl
curl -X POST http://127.0.0.1:41200/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_TOKEN" \
  -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"Hello"}]}'

# Test via OpenCode
opencode run --model deepai/deepseek-v4.1-flash "Reply with exactly: DEEPAI CONNECTION OK"
```

## Contributing

1. Fork the repository
2. Create a feature branch
3. Commit your changes
4. Push to the branch
5. Open a Pull Request

## License

MIT License - see LICENSE file for details.

## Author

**zouhairelayni** - [GitHub](https://github.com/zouhairelayni)

---

**Note**: This project is not affiliated with DeepAI. It's a community-built router for connecting OpenCode to DeepAI accounts.