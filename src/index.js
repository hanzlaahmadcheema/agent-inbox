// agent-inbox — a single, API-key-protected message inbox for Muse and
// other agents, as one Cloudflare Worker.
//
// Routes:
//   POST /notify          store a message, send it to you on WhatsApp
//                         via the WhatsApp Agent Platform API,
//                         return { ok, id, delivered }
//   GET  /send?key=&title=&message=  same as /notify, from a plain URL
//                         (browser/bookmark/shortcut); returns a small
//                         confirmation page, or JSON with &format=json
//   GET  /messages        list messages newest first (API key required)
//   GET  /replies?after= poll for replies posted after a given id
//   POST /reply           append a reply to a message (from the inbox page)
//   POST /read            mark a message read (used by the inbox page)
//   GET  /                mobile-first inbox web page (auth via ?key=)
//
// Auth: header `X-API-Key` compared in constant time against the API_KEY
// secret. The API key NEVER appears in this file or any committed file —
// it is read only from the Worker environment (set with
// `wrangler secret put API_KEY`).
//
// WhatsApp delivery: the Worker calls the WhatsApp Agent Platform API
// (https://api.whatsapp.com/agent/v1) directly — the API behind
// third-party agents on personal WhatsApp. This is NOT the WhatsApp
// Business (Cloud) API: there is no Meta Business app, no permanent
// system-user token and no phone number id here. The agent is created in
// your own WhatsApp app (Settings -> Agents -> Create an agent) and this
// Worker uses that agent's API key (agent chat -> Chat info -> API key).
// The agent can only message the WhatsApp account that created it.
//
// Agent credentials (all Worker secrets, never in this file):
//   WHATSAPP_API_KEY   the agent's API key (agent chat -> Chat info -> API key)
//   WHATSAPP_USER_ID   the creator's INTERNAL user id (an integer).
//                      You never type it: the setup scripts find it on
//                      their own with scripts/discover-user-id.mjs, which
//                      polls GET /updates with offset=0 and reads the
//                      `from` field. It is NOT the phone number:
//                      user:<phone digits> is rejected with 400 / 131009.
//
// Storage: Cloudflare KV binding INBOX_KV (Cloudflare mode), or a local
// JSON file data/inbox.json (local mode, see local/server.mjs).
//   msg:<uuid>  -> JSON message record
//   msg_index   -> JSON array of message ids, newest first
//
// No dependencies. Plain JavaScript, Workers runtime (also runs under
// Node >= 18 for local smoke tests).

// WhatsApp forwards the title + body as one plain-text message.
const MAX_TITLE_LEN = 200;
const MAX_MESSAGE_LEN = 4000;
const MAX_REPLY_LEN = 2000;
const MAX_MESSAGES_RETURNED = 100;

const URGENCIES = new Set(["low", "normal", "high"]);

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

// Constant-time string comparison via SHA-256 digests, so key length and
// content are not leaked through timing. Both digests are always 32 bytes.
async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const da = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(a)));
  const db = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(b)));
  let diff = 0;
  for (let i = 0; i < da.length; i++) diff |= da[i] ^ db[i];
  return diff === 0;
}

// Returns a Response on auth failure, or null when authorised.
async function requireAuth(request, env) {
  if (!env.API_KEY) {
    return json({ ok: false, error: "API_KEY is not configured on this Worker" }, 500);
  }
  const supplied = request.headers.get("X-API-Key") || "";
  if (!supplied || !(await safeEqual(supplied, env.API_KEY))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* KV helpers                                                          */
/* ------------------------------------------------------------------ */

async function readIndex(env) {
  const raw = await env.INBOX_KV.get("msg_index");
  if (!raw) return [];
  try {
    const ids = JSON.parse(raw);
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

async function writeIndex(env, ids) {
  await env.INBOX_KV.put("msg_index", JSON.stringify(ids));
}

async function readMessage(env, id) {
  const raw = await env.INBOX_KV.get(`msg:${id}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeMessage(env, record) {
  await env.INBOX_KV.put(`msg:${record.id}`, JSON.stringify(record));
}

async function readAllMessages(env) {
  const ids = await readIndex(env);
  const records = [];
  for (const id of ids) {
    const rec = await readMessage(env, id);
    if (rec) records.push(rec);
  }
  // Newest first (index is maintained newest-first; sort defensively).
  records.sort((a, b) => b.ts - a.ts);
  return records;
}

/* ------------------------------------------------------------------ */
/* WhatsApp delivery (direct call to the WhatsApp Agent Platform API)  */
/*                                                                     */
/* Delivery semantics (so the stored record carries the outcome):      */
/*   WhatsApp accepted  -> delivered: true, with the message_id        */
/*   WhatsApp refused   -> delivered: false, deliver_status is         */
/*                         WhatsApp's HTTP status and deliver_error    */
/*                         is WhatsApp's own error message, so the     */
/*                         cause is visible (401 = API key invalid,    */
/*                         regenerate it; 403 / 131005 = recipient is  */
/*                         not the agent's creator; 429 = back off;    */
/*                         503 / 131016 = not accepted — safe to       */
/*                         resend after a backoff)                     */
/*   Missing secrets    -> delivered: false, nothing is sent, the      */
/*                         message is still stored                     */
/*                                                                     */
/* 500 / timeout from WhatsApp means the outcome is UNKNOWN — do not   */
/* blindly retry a send, it may double-deliver.                        */
/* ------------------------------------------------------------------ */

const AGENT_API_BASE = "https://api.whatsapp.com/agent/v1";
const MAX_WHATSAPP_LEN = 4096; // platform hard cap on text messages

// The Agent Platform only ever accepts user:<id> as a recipient. A bare
// id (the creator's internal user id) is sent as user:<id>.
function normalizeRecipient(to) {
  const id = String(to).trim();
  if (!id) return null;
  if (!id.includes(":")) return `user:${id}`;
  if (id.startsWith("user:")) return id;
  return null; // e.g. agent:<id> can never be a recipient
}

async function sendToWhatsApp(env, text) {
  const apiKey = env.WHATSAPP_API_KEY || "";
  const userId = env.WHATSAPP_USER_ID || "";
  const to = normalizeRecipient(userId);
  if (!apiKey || !to) {
    return {
      delivered: false,
      deliver_status: 0,
      deliver_error:
        "WhatsApp agent credentials are not configured on this Worker (WHATSAPP_API_KEY / WHATSAPP_USER_ID)",
    };
  }

  let res;
  try {
    res = await fetch(`${AGENT_API_BASE}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body: text.slice(0, MAX_WHATSAPP_LEN) },
      }),
    });
  } catch (err) {
    return { delivered: false, deliver_status: 0, deliver_error: `WhatsApp request failed: ${String(err)}` };
  }

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  if (res.ok) {
    const messageId =
      (payload && payload.messages && payload.messages[0] && payload.messages[0].id) || null;
    return { delivered: true, deliver_status: res.status, message_id: messageId };
  }

  // Surface WhatsApp's own error so the stored record shows WHY it failed.
  const waError = (payload && payload.error) || null;
  return {
    delivered: false,
    deliver_status: res.status,
    deliver_error: waError ? waError.message : `WhatsApp API returned HTTP ${res.status}`,
    whatsapp_error: waError,
  };
}

// WhatsApp forwards the title + body as one plain-text message.
async function forwardToWhatsApp(env, title, message) {
  const text = title + "\n\n" + message;
  return sendToWhatsApp(env, text);
}

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function badRequest(message) {
  return json({ ok: false, error: message }, 400);
}

function notFound(message = "not found") {
  return json({ ok: false, error: message }, 404);
}

function methodNotAllowed() {
  return json({ ok: false, error: "method not allowed" }, 405);
}

function cleanString(value, maxLen) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

/* ------------------------------------------------------------------ */
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

async function handleNotify(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }

  const title = cleanString(body.title, MAX_TITLE_LEN);
  const message = cleanString(body.message, MAX_MESSAGE_LEN);
  if (!title) return badRequest("title is required");
  if (!message) return badRequest("message is required");

  const urgency = typeof body.urgency === "string" && URGENCIES.has(body.urgency)
    ? body.urgency
    : "normal";
  const source = typeof body.source === "string" ? body.source.trim().slice(0, 100) : "";
  const needsReply = body.needs_reply === true;

  const record = {
    id: crypto.randomUUID(),
    ts: Date.now(),
    title,
    message,
    urgency,
    source,
    needs_reply: needsReply,
    read: false,
    replies: [],
    delivered: false,
    deliver_status: 0,
  };

  // Forward to WhatsApp first so the stored record carries the outcome.
  const result = await forwardToWhatsApp(env, title, message);
  record.delivered = result.delivered;
  record.deliver_status = result.deliver_status;
  if (result.deliver_error) record.deliver_error = result.deliver_error;
  if (result.message_id) record.message_id = result.message_id;
  if (result.whatsapp_error) record.whatsapp_error = result.whatsapp_error;

  await writeMessage(env, record);
  const index = await readIndex(env);
  index.unshift(record.id);
  await writeIndex(env, index);

  return json({ ok: true, id: record.id, delivered: record.delivered });
}

async function handleListMessages(env) {
  const records = await readAllMessages(env);
  return json({ ok: true, messages: records.slice(0, MAX_MESSAGES_RETURNED) });
}

async function handleListReplies(request, env) {
  const after = new URL(request.url).searchParams.get("after");
  if (!after) return badRequest("query param 'after' is required");

  const records = await readAllMessages(env);

  // The anchor may be a message id or a reply id.
  let anchorTs = null;
  for (const rec of records) {
    if (rec.id === after) {
      anchorTs = rec.ts;
      break;
    }
    for (const rep of rec.replies || []) {
      if (rep.id === after) {
        anchorTs = rep.ts;
        break;
      }
    }
    if (anchorTs !== null) break;
  }
  if (anchorTs === null) return badRequest(`unknown id: ${after}`);

  const fresh = [];
  for (const rec of records) {
    for (const rep of rec.replies || []) {
      if (rep.ts > anchorTs) {
        fresh.push({ id: rep.id, message_id: rec.id, text: rep.text, ts: rep.ts });
      }
    }
  }
  fresh.sort((a, b) => a.ts - b.ts); // chronological, oldest first
  return json({ ok: true, replies: fresh });
}

async function handleReply(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }
  // The inbox page sends the key as a header; accept it as a body field too.
  if (typeof body.key === "string" && body.key && !(await safeEqual(body.key, env.API_KEY || ""))) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const id = typeof body.id === "string" ? body.id : "";
  const text = cleanString(body.text, MAX_REPLY_LEN);
  if (!id) return badRequest("id is required");
  if (!text) return badRequest("text is required");

  const record = await readMessage(env, id);
  if (!record) return notFound(`no message with id ${id}`);

  const reply = { id: crypto.randomUUID(), text, ts: Date.now() };
  record.replies = record.replies || [];
  record.replies.push(reply);
  record.read = true;
  await writeMessage(env, record);

  return json({ ok: true, reply_id: reply.id });
}

async function handleRead(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return badRequest("invalid JSON body");
  }
  const id = typeof body.id === "string" ? body.id : "";
  if (!id) return badRequest("id is required");

  const record = await readMessage(env, id);
  if (!record) return notFound(`no message with id ${id}`);

  record.read = true;
  await writeMessage(env, record);
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Inbox web page (GET /)                                              */
/* ------------------------------------------------------------------ */

function inboxPage() {
  // Mobile-first, dependency-free. The API key comes from ?key= in the URL
  // and is sent back as the X-API-Key header on every call the page makes.
  // Nothing sensitive is rendered server-side; the page fetches /messages.
  return new Response(
    `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Inbox</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #f4f4f5; color: #18181b; }
  header { background: #18181b; color: #fff; padding: 14px 16px; position: sticky; top: 0; }
  header h1 { margin: 0; font-size: 18px; }
  header p { margin: 2px 0 0; font-size: 12px; color: #a1a1aa; }
  main { max-width: 640px; margin: 0 auto; padding: 12px; }
  .card { background: #fff; border: 1px solid #e4e4e7; border-radius: 10px; padding: 14px; margin-bottom: 12px; }
  .card.unread { border-left: 4px solid #2563eb; background: #eff6ff; }
  .meta { font-size: 12px; color: #71717a; margin-bottom: 6px; }
  .title { font-size: 16px; font-weight: 700; margin: 0 0 6px; }
  .body { font-size: 15px; line-height: 1.5; white-space: pre-wrap; word-wrap: break-word; margin: 0 0 8px; }
  .badge { display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; margin-right: 6px; }
  .badge.low { background: #e4e4e7; color: #3f3f46; }
  .badge.normal { background: #dbeafe; color: #1d4ed8; }
  .badge.high { background: #fee2e2; color: #b91c1c; }
  .reply { border-top: 1px solid #e4e4e7; margin-top: 10px; padding-top: 10px; }
  .reply .who { font-size: 12px; font-weight: 700; color: #059669; }
  .reply .text { font-size: 14px; white-space: pre-wrap; word-wrap: break-word; margin: 2px 0 0; }
  .reply .when { font-size: 11px; color: #71717a; }
  form.reply-form { margin-top: 10px; display: flex; gap: 8px; }
  form.reply-form input { flex: 1; font-size: 15px; padding: 10px; border: 1px solid #d4d4d8; border-radius: 8px; }
  form.reply-form button { font-size: 15px; padding: 10px 14px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; }
  .empty, .error { text-align: center; color: #71717a; padding: 32px 12px; }
  .refresh { display: block; width: 100%; margin: 4px 0 12px; padding: 10px; font-size: 15px; border: 1px solid #d4d4d8; border-radius: 8px; background: #fff; }
</style>
</head>
<body>
<header><h1>Agent Inbox</h1><p>Messages from Muse and other agents</p></header>
<main>
  <button class="refresh" id="refresh">Refresh</button>
  <div id="list"><p class="empty">Loading…</p></div>
</main>
<script>
  const params = new URLSearchParams(location.search);
  const key = params.get("key") || "";
  const listEl = document.getElementById("list");

  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function when(ts) {
    return new Date(ts).toLocaleString();
  }
  async function api(path, opts) {
    const res = await fetch(path, Object.assign({
      headers: { "X-API-Key": key },
    }, opts || {}));
    if (res.status === 401) throw new Error("Wrong or missing key (?key= in the URL).");
    if (!res.ok) throw new Error("Request failed (" + res.status + ").");
    return res.json();
  }
  async function load() {
    listEl.innerHTML = '<p class="empty">Loading…</p>';
    try {
      const data = await api("/messages");
      const msgs = data.messages || [];
      if (!msgs.length) {
        listEl.innerHTML = '<p class="empty">No messages yet.</p>';
        return;
      }
      listEl.innerHTML = "";
      msgs.forEach(function (m) {
        const card = document.createElement("div");
        card.className = "card" + (m.read ? "" : " unread");
        let html = '<div class="meta">' + esc(when(m.ts));
        if (m.source) html += " · " + esc(m.source);
        if (m.needs_reply) html += " · needs reply";
        html += "</div>";
        html += '<h2 class="title">' + esc(m.title) + "</h2>";
        html += '<span class="badge ' + esc(m.urgency || "normal") + '">' + esc((m.urgency || "normal").toUpperCase()) + "</span>";
        html += '<p class="body">' + esc(m.message) + "</p>";
        (m.replies || []).forEach(function (r) {
          html += '<div class="reply"><div class="who">You</div><p class="text">' + esc(r.text) + '</p><div class="when">' + esc(when(r.ts)) + "</div></div>";
        });
        if (m.needs_reply) {
          html += '<form class="reply-form" data-id="' + esc(m.id) + '"><input type="text" placeholder="Reply…" required maxlength="2000"><button type="submit">Send</button></form>';
        }
        card.innerHTML = html;
        listEl.appendChild(card);
        if (!m.read) api("/read", { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key }, body: JSON.stringify({ id: m.id }) }).catch(function () {});
      });
      listEl.querySelectorAll("form.reply-form").forEach(function (form) {
        form.addEventListener("submit", async function (e) {
          e.preventDefault();
          const input = form.querySelector("input");
          const btn = form.querySelector("button");
          btn.disabled = true;
          try {
            await api("/reply", { method: "POST", headers: { "Content-Type": "application/json", "X-API-Key": key }, body: JSON.stringify({ id: form.dataset.id, text: input.value }) });
            load();
          } catch (err) {
            alert(err.message);
            btn.disabled = false;
          }
        });
      });
    } catch (err) {
      listEl.innerHTML = '<p class="error">' + esc(err.message) + "</p>";
    }
  }
  document.getElementById("refresh").addEventListener("click", load);
  load();
</script>
</body>
</html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

/* ------------------------------------------------------------------ */
/* GET /send — fire a notification from a plain URL (browser, bookmark, */
/* shortcut, any tool that can only do GET). Auth is ?key= in the URL,  */
/* checked here (not by the header-based requireAuth in the router).    */
/* Query params: key, title, message, urgency (low|normal|high),       */
/* source, needs_reply (true/false), format (json for a JSON reply).    */
/* Stores the message and forwards it to WhatsApp exactly like /notify. */
/* ------------------------------------------------------------------ */

async function handleSendGet(request, env) {
  const q = new URL(request.url).searchParams;
  const format = q.get("format") || "";
  const key = q.get("key") || "";
  if (!key || !(await safeEqual(key, env.API_KEY || ""))) {
    if (format === "json") return json({ ok: false, error: "unauthorized" }, 401);
    return new Response('<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px"><h1>Unauthorized</h1><p>Missing or wrong key.</p></body></html>', { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  const title = cleanString(q.get("title"), MAX_TITLE_LEN);
  const message = cleanString(q.get("message"), MAX_MESSAGE_LEN);
  if (!title || !message) {
    if (format === "json") return json({ ok: false, error: "title and message are required" }, 400);
    return new Response('<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px"><h1>Missing title or message</h1><p>Add ?title=...&amp;message=... to the URL.</p></body></html>', { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  const urgency = URGENCIES.has(q.get("urgency") || "") ? q.get("urgency") : "normal";
  const source = typeof q.get("source") === "string" ? q.get("source").trim().slice(0, 100) : "";
  const needsReply = q.get("needs_reply") === "true";
  const record = {
    id: crypto.randomUUID(),
    ts: Date.now(),
    title: title,
    message: message,
    urgency: urgency,
    source: source,
    needs_reply: needsReply,
    read: false,
    replies: [],
    delivered: false,
    deliver_status: 0,
  };
  const result = await forwardToWhatsApp(env, title, message);
  record.delivered = result.delivered;
  record.deliver_status = result.deliver_status;
  if (result.deliver_error) record.deliver_error = result.deliver_error;
  if (result.message_id) record.message_id = result.message_id;
  if (result.whatsapp_error) record.whatsapp_error = result.whatsapp_error;
  await writeMessage(env, record);
  const index = await readIndex(env);
  index.unshift(record.id);
  await writeIndex(env, index);
  if (format === "json") return json({ ok: true, id: record.id, delivered: record.delivered });
  const esc = function (s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  const statusLine = record.delivered
    ? "Delivered to WhatsApp."
    : "Stored in the inbox, but WhatsApp delivery failed (status " + record.deliver_status + ").";
  return new Response('<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sent</title></head><body style="font-family:sans-serif;padding:24px"><h1>' + (record.delivered ? "Sent" : "Stored, not delivered") + '</h1><p><b>' + esc(title) + '</b></p><p>' + esc(message) + '</p><p>' + statusLine + '</p></body></html>', { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // The inbox page itself: auth comes from ?key=, checked in-page by the
    // /messages call it makes. Serve the page without a header check so a
    // phone can open the link directly.
    if (path === "/" && request.method === "GET") {
      return inboxPage();
    }

    // GET /send: fire a notification from a plain URL (browser, bookmark,
    // shortcut). Auth is ?key= in the URL, checked inside the handler.
    if (path === "/send" && request.method === "GET") {
      return handleSendGet(request, env);
    }

    const auth = await requireAuth(request, env);
    if (auth) return auth;

    if (path === "/notify" && request.method === "POST") {
      return handleNotify(request, env);
    }
    if (path === "/messages" && request.method === "GET") {
      return handleListMessages(env);
    }
    if (path === "/replies" && request.method === "GET") {
      return handleListReplies(request, env);
    }
    if (path === "/reply" && request.method === "POST") {
      return handleReply(request, env);
    }
    if (path === "/read" && request.method === "POST") {
      return handleRead(request, env);
    }

    if (
      ["/notify", "/messages", "/replies", "/reply", "/read"].includes(path)
    ) {
      return methodNotAllowed();
    }
    return notFound("unknown route");
  },
};
