import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEmail, extractAddress, verifyAuth, buildMime, truncateUtf8, decodeWords } from "../src/mime.js";

const enc = new TextEncoder();
const CF_AR =
  "mx.cloudflare.net; dkim=pass header.d=gmail.com header.s=20230601 header.b=abc; dmarc=pass header.from=gmail.com policy.dmarc=none; spf=pass (mx.cloudflare.net: domain of demoowner@example.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=demoowner@example.com; arc=none smtp.remote-ip=1.2.3.4";

function gmailReply() {
  const b = "000000000000abc";
  return enc.encode(
    [
      `Authentication-Results: ${CF_AR}`,
      "From: =?UTF-8?B?SmFzcGVy?= <DemoOwner@example.com>",
      "To: companion@example.org",
      "Subject: =?UTF-8?B?W+a1i+ivlV0g5Zue5L+h?=",
      "Date: Sun, 13 Dec 2026 08:00:00 +0000",
      "Message-ID: <abc@mail.gmail.com>",
      `Content-Type: multipart/alternative; boundary="${b}"`,
      "",
      `--${b}`,
      "Content-Type: text/plain; charset=\"UTF-8\"",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "=E4=BD=A0=E5=A5=BD Companion=",
      "",
      `--${b}`,
      "Content-Type: text/html; charset=\"UTF-8\"",
      "",
      "<div>你好 Companion</div>",
      `--${b}--`,
      "",
    ].join("\r\n"),
  );
}

test("parses gmail multipart reply", () => {
  const m = parseEmail(gmailReply());
  assert.equal(m.get("subject"), "[测试] 回信");
  assert.equal(extractAddress(m.get("from")), "demoowner@example.com");
  assert.equal(m.get("message-id"), "<abc@mail.gmail.com>");
  assert.equal(m.text, "你好 Companion");
  assert.deepEqual(verifyAuth(m.headers, "gmail.com"), { ok: true, reason: "dkim" });
});

test("html-only falls back to stripped text", () => {
  const m = parseEmail(enc.encode("Content-Type: text/html; charset=utf-8\r\n\r\n<p>a&amp;b</p><br>c<style>x{}</style>"));
  assert.equal(m.text, "a&b\n\nc");
});

test("auth: rejects missing / misaligned / lower forged results", () => {
  assert.equal(verifyAuth([], "gmail.com").ok, false);
  const bad = [["authentication-results", "mx.cloudflare.net; dkim=pass header.d=evil.com; spf=fail; dmarc=fail header.from=gmail.com"]];
  assert.equal(verifyAuth(bad, "gmail.com").ok, false);
  const forgedBelow = [
    ["authentication-results", "mx.cloudflare.net; dkim=none; spf=softfail; dmarc=fail header.from=gmail.com"],
    ["authentication-results", CF_AR],
  ];
  assert.equal(verifyAuth(forgedBelow, "gmail.com").ok, false);
  const arc = [["arc-authentication-results", "i=1; " + CF_AR]];
  assert.equal(verifyAuth(arc, "gmail.com").ok, true);
  const spfDmarc = [["authentication-results", "mx.cloudflare.net; dkim=none; dmarc=pass header.from=gmail.com; spf=pass smtp.mailfrom=x@gmail.com"]];
  assert.deepEqual(verifyAuth(spfDmarc, "gmail.com"), { ok: true, reason: "spf+dmarc" });
});

test("extractAddress", () => {
  assert.equal(extractAddress('"Doe, J" <J@X.com>'), "j@x.com");
  assert.equal(extractAddress("a@x.com, b@y.com"), "");
});

test("buildMime round-trips through parser", () => {
  const raw = buildMime({
    fromName: "Companion",
    fromAddr: "companion@example.org",
    to: "demoowner@example.com",
    subject: "[测试] 来自 Companion 的一封很长很长很长很长很长很长很长很长的信",
    text: "第一行\n第二行",
    html: '<p>第一行</p><img src="https://x/portrait.png">',
    messageId: "<1@example.org>",
    inReplyTo: "<abc@mail.gmail.com>",
  });
  assert.match(raw, /^From: Companion <companion@example.org>\r\n/);
  assert.match(raw, /In-Reply-To: <abc@mail.gmail.com>/);
  assert.ok(raw.split("\r\n").every((l) => l.length <= 998));
  const m = parseEmail(enc.encode(raw));
  assert.equal(m.get("subject"), "[测试] 来自 Companion 的一封很长很长很长很长很长很长很长很长的信");
  assert.equal(m.text, "第一行\n第二行");
  const plain = parseEmail(enc.encode(buildMime({ fromName: "Companion", fromAddr: "l@e.org", to: "a@b.c", subject: "hi", text: "yo", messageId: "<2@e.org>" })));
  assert.equal(plain.text, "yo");
});

test("truncateUtf8 and decodeWords", () => {
  const { text, truncated } = truncateUtf8("你好世界", 7);
  assert.equal(text, "你好");
  assert.equal(truncated, true);
  assert.equal(decodeWords("=?utf-8?Q?a_b=E4=BD=A0?= =?utf-8?Q?c?="), "a b你c");
});
