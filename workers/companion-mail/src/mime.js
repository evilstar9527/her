// 零依赖 MIME 工具：解析入站邮件（取 text/plain，没有则 html 去标签）、校验 Authentication-Results、拼出站 MIME。
// 内部用 "binary string"（每个字符 = 一个字节）处理原始邮件，字符集解码放到最后。

const enc = new TextEncoder();

export function bytesToBinary(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
}

function binaryToBytes(s) {
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff;
  return u;
}

function decodeCharset(bin, charset) {
  let cs = (charset || "utf-8").toLowerCase().trim();
  if (cs === "us-ascii" || cs === "ascii") cs = "utf-8";
  try {
    return new TextDecoder(cs).decode(binaryToBytes(bin));
  } catch {
    return new TextDecoder("utf-8").decode(binaryToBytes(bin));
  }
}

function safeAtob(s) {
  try {
    return atob(s.replace(/[^A-Za-z0-9+/=]/g, ""));
  } catch {
    return "";
  }
}

// RFC 2047 encoded-word：=?charset?B|Q?...?=
export function decodeWords(s) {
  if (!s || !s.includes("=?")) return s || "";
  return s
    .replace(/(\?=)\s+(?==\?)/g, "$1")
    .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, charset, mode, text) => {
      const bin =
        mode.toUpperCase() === "B"
          ? safeAtob(text)
          : text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
      return decodeCharset(bin, charset.split("*")[0]);
    });
}

function splitHeadBody(bin) {
  const i = bin.indexOf("\n\n");
  return i < 0 ? [bin, ""] : [bin.slice(0, i), bin.slice(i + 2)];
}

// 返回 [[lowerName, rawValue], ...]，保持原始顺序（最上面的在前）
export function parseHeaders(head) {
  const out = [];
  for (const line of head.replace(/\n[ \t]+/g, " ").split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
  }
  return out;
}

function parseParams(value) {
  const [type, ...rest] = (value || "").split(";");
  const params = {};
  const re = /;\s*([^=\s;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;]*)/g;
  let m;
  while ((m = re.exec(";" + rest.join(";")))) {
    let v = m[2].trim();
    if (v.startsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, "$1");
    params[m[1].toLowerCase()] = v;
  }
  return { type: type.trim().toLowerCase(), params };
}

function decodeTransfer(body, encoding) {
  const e = (encoding || "").toLowerCase().trim();
  if (e === "base64") return safeAtob(body);
  if (e === "quoted-printable")
    return body.replace(/=[ \t]*\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return body;
}

function headerOf(headers, name) {
  const h = headers.find(([n]) => n === name);
  return h ? h[1] : "";
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function walk(bin, found, depth) {
  const [head, body] = splitHeadBody(bin);
  const headers = parseHeaders(head);
  const ct = parseParams(headerOf(headers, "content-type") || "text/plain");
  const disposition = headerOf(headers, "content-disposition").toLowerCase();
  if (ct.type.startsWith("multipart/") && ct.params.boundary && depth < 10) {
    const segs = ("\n" + body).split(new RegExp("\\n--" + escapeRe(ct.params.boundary)));
    for (const seg of segs.slice(1)) {
      if (seg.startsWith("--")) break;
      walk(seg.slice(seg.indexOf("\n") + 1), found, depth + 1);
    }
    return;
  }
  if (disposition.startsWith("attachment")) return;
  if (ct.type === "text/plain" && found.text == null)
    found.text = decodeCharset(decodeTransfer(body, headerOf(headers, "content-transfer-encoding")), ct.params.charset);
  else if (ct.type === "text/html" && found.html == null)
    found.html = decodeCharset(decodeTransfer(body, headerOf(headers, "content-transfer-encoding")), ct.params.charset);
}

export function htmlToText(html) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 解析原始邮件字节：{ headers, get(name), getAll(name), text }
export function parseEmail(rawBytes) {
  const bin = bytesToBinary(rawBytes).replace(/\r\n/g, "\n");
  const headers = parseHeaders(splitHeadBody(bin)[0]);
  const found = {};
  walk(bin, found, 0);
  const text = (found.text != null ? found.text : found.html != null ? htmlToText(found.html) : "")
    .replace(/\r\n?/g, "\n")
    .trim();
  return {
    headers,
    get: (name) => decodeWords(headerOf(headers, name.toLowerCase())),
    getAll: (name) => headers.filter(([n]) => n === name.toLowerCase()).map(([, v]) => v),
    text,
  };
}

// "用户 <A@B.com>" -> "a@b.com"；多个地址或无法解析返回 ""
export function extractAddress(value) {
  const v = (value || "").replace(/"(?:[^"\\]|\\.)*"/g, "").replace(/\([^)]*\)/g, "");
  if (v.includes(",")) return "";
  const m = v.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/) || v.match(/([^\s<>]+@[^\s<>]+)/);
  return m ? m[1].toLowerCase() : "";
}

export function truncateUtf8(s, maxBytes) {
  const b = enc.encode(s);
  if (b.length <= maxBytes) return { text: s, truncated: false };
  return { text: new TextDecoder().decode(b.slice(0, maxBytes)).replace(/�$/, ""), truncated: true };
}

// 只信任最上面一条由 mx.cloudflare.net 写的（ARC-）Authentication-Results：
// dkim=pass 且 header.d 与 From 域对齐，或 spf=pass + dmarc=pass。
export function verifyAuth(headers, fromDomain) {
  fromDomain = (fromDomain || "").toLowerCase();
  if (!fromDomain) return { ok: false, reason: "no from domain" };
  const ar = headers.find(([n, v]) => {
    if (n !== "authentication-results" && n !== "arc-authentication-results") return false;
    const body = n === "arc-authentication-results" ? v.replace(/^\s*i=\d+\s*;\s*/i, "") : v;
    return /^mx\.cloudflare\.net\s*(;|$)/i.test(body);
  });
  if (!ar) return { ok: false, reason: "no cloudflare authentication-results" };
  const results = ar[1]
    .replace(/\([^)]*\)/g, "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  const aligned = (d) => d === fromDomain || fromDomain.endsWith("." + d);
  let dkim = false;
  let spf = false;
  let dmarc = false;
  for (const r of results) {
    const m = r.match(/^(dkim|spf|dmarc)\s*=\s*(\w+)(.*)$/i);
    if (!m || m[2].toLowerCase() !== "pass") continue;
    const method = m[1].toLowerCase();
    const prop = (key) => {
      const p = m[3].match(new RegExp("(?:^|\\s)" + key.replace(".", "\\.") + '\\s*=\\s*"?([^\\s";]+)', "i"));
      return p ? p[1].toLowerCase() : "";
    };
    if (method === "dkim" && aligned(prop("header.d"))) dkim = true;
    if (method === "spf") spf = true;
    if (method === "dmarc" && aligned(prop("header.from"))) dmarc = true;
  }
  if (dkim) return { ok: true, reason: "dkim" };
  if (spf && dmarc) return { ok: true, reason: "spf+dmarc" };
  return { ok: false, reason: "auth not aligned: " + ar[1].slice(0, 300) };
}

// ---- 出站 ----

function b64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function wrap76(s) {
  return s.replace(/.{1,76}/g, "$&\r\n");
}

// 非 ASCII 头部值编码为 UTF-8 B encoded-word，按码点切分，单个 word ≤ 45 字节原文
export function encodeHeader(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  const words = [];
  let cur = "";
  for (const ch of s) {
    if (enc.encode(cur + ch).length > 45) {
      words.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words.map((w) => "=?UTF-8?B?" + b64(enc.encode(w)) + "?=").join("\r\n ");
}

function textPart(type, content) {
  return `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` + wrap76(b64(enc.encode(content)));
}

export function buildMime({ fromName, fromAddr, to, subject, text, html, messageId, inReplyTo, date = new Date() }) {
  const oneLine = (s) => String(s).replace(/[\r\n]+/g, " ");
  const head = [
    `From: ${encodeHeader(oneLine(fromName))} <${fromAddr}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(oneLine(subject))}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
  ];
  if (inReplyTo) head.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`);
  if (!html) return head.join("\r\n") + "\r\n" + textPart("text/plain", text);
  const boundary = "companion-" + crypto.randomUUID();
  head.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return (
    head.join("\r\n") +
    "\r\n\r\n" +
    `--${boundary}\r\n` +
    textPart("text/plain", text) +
    `--${boundary}\r\n` +
    textPart("text/html", html) +
    `--${boundary}--\r\n`
  );
}
