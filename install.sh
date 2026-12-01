#!/bin/bash
# DeepAI Router - Installation Script
# Installs all dependencies and sets up the router for use from any directory

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# The folder this script lives in (works from any location)
REPO_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
INSTALL_DIR="$HOME/.local/bin"
CONFIG_DIR="$HOME/.deepai-router"
DESKTOP_FILE_DIR="$HOME/.local/share/applications"

echo -e "${BLUE}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${BLUE}║         DeepAI Router - Installation Script                ║${NC}"
echo -e "${BLUE}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""

# Check if running as root (not recommended)
if [[ $EUID -eq 0 ]]; then
    echo -e "${YELLOW}⚠ Running as root. Installation will be for root user.${NC}"
    echo -e "${YELLOW}  For regular user installation, run without sudo.${NC}"
    echo ""
fi

# Function to print status
print_status() {
    echo -e "${GREEN}[✓]${NC} $1"
}

print_error() {
    echo -e "${RED}[✗]${NC} $1"
}

print_info() {
    echo -e "${BLUE}[i]${NC} $1"
}

# 1. Check prerequisites
print_info "Checking prerequisites..."

# Check Node.js
if ! command -v node &> /dev/null; then
    print_error "Node.js not found. Please install Node.js 20.3+ first."
    echo "  On Debian/Ubuntu: apt install nodejs npm"
    echo "  On Termux: pkg install nodejs"
    exit 1
fi
NODE_VERSION=$(node --version | sed 's/v//')
NODE_MAJOR=${NODE_VERSION%%.*}
NODE_MINOR=$(echo "${NODE_VERSION}" | cut -d. -f2)
# The router needs AbortSignal.any (Node 20.3+)
if (( NODE_MAJOR < 20 )) || (( NODE_MAJOR == 20 && NODE_MINOR < 3 )); then
    print_error "Node.js ${NODE_VERSION} is too old. The router needs Node.js 20.3 or newer."
    echo "  On Termux: pkg upgrade nodejs"
    exit 1
fi
print_status "Node.js ${NODE_VERSION} found"

# Check npm
if ! command -v npm &> /dev/null; then
    print_error "npm not found. Please install npm."
    exit 1
fi
print_status "npm $(npm --version) found"

# Check git
if ! command -v git &> /dev/null; then
    print_info "git not found (optional, for updates)"
else
    print_status "git found"
fi

# 2. Install Node dependencies
print_info "Installing Node.js dependencies..."
cd "$REPO_DIR"
if npm install --omit=dev 2>&1 | tail -5; then
    print_status "Dependencies installed"
else
    print_error "Failed to install dependencies"
    exit 1
fi

# 3. Create installation directory
print_info "Setting up installation directory: $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
mkdir -p "$CONFIG_DIR"
mkdir -p "$DESKTOP_FILE_DIR"

# 4. Copy management script and make executable
print_info "Installing deepai-router command..."
# Bake this folder into the installed copy so the command works from anywhere
sed "s|^    ROUTER_DIR=\"/mnt/deepai-router\"|    ROUTER_DIR=\"$REPO_DIR\"|" "$REPO_DIR/deepai-router" > "$INSTALL_DIR/deepai-router"
chmod +x "$INSTALL_DIR/deepai-router"
print_status "deepai-router installed to $INSTALL_DIR"

# Install the shorter deepai command
cat > "$INSTALL_DIR/deepai" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
exec "$(dirname "$0")/deepai-router" "$@"
EOF
chmod +x "$INSTALL_DIR/deepai"
print_status "deepai command installed to $INSTALL_DIR"

# 5. Add to PATH if not already there
SHELL_RC=""
if [[ -n "${ZSH_VERSION:-}" ]]; then
    SHELL_RC="$HOME/.zshrc"
elif [[ -n "${BASH_VERSION:-}" ]]; then
    SHELL_RC="$HOME/.bashrc"
elif [[ -n "${FISH_VERSION:-}" ]]; then
    SHELL_RC="$HOME/.config/fish/config.fish"
fi

if [[ -n "$SHELL_RC" && -f "$SHELL_RC" ]]; then
    if ! grep -q "$INSTALL_DIR" "$SHELL_RC" 2>/dev/null; then
        print_info "Adding $INSTALL_DIR to PATH in $SHELL_RC"
        if [[ "$SHELL_RC" == *.fish ]]; then
            echo "set -gx PATH \$PATH $INSTALL_DIR" >> "$SHELL_RC"
        else
            echo "export PATH=\"\$PATH:$INSTALL_DIR\"" >> "$SHELL_RC"
        fi
        print_status "PATH updated in $SHELL_RC"
    else
        print_status "PATH already configured"
    fi
fi

# Also add to current session
export PATH="$PATH:$INSTALL_DIR"

# 6. Create config directory and default config
print_info "Setting up config directory: $CONFIG_DIR"
mkdir -p "$CONFIG_DIR"

# 7. Create desktop entry (optional, for GUI environments)
if [[ -n "${DISPLAY:-}" ]] || [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
    print_info "Creating desktop entry..."
    cat > "$DESKTOP_FILE_DIR/deepai-router.desktop" <<EOF
[Desktop Entry]
Name=DeepAI Router
Comment=Connect OpenCode to DeepAI account
Exec=$INSTALL_DIR/deepai start
Terminal=true
Type=Application
Categories=Development;Network;
Icon=network-server
EOF
    print_status "Desktop entry created"
fi

# 8. Create OpenCode config helper
print_info "Setting up OpenCode integration..."
OPENCODE_CONFIG_DIR="$HOME/.config/opencode"
mkdir -p "$OPENCODE_CONFIG_DIR"

# Auto-configure OpenCode if config exists
OPENCODE_CONFIG_FILE="$OPENCODE_CONFIG_DIR/opencode.jsonc"
if [[ -f "$OPENCODE_CONFIG_FILE" ]]; then
    print_info "Found OpenCode config, will auto-configure DeepAI provider on first start"
fi

# 9. Create termux wake-lock helper (for Android/Termux)
if [[ -d "/data/data/com.termux" ]] || [[ -n "${TERMUX_VERSION:-}" ]]; then
    print_info "Termux detected - creating wake-lock helper..."
    cat > "$INSTALL_DIR/deepai-router-wake" <<'EOF'
#!/bin/bash
# Termux wake-lock helper for DeepAI Router
# Run this before starting the router to keep it alive in background

if command -v termux-wake-lock &> /dev/null; then
    termux-wake-lock
    echo "Wake lock acquired. Router will stay alive in background."
    echo "Run 'termux-wake-unlock' to release when done."
else
    echo "termux-api not installed. Install with: pkg install termux-api"
fi
EOF
    chmod +x "$INSTALL_DIR/deepai-router-wake"
    print_status "Wake-lock helper created: deepai-router-wake"
fi

# 10. Verify installation
print_info "Verifying installation..."
if command -v deepai &> /dev/null; then
    print_status "deepai command available globally"
else
    print_error "deepai not in PATH. Restart your shell or run: export PATH=\"\$PATH:$INSTALL_DIR\""
fi

# 11. Create default config if not exists
if [[ ! -f "$CONFIG_DIR/config.json" ]]; then
    print_info "Creating default config..."
    cat > "$CONFIG_DIR/config.json" <<EOF
{
  "email": "",
  "paired": false,
  "account": null,
  "transport": null,
  "checkIn": null
}
EOF
    print_status "Default config created"
fi

echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║         Installation Complete!                             ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "${BLUE}Next Steps:${NC}"
echo -e "  1. Restart your shell or run: ${YELLOW}source $SHELL_RC${NC}"
echo -e "  2. Start the router:        ${YELLOW}deepai start${NC}"
echo -e "  3. Open dashboard:          ${YELLOW}http://127.0.0.1:41200${NC}"
echo "  4. In Accounts, add your DeepAI username and API key"
echo -e "  5. Use OpenCode normally:   ${YELLOW}opencode${NC}"
echo ""
echo -e "${BLUE}Available Commands:${NC}"
echo -e "  ${YELLOW}deepai start${NC}       - Start the router"
echo -e "  ${YELLOW}deepai stop${NC}        - Stop the router"
echo -e "  ${YELLOW}deepai restart${NC}     - Restart the router"
echo -e "  ${YELLOW}deepai status${NC}      - Show status"
echo -e "  ${YELLOW}deepai logs${NC}        - Follow logs"
echo -e "  ${YELLOW}deepai pair${NC}        - Generate pairing link"
echo -e "  ${YELLOW}deepai checkin${NC}     - Manual check-in"
echo -e "  ${YELLOW}deepai models${NC}      - List models"
echo ""
echo -e "${BLUE}Config Directory:${NC} $CONFIG_DIR"
echo -e "${BLUE}Log File:${NC} $CONFIG_DIR/router.log"
echo ""
if [[ -n "${TERMUX_VERSION:-}" ]]; then
    echo -e "${YELLOW}Termux Note:${NC} Run ${YELLOW}deepai-router-wake${NC} before starting to keep router alive in background"
    echo "  Or add to your .bashrc: ${YELLOW}deepai-router-wake${NC}"
fi
echo ""