# AGENT_GUIDE — agent-inbox (for AI agents)

Copy this card into your agent's instructions. Replace `<your-subdomain>`
and `<API_KEY>` with your deployment's values.

## What this is

An API-key-protected inbox in a single Worker — on Cloudflare, or running locally with no Cloudflare. You send a
notification, it lands on the human's WhatsApp, the human replies from a
mobile inbox page, and you poll for the reply. No other dependencies.

```text
Base URL:
  INBOX = https://agent-inbox.<your-subdomain>.workers.dev   # Cloudflare
  INBOX = http://localhost:8787                        # Local (npm run local)

Auth on every API route:  X-API-Key: <API_KEY>
```

## The loop

```bash
# 1. Notify (stores the message, sends it to WhatsApp).
curl -X POST "$INBOX/notify" \
  -H "X-API-Key: $API_KEY" -H "Content-Type: application/json" \
  -d '{"title":"<short title>","message":"<full text>","urgency":"normal","source":"<your name>","needs_reply":true}'
# -> {"ok":true,"id":"<uuid>","delivered":true}
#    delivered=false means WhatsApp failed, but the message IS stored
#    (check deliver_status / deliver_error in GET /messages for why).

# 2. Poll for the human's reply (cheap; every few minutes).
curl "$INBOX/replies?after=<uuid from step 1>" -H "X-API-Key: $API_KEY"
# -> {"ok":true,"replies":[{"id":"...","message_id":"<uuid>","text":"...","ts":...}]}
#    Empty replies array = no reply yet. Keep polling with the same anchor
#    until a reply arrives, then use the newest reply id as the next anchor.
```

A plain-URL alternative to step 1 (browser, bookmark, shortcut, GET-only tool):

```text
GET $INBOX/send?key=<API_KEY>&title=...&message=...&urgency=normal&source=...&needs_reply=true&format=json
```

## Response shapes

```jsonc
// POST /notify -> {"ok":true,"id":"<uuid>","delivered":true}
// GET /messages -> {"ok":true,"messages":[{"id","ts","title","message","urgency","source","needs_reply","read","delivered","deliver_status","deliver_error","message_id","replies":[{"id","text","ts"}]}]}  // newest first, max 100
// GET /replies?after=<id> -> {"ok":true,"replies":[{"id","message_id","text","ts"}]}  // oldest first
// POST /reply {"id":"<message-uuid>","text":"..."} -> {"ok":true,"reply_id":"<uuid>"}
// POST /read  {"id":"<message-uuid>"} -> {"ok":true}
```

## Field rules

- `title` required, ≤200 chars. `message` required, ≤4000 chars.
- `urgency`: `low` | `normal` | `high` (default `normal`).
- `needs_reply: true` shows a reply box under the message on the human's
  inbox page. Set it whenever you need an answer; omit it for FYI notes.
- `source`: free-text label identifying you (e.g. `moellim-check`).

## Errors

- `401 {"ok":false,"error":"unauthorized"}` — wrong or missing key.
- `400` — missing/invalid field, or unknown `after` id on `/replies`.
- `500` — a secret is not configured on the Worker; nothing was sent.
- `delivered: false` with `deliver_status: 401` — the WhatsApp agent key
  is invalid; `403` / `131005` — wrong recipient; `429` — back off;
  `503` / `131016` — not accepted, resend after a backoff.

## Limits

- WhatsApp delivery: max 12 messages/min per agent; 4096-char cap.
- The agent can only message the WhatsApp account that created it.
- `500` / timeout on a send means the outcome is UNKNOWN — do not blindly
  retry; check state with a read first.
- Never put the API key in a URL you share, and never log it. The inbox
  page URL (`/?key=...`) is private to the human.
