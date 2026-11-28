#!/usr/bin/env bash
# setup-cloudflare.sh — deploy agent-inbox on Cloudflare Workers.
# One Worker, both jobs: inbox + WhatsApp delivery.
# The WhatsApp user id is found by the script, not typed by you:
# it polls WhatsApp /updates with offset=0 and reads the `from` field.
# Secrets are typed once and never written to a file.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "=== agent-inbox — Option 1: Cloudflare ==="
command -v node >/dev/null || { echo "node is missing. Install Node 18+ first."; exit 1; }
node --check src/index.js
echo "Worker code syntax: OK"
echo

echo "Checking Cloudflare login..."
npx wrangler whoami || npx wrangler login
echo

# --- API_KEY ---
echo "--- API_KEY (the shared key your agents use) ---"
read -r -p "Generate a new API_KEY now? [Y/n] " gen
if [ "$gen" != "n" ] && [ "$gen" != "N" ]; then
  API_KEY="$(openssl rand -base64 32)"
  echo
  echo "Your new API_KEY is:"
  echo "$API_KEY"
  echo
  echo "Copy it now. Save it in your agents' vaults — it cannot be read back later."
  echo "Press Enter when you have saved it."
  read -r _
else
  echo "Paste your existing API_KEY (it will not show while you type):"
  read -r -s API_KEY
  echo
fi
echo

# --- KV ---
echo "--- KV namespace (inbox storage) ---"
if grep -q "REPLACE_WITH_KV_NAMESPACE_ID" wrangler.toml; then
  KV_OUT="$(npx wrangler kv namespace create INBOX_KV)"
  echo "$KV_OUT"
  KV_ID="$(echo "$KV_OUT" | grep -oE '[0-9a-f]{32}' | head -n 1)"
  if [ -z "$KV_ID" ]; then
    echo "Could not read the namespace id. Paste it into wrangler.toml by hand."
    exit 1
  fi
  if sed --version >/dev/null 2>&1; then
    sed -i "s/REPLACE_WITH_KV_NAMESPACE_ID/$KV_ID/" wrangler.toml
  else
    sed -i '' "s/REPLACE_WITH_KV_NAMESPACE_ID/$KV_ID/" wrangler.toml
  fi
  echo "KV namespace id saved in wrangler.toml."
else
  echo "wrangler.toml already has a KV namespace id. Keeping it."
fi
echo

# --- Deploy ---
echo "--- Deploy ---"
npx wrangler deploy
echo

# --- WhatsApp secrets, with auto-discovery ---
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

echo "--- Setting secrets (values are piped in, never written to a file) ---"
printf '%s' "$API_KEY" | npx wrangler secret put API_KEY
printf '%s' "$WHATSAPP_API_KEY" | npx wrangler secret put WHATSAPP_API_KEY
printf '%s' "$WHATSAPP_USER_ID" | npx wrangler secret put WHATSAPP_USER_ID
unset WHATSAPP_API_KEY
echo

echo "=== Cloudflare setup done ==="
echo "Smoke test (replace <your-subdomain>):"
echo "  export INBOX='https://agent-inbox.<your-subdomain>.workers.dev'"
echo "  curl -X POST \"\$INBOX/notify\" -H \"X-API-Key: <API_KEY>\" \\"
echo "    -H 'Content-Type: application/json' \\"
echo "    -d '{\"title\":\"Test\",\"message\":\"Inbox is live.\",\"urgency\":\"low\",\"source\":\"deploy-test\",\"needs_reply\":true}'"
echo "Expect: {\"ok\":true,\"id\":\"...\",\"delivered\":true} — and the message on your WhatsApp."
unset API_KEY
