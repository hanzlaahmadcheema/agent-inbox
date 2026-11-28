#!/usr/bin/env bash
# setup.sh — set up agent-inbox. Two options, same inbox, same API.
#   1. Cloudflare — deploy as a Cloudflare Worker (public URL, always on)
#   2. Local     — run on this machine, no Cloudflare (http://localhost:8787)
# Both find your WhatsApp user id on their own — you never type it.
set -euo pipefail

cd "$(dirname "$0")/.."

echo "=== agent-inbox — setup ==="
echo "Choose where it runs:"
echo "  1) Cloudflare — Worker at https://agent-inbox.<your-subdomain>.workers.dev"
echo "  2) Local      — this machine, no Cloudflare, http://localhost:8787"
echo
read -r -p "Enter 1 or 2 [1]: " choice
case "$choice" in
  2) exec bash scripts/setup-local.sh ;;
  *) exec bash scripts/setup-cloudflare.sh ;;
esac
