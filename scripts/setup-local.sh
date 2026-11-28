#!/usr/bin/env bash
# setup-local.sh — run agent-inbox locally, without Cloudflare.
# Works on any system with Node 18+: same worker code, same API.
# Storage is a local file (data/inbox.json). Secrets live in .env
# (gitignored, chmod 600), never in a committed file.
# The WhatsApp user id is found by the script, not typed by you.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "=== agent-inbox — Option 2: Local (no Cloudflare) ==="
command -v node >/dev/null || { echo "node is missing. Install Node 18+ first."; exit 1; }
node --check src/index.js
node --check local/server.mjs
node --check scripts/discover-user-id.mjs
echo "Code syntax: OK"
echo

# --- API_KEY ---
if [ -f .env ] && grep -q "^API_KEY=.\+" .env 2>/dev/null; then
  echo ".env already has an API_KEY. Keeping it."
  API_KEY="$(grep '^API_KEY=' .env | cut -d= -f2- | tr -d '"' | tr -d "'")"
else
  API_KEY="$(openssl rand -base64 32)"
  echo "Generated a new API_KEY:"
  echo "$API_KEY"
  echo
  echo "Copy it now. Save it in your agents' vaults — it is also saved in .env,"
  echo "but .env is only on this machine and is never committed."
  echo "Press Enter when you have saved it."
  read -r _
fi
echo

# --- WhatsApp ---
echo "--- WhatsApp ---"
echo "Paste your WhatsApp agent API key (it will not show while you type)."
echo "From your WhatsApp agent chat: Chat info -> API key."
read -r -s WHATSAPP_API_KEY
echo

echo "Before I find your user id: send the agent at least 3 messages"
echo "in WhatsApp first (e.g. Hello / This is a test / Please confirm)."
echo "The id is read from those messages."
read -r -p "Press Enter when you have sent at least 3 messages: " _
echo
echo "Finding your WhatsApp user id on its own..."
if ! WHATSAPP_USER_ID="$(WHATSAPP_API_KEY="$WHATSAPP_API_KEY" node scripts/discover-user-id.mjs)"; then
  echo
  echo "Could not find it yet. Send the agent at least 3 messages from your WhatsApp,"
  echo "then press Enter to try again — or type the id by hand if you have it."
  read -r -p "Press Enter to retry, or type the id here: " manual
  if [ -n "$manual" ]; then
    WHATSAPP_USER_ID="$manual"
  else
    WHATSAPP_USER_ID="$(WHATSAPP_API_KEY="$WHATSAPP_API_KEY" node scripts/discover-user-id.mjs)"
  fi
fi
echo "Found WHATSAPP_USER_ID: $WHATSAPP_USER_ID"
echo "(That is WhatsApp's internal id, not your phone number.)"
echo

# --- Write .env ---
PORT="${PORT:-8787}"
{
  echo "# agent-inbox — local config. NEVER commit this file."
  echo "API_KEY=$API_KEY"
  echo "WHATSAPP_API_KEY=$WHATSAPP_API_KEY"
  echo "WHATSAPP_USER_ID=$WHATSAPP_USER_ID"
  echo "PORT=$PORT"
} > .env
chmod 600 .env
unset WHATSAPP_API_KEY
unset API_KEY
echo ".env written (chmod 600, gitignored)."
echo

echo "=== Local setup done ==="
echo "Start it with:"
echo "  npm run local"
echo "Then it listens on: http://localhost:$PORT"
echo "Inbox page: http://localhost:$PORT/?key=<API_KEY>"
echo "Agents: POST http://localhost:$PORT/notify with header X-API-Key"
echo
read -r -p "Start the server now? [Y/n] " start
if [ "$start" != "n" ] && [ "$start" != "N" ]; then
  exec npm run local
fi
