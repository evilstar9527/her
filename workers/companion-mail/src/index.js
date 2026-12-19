// companion-mail：companion@example.org 的收发 Worker。
//   POST /send          (Bearer) {subject, text, html?, in_reply_to?} -> 发给 OWNER_ADDRESS
//   GET  /inbox?after=  (Bearer) 取入站邮件（按 id 升序）
//   POST /inbox/ack     (Bearer) {ids:[...]} 删除已取邮件
//   GET  /portrait.png  公开，由 [assets] 直接返回
//   email()             Email Routing 入站：收件人 + 白名单 + DKIM/SPF+DMARC 校验后入 KV（14 天）
import { EmailMessage } from "cloudflare:email";
import { parseEmail, extractAddress, verifyAuth, truncateUtf8, buildMime } from "./mime.js";

const TTL_SECONDS = 14 * 86400;
const MAX_TEXT_BYTES = 50 * 1024;
const MAX_RAW_BYTES = 10 * 1024 * 1024;
const ID_RE = /^\d{13}-[0-9a-f]{8}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });

async function authorized(request, env) {
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
  if (!m || !env.COMPANION_MAIL_TOKEN) return false;
  // 先 SHA-256 统一长度，再常量时间比较
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(m[1].trim())),
    crypto.subtle.digest("SHA-256", enc.encode(env.COMPANION_MAIL_TOKEN)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const body = await request.text();
  if (body.length > maxBytes) throw new Error("body too large");
  return JSON.parse(body);
}

async function handleSend(request, env) {
  let body;
  try {
    body = await readJson(request);
  } catch (e) {
    return json({ error: "invalid json: " + e.message }, 400);
  }
  const { subject, text, html, in_reply_to: inReplyTo } = body || {};
  if (typeof subject !== "string" || !subject.trim() || subject.length > 300)
    return json({ error: "subject: non-empty string ≤ 300 chars required" }, 400);
  if (typeof text !== "string" || !text.trim()) return json({ error: "text: non-empty string required" }, 400);
  if (html != null && typeof html !== "string") return json({ error: "html must be a string" }, 400);
  if (inReplyTo != null && !(typeof inReplyTo === "string" && /^<[^<>\s]+>$/.test(inReplyTo)))
    return json({ error: "in_reply_to must look like <id@host>" }, 400);

  const messageId = `<${crypto.randomUUID()}@${env.COMPANION_ADDRESS.split("@")[1]}>`;
  const raw = buildMime({
    fromName: env.COMPANION_NAME,
    fromAddr: env.COMPANION_ADDRESS,
    to: env.OWNER_ADDRESS,
    subject,
    text,
    html: html || undefined,
    messageId,
    inReplyTo,
  });
  try {
    await env.SEND.send(new EmailMessage(env.COMPANION_ADDRESS, env.OWNER_ADDRESS, raw));
  } catch (e) {
    return json({ error: "send failed: " + e.message }, 502);
  }
  return json({ ok: true, message_id: messageId });
}

async function listIds(env) {
  const ids = [];
  let cursor;
  do {
    const page = await env.INBOX.list({ prefix: "m:", cursor });
    for (const k of page.keys) ids.push(k.name.slice(2));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && ids.length < 5000);
  return ids.sort();
}

async function handleInbox(url, env) {
  const after = url.searchParams.get("after") || "";
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "20", 10) || 20, 1), 50);
  const pending = (await listIds(env)).filter((id) => id > after);
  const page = pending.slice(0, limit);
  const messages = (await Promise.all(page.map((id) => env.INBOX.get("m:" + id, "json")))).filter(Boolean);
  return json({
    messages,
    cursor: page.length ? page[page.length - 1] : after || null,
    more: pending.length > page.length,
  });
}

async function handleAck(request, env) {
  let body;
  try {
    body = await readJson(request, 64 * 1024);
  } catch (e) {
    return json({ error: "invalid json: " + e.message }, 400);
  }
  const ids = Array.isArray(body?.ids) ? body.ids.filter((id) => typeof id === "string" && ID_RE.test(id)) : [];
  if (!ids.length) return json({ error: "ids: non-empty array of message ids required" }, 400);
  await Promise.all(ids.map((id) => env.INBOX.delete("m:" + id)));
  return json({ ok: true, acked: ids.length });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    if (!["POST /send", "GET /inbox", "POST /inbox/ack"].includes(route)) return new Response("Not Found", { status: 404 });
    if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401);
    if (route === "POST /send") return handleSend(request, env);
    if (route === "GET /inbox") return handleInbox(url, env);
    return handleAck(request, env);
  },

  async email(message, env) {
    const companion = env.COMPANION_ADDRESS.toLowerCase();
    if (message.to.toLowerCase() !== companion) return message.setReject("Unknown recipient");
    if (message.rawSize > MAX_RAW_BYTES) return message.setReject("Message too large");

    const allowed = new Set(env.ALLOWED_SENDERS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const mail = parseEmail(raw);
    const from = extractAddress(mail.get("from"));
    if (!from || !allowed.has(from)) {
      console.log("reject: sender not allowed", { envelope: message.from, from });
      return message.setReject("Sender not allowed");
    }
    const auth = verifyAuth(mail.headers, from.split("@")[1]);
    if (!auth.ok) {
      console.log("reject: auth failed", { from, reason: auth.reason });
      return message.setReject("Authentication failed");
    }

    const now = Date.now();
    const rand = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const id = `${now}-${rand}`;
    const { text, truncated } = truncateUtf8(mail.text, MAX_TEXT_BYTES);
    const record = {
      id,
      from,
      subject: mail.get("subject"),
      date: mail.get("date"),
      message_id: mail.get("message-id"),
      text,
      truncated,
      auth: auth.reason,
      received_at: new Date(now).toISOString(),
    };
    await env.INBOX.put("m:" + id, JSON.stringify(record), { expirationTtl: TTL_SECONDS });
    console.log("stored", { id, from, auth: auth.reason, bytes: raw.length });
  },
};
