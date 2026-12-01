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
│  │  - Pair account via OAuth-style /pair?token=... flow        │   │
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

**Requirements:** Node.js **20.3 or newer** (Termux: `pkg install nodejs`), `curl`, `bash`.

### Install (recommended)

```bash
git clone https://github.com/zouhairelayni/deepai-router.git
cd deepai-router
bash install.sh
```

The installer runs `npm install`, then puts two equivalent commands in `~/.local/bin`:
`deepai-router` and the short `deepai` (it simply calls `deepai-router`). It works from any folder
you cloned or unzipped into; that folder is remembered by the installed command.

> `deepai` is also the name of the official DeepAI desktop CLI (`~/.deepai-code/bin/deepai`).
> If `~/.local/bin` comes first in your `PATH`, the short command hides it. The router itself always
> uses the full path, so it is not affected; use `deepai-router ...` if that bothers you.

### Launch

```bash
deepai start        # same as: deepai-router start
```

Then open the dashboard at **http://127.0.0.1:41200** (type the address, or tap a link; both work).

```bash
# Use OpenCode normally (start auto-configures it)
opencode run --model deepai/deepseek-v4.1-flash "Hello"
```

Daily use:

```bash
deepai start        # start
deepai status       # is it running, which account
deepai logs         # follow the log
deepai restart      # restart (also replaces a router you started by hand)
deepai stop         # stop
```

### Run without installing

```bash
git clone https://github.com/zouhairelayni/deepai-router.git
cd deepai-router
npm install --omit=dev
./deepai-router start          # run the script straight from the folder
```

### Updating from an older copy

1. Replace the project files (unzip over the folder, or `git pull`).
2. `bash install.sh` again, because the commands in `~/.local/bin` are copies made at install time.
3. If an old router is still running and `deepai stop` does not stop it: `pkill -f "node src/server.js"`.
4. `deepai start`.

## Pairing Your DeepAI Account

There are two separate things in the **Accounts** tab:

**1. API-key account (this is what chat uses).** Your DeepAI API key is stored locally and sent with the
lane headers on every request.

1. `deepai start`, open http://127.0.0.1:41200 and go to **Accounts**.
2. Under **Add an account** enter your DeepAI username and API key, choose Free or Pro, and add it.
3. Done. The router uses that account for OpenCode and the **Try it** tab.

**2. Official DeepAI sign-in (optional, beta).** Signs in through DeepAI's own browser flow.
If an account is already active the card says *Optional* and the button reads *Sign in anyway*.
It does not replace the API-key account yet: models still use the API key.

- *Open DeepAI sign-in* opens the DeepAI page. *Copy link* copies it, so you can open it in another
  browser or profile that is signed in to a different DeepAI account.
- The wait is 5 minutes; after that, tap Sign in again.
- Only one official session exists at a time; use *Unpair* to sign out before signing in with another.

### How it works

- API keys live in `~/.deepai-router/config.json` (file mode 600).
- Each request to DeepAI includes `api-key`, `X-DeepAI-Code-Theos: 8`, the check-in nonce, beacon and machine id.
- One **transport token** (`router_...`) is what OpenCode uses to talk to the router. It stays the same when
  you add or remove accounts; only `POST /api/pair {"rotate":true}` creates a new one.

### Pairing link (CLI)

```bash
deepai pair
```

### Multi-account support

- Add Free and Pro accounts separately and switch between them with one tap.
- Each account has its own check-in; switching drops the previous account's check-in.
- Removing an account keeps the others.

### Removing an account is recoverable

Before an account is removed or replaced, the router saves `config.json` to
`~/.deepai-router/backups/config-<time>-<reason>.json` (20 newest kept). To bring it back:

```bash
deepai restore              # puts back the newest backup (lists all of them first)
deepai restore <file>       # or a specific one from the backups folder
```

## Commands

`deepai <command>` and `deepai-router <command>` are the same.

| Command | Description |
|---------|-------------|
| `deepai start` | Start the router (auto-configures OpenCode). Reports success only if the router it started answers. |
| `deepai stop` | Stop the router, including one that was started by hand |
| `deepai restart` | Stop, then start |
| `deepai status` | Show status, account and health |
| `deepai logs` | Follow the log |
| `deepai pair` | Generate the local pairing link |
| `deepai checkin` | Trigger a manual check-in |
| `deepai models` | List the models |
| `deepai restore [file]` | Restore the newest (or a named) config backup |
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
1. **Account**: you add your DeepAI username + API key in the dashboard (stored locally, never sent anywhere except DeepAI).
2. **Transport token**: the router creates one local token (`router_...`); OpenCode uses it to talk to the router. It does not change when accounts change.
3. **Requests**: the router sends your API key plus the lane headers to DeepAI.
4. **Official sign-in** (optional, separate): DeepAI's own browser sign-in, handled by the official backend the router starts. It does not replace step 1 yet.

### Lane Headers (Required by DeepAI)
- `X-DeepAI-Code-Theos: 8` (lane version)
- `X-DeepAI-Code-Instance: <random>` (per-request)
- `X-DeepAI-Code-Beacon: v=0.3.52;up=<uptime>;pi=1`
- `X-DeepAI-Code-Machine: <sha256(machine-id)>` (if the system has no machine-id, a random id is created once and reused)
- `X-DeepAI-Code-Check-In: <nonce>` (auto-renewed)

### Automatic Check-In
- Router performs `/theos` check-in every ~10 minutes
- Check-in provides a nonce valid for ~600 seconds
- Automatically retries on expiration before requests

## Configuration

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `41200` | Router port |
| `DEEPAI_TIMEOUT_MS` | `300000` (5 min) | Timeout for upstream requests (idle time while streaming), check-in, model list and backend calls. `0` = no limit. Raise it if very slow reasoning models get cut off. |
| `DEEPAI_API_ORIGIN` | `https://api.deepai.org` | DeepAI API origin |
| `DEEPAI_APP_VERSION` | `0.3.52` | DeepAI app version sent in the beacon |
| `DEEPAI_CLI_PATH` | auto | Path of the official `deepai` CLI used to start the backend (looked up in `~/.deepai-code/bin/deepai` and `/root/.deepai-code/bin/deepai`) |
| `DEEPAI_ROUTER_DIR` | auto | Router folder used by the `deepai` command |
| `DEEPAI_CONFIG_DIR` | `~/.deepai-router` | Config folder used by the command script |
| `DEEPAI_ROUTER_DISABLE_BACKEND` | `false` | `true` = do not start the official backend |
| `AUTO_OPEN` | `true` | `false` = do not open the dashboard on start |

Example: `DEEPAI_TIMEOUT_MS=600000 deepai restart`

### Config file (`~/.deepai-router/config.json`)

```json
{
  "paired": true,
  "activeAccountId": "yourusername",
  "accounts": {
    "yourusername": {
      "id": "yourusername",
      "apiKey": "your-deepai-api-key",
      "username": "yourusername",
      "isPro": false,
      "label": "Free",
      "pairedAt": "2026-01-01T00:00:00.000Z"
    }
  },
  "transport": {
    "url": "http://127.0.0.1:41200",
    "token": "router_xxxxxxxxxxxx",
    "createdAt": "2026-01-01T00:00:00.000Z"
  },
  "checkIn": { "nonce": "...", "seconds": 600, "at": "..." }
}
```

## Files

```
deepai-router/
├── deepai-router          # Management script (installed to ~/.local/bin, also as `deepai`)
├── install.sh             # Installer
├── package.json           # Node dependencies (Node >= 20.3)
├── README.md              # This file
├── CHANGES.md             # Change history
├── handoff-001.md         # Notes on the official DeepAI backend contract
├── src/
│   ├── server.js          # Router (Express): OpenAI-compatible API, dashboard API, guards
│   ├── deepai/            # Official backend client (sign-in / account status)
│   └── public/
│       └── index.html     # Dashboard
└── node_modules/

~/.deepai-router/
├── config.json            # Accounts, API keys, transport token, check-in
├── backups/               # config backups made before an account is removed/replaced
├── machine-id             # only if the system has no /etc/machine-id
├── router.pid             # Process ID
└── router.log             # Logs

~/.deepai-router-backend/  # data of the official DeepAI backend started by the router
```

## Background Operation (Android/Termux)

- Uses `nohup` for process survival
- For background execution when screen off: `termux-wake-lock`
- Binds to `127.0.0.1` only (no public exposure)

### Termux Setup
```bash
# Keep router alive in background
deepai-router-wake
deepai start

# Or add to ~/.bashrc for auto wake-lock
echo "deepai-router-wake" >> ~/.bashrc
```

## Troubleshooting

**Router won't start / "Port 41200 is already in use":**
```bash
deepai stop            # also stops a router started by hand
deepai start
deepai logs            # if it still fails
```
If `deepai stop` cannot stop an old router: `pkill -f "node src/server.js"`.

**Dashboard shows "Cross-site request blocked":** you are running an old `server.js`.
Update the files, run `bash install.sh`, `pkill -f "node src/server.js"`, `deepai start`.

**"The official backend isn't answering (... is not valid JSON)":** old code asked for the backend ticket
without authentication. Update to this version. If the message is different afterwards, it comes from the
backend itself; send it together with `deepai logs`.

**Dashboard says "fetch failed" or "The official DeepAI backend isn't running":** the optional official
sign-in needs the official DeepAI backend, which the router starts from the official `deepai` CLI. The card now
shows the real reason (for example "DeepAI CLI not found"). This is common on Termux, where that CLI may not exist
or run. It does not affect chat: add your API key under **Add an account** instead.
`grep -i backend ~/.deepai-router/router.log | tail -5` shows what happened at start-up.

**No accounts after installing / "Default config created":** the router keeps accounts in `~/.deepai-router/config.json`
of the *current* user/environment. A fresh Termux (or proot) home has none. Copy the old file across, or add the account again:
```bash
find ~ "$PREFIX/var/lib/proot-distro" -maxdepth 7 -name config.json -path "*.deepai-router*" 2>/dev/null
cp "<path printed above>" ~/.deepai-router/config.json && deepai restart
```

**"DeepAI CLI not found":** set `DEEPAI_CLI_PATH` to the official CLI, e.g.
`export DEEPAI_CLI_PATH=$HOME/.deepai-code/bin/deepai`.

**I removed an account by mistake:** `deepai restore` (see "Removing an account is recoverable").

**Node version error / `AbortSignal.any is not a function`:** Node.js 20.3 or newer is required.

**"Lane version unsupported" error:**
- The router uses DeepAI app version 0.3.52
- Update the `DEEPAI_APP_VERSION` env var if DeepAI updates

**Check-in failures:**
```bash
deepai checkin         # manual check-in
deepai restart         # or restart to force a fresh one
```

**Requests time out:** the default limit is 5 minutes; raise it with `DEEPAI_TIMEOUT_MS`.

**Models not loading:**
```bash
deepai models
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
