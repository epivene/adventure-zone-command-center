import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export const transactionalPurposes = [
  "contract",
  "invoice",
  "deposit",
  "requested_information",
  "booking_logistics",
] as const;
export type MessagePurpose =
  "marketing" | (typeof transactionalPurposes)[number];
export const suppressionError = (code = "MARKETING_RECIPIENT_SUPPRESSED") =>
  Object.assign(new Error(code), { code });
export function normalizeEmail(value: string) {
  const email = value.trim().toLowerCase();
  // Deliberately do not fold dots, plus aliases, or domains: shared inbox identity matters.
  if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(email))
    throw suppressionError("MARKETING_EMAIL_INVALID");
  return email;
}
export function addresses(value: string | null | undefined): string[] {
  const found =
    (value ?? "").match(
      /[A-Z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
    ) ?? [];
  return [...new Set(found.map((e) => normalizeEmail(e.trim())))];
}
export function headers(raw: string) {
  if (raw.length > 40_000_000 || !/^[\w-]+$/.test(raw))
    throw suppressionError("MARKETING_MIME_INVALID");
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  const head = mime.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
  const values = (name: string) =>
    [...head.matchAll(new RegExp("^" + name + ":[ \\t]*(.*)$", "gim"))].map(
      (m) => m[1],
    );
  if (
    values("Resent-To").length ||
    values("Resent-Cc").length ||
    values("Resent-Bcc").length
  )
    throw suppressionError("MARKETING_MIME_REVIEW_REQUIRED");
  const recipientFields = ["To", "Cc", "Bcc"].flatMap(values);
  // Reject unparsed or encoded recipient syntax rather than silently missing an address.
  for (const field of recipientFields) {
    if (
      /=\?|[\r\n]/.test(field) ||
      (field.match(/@/g)?.length ?? 0) !== addresses(field).length
    )
      throw suppressionError("MARKETING_RECIPIENT_REVIEW_REQUIRED");
  }
  const recipients = [...new Set(recipientFields.flatMap(addresses))];
  if (!recipients.length)
    throw suppressionError("MARKETING_RECIPIENT_REVIEW_REQUIRED");
  return { mime, values, recipients };
}
export const digestRaw = (raw: string) =>
  createHash("sha256").update(raw).digest("hex");
function secret() {
  const s = process.env.MARKETING_UNSUBSCRIBE_SECRET;
  if (!s || Buffer.from(s, "base64").length !== 32)
    throw suppressionError("MARKETING_UNSUBSCRIBE_CONFIG_REQUIRED");
  return Buffer.from(s, "base64");
}
function hmac(value: string) {
  return createHmac("sha256", secret()).update(value).digest("base64url");
}
function equal(a: string, b: string) {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
// Encrypt the address as well as signing the token; URLs never disclose recipients.
export function issueUnsubscribeToken(email: string, now = Date.now()) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", secret(), iv);
  const body = Buffer.concat([
    cipher.update(
      JSON.stringify({
        v: 1,
        email: normalizeEmail(email),
        exp: now + 5 * 366 * 86400000,
      }),
      "utf8",
    ),
    cipher.final(),
  ]);
  const payload = Buffer.concat([iv, cipher.getAuthTag(), body]).toString(
    "base64url",
  );
  return payload + "." + hmac("unsubscribe:" + payload);
}
export function readUnsubscribeToken(token: string, now = Date.now()): string {
  try {
    if (token.length > 1200 || !/^[\w-]+\.[\w-]+$/.test(token))
      throw new Error();
    const [payload, signature] = token.split(".");
    if (!equal(signature, hmac("unsubscribe:" + payload))) throw new Error();
    const data = Buffer.from(payload, "base64url"),
      decipher = createDecipheriv(
        "aes-256-gcm",
        secret(),
        data.subarray(0, 12),
      );
    decipher.setAuthTag(data.subarray(12, 28));
    const p = JSON.parse(
      Buffer.concat([
        decipher.update(data.subarray(28)),
        decipher.final(),
      ]).toString(),
    );
    if (p.v !== 1 || !Number.isFinite(p.exp) || p.exp < now) throw new Error();
    return normalizeEmail(p.email);
  } catch {
    throw suppressionError("MARKETING_TOKEN_INVALID");
  }
}
const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export function marketingFooter(email: string, html: boolean) {
  const base = process.env.MARKETING_PUBLIC_ORIGIN,
    address = process.env.MARKETING_BUSINESS_MAILING_ADDRESS;
  const reply = normalizeEmail(
    process.env.MARKETING_REPLY_TO ?? "theadventurezone12@gmail.com",
  );
  if (
    !base ||
    !address?.trim() ||
    /[\r\n]/.test(base + reply) ||
    new URL(base).protocol !== "https:" ||
    new URL(base).origin !== base
  )
    throw suppressionError("MARKETING_UNSUBSCRIBE_CONFIG_REQUIRED");
  const url =
    base + "/api/marketing/unsubscribe/" + issueUnsubscribeToken(email);
  const mailto = "mailto:" + reply + "?subject=Unsubscribe";
  return {
    url,
    mailto,
    body: html
      ? `<div data-az-marketing-footer="true"><p><a href="${url}">Unsubscribe from marketing emails</a> or <a href="${mailto}">reply with Unsubscribe</a>.</p><p>${escapeHtml(address)}</p></div>`
      : `\n\nUnsubscribe from marketing emails: ${url}\nOr reply with Unsubscribe: ${mailto}\n${address}`,
  };
}
/** Called by trusted server composition code only. The proof binds purpose to exact MIME. */
export function attestPurpose(raw: string, purpose: MessagePurpose) {
  if (purpose === "marketing") return raw;
  const proof = hmac("purpose:" + purpose + ":" + purposePayload(raw));
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  return Buffer.from(`X-AZ-Purpose: ${purpose}; ${proof}\r\n` + mime).toString(
    "base64url",
  );
}
export function trustedPurpose(raw: string): MessagePurpose {
  const mime = Buffer.from(raw, "base64url").toString("utf8");
  const head = mime.split(/\r?\n\r?\n/)[0];
  const proofs = [...head.matchAll(/^X-AZ-Purpose: ([a-z_]+); ([\w-]+)\r?$/gm)];
  const m = proofs.length === 1 ? proofs[0] : null;
  if (!m || !transactionalPurposes.includes(m[1] as any)) return "marketing";
  const original = Buffer.from(mime.replace(m[0] + "\n", "")).toString(
    "base64url",
  );
  try {
    return equal(m[2], hmac("purpose:" + m[1] + ":" + purposePayload(original)))
      ? (m[1] as MessagePurpose)
      : "marketing";
  } catch {
    return "marketing";
  }
}
export function authoredText(text: string, html = "") {
  // Never scan our quoted promotional footer as an incoming request.
  const cleaned = html
    .replace(/<[^>]*data-az-marketing-footer=[\s\S]*$/i, "")
    .replace(/<blockquote\b[\s\S]*$/i, "")
    .replace(/<[^>]*class=["'][^"']*(?:gmail_quote|yahoo_quoted)[\s\S]*$/i, "");
  return (
    (html &&
    /blockquote|gmail_quote|yahoo_quoted|data-az-marketing-footer/i.test(html)
      ? ""
      : text) || cleaned.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")
  )
    .split(
      /\n\s*(?:On .+wrote:|From:|_{4,}|-{2,}\s*(?:Original|Forwarded) message)/i,
    )[0]
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n")
    .trim();
}
export function requestIntent(subject: string, text: string, html = "") {
  const authored = authoredText(text, html);
  const mailto = /^\s*unsubscribe\s*$/i.test(subject);
  const candidate = authored
    .split("\n")
    .filter(
      (line) =>
        !/(?:https?:|mailto:|(?:click|reply|subject|to opt).{0,50}unsubscribe|if you.{0,50}unsubscribe)/i.test(
          line,
        ),
    )
    .join("\n");
  const request =
    /\b(?:unsubscribe(?: me| us)?|remove (?:me|us|this (?:address|email)|my email(?: address)?|our .{0,30}) (?:from|off)|take (?:me|us) off|stop (?:sending|emailing|contacting|all (?:marketing )?emails)|(?:I|we) (?:would like|want|wish) to (?:unsubscribe|opt out)|no more (?:marketing )?emails|do not (?:email|contact|send (?:me |us )?(?:any )?(?:more )?(?:marketing )?emails)|don't (?:email|contact))\b/i.test(
      candidate,
    );
  const org =
    /\b(?:entire (?:organization|organisation|company)|all (?:our |of our )?(?:addresses|staff|employees|departments)|organization[- ]wide|company[- ]wide)\b/i.test(
      authored,
    );
  // A subject-only mailto request is valid, but a discussion about unsubscribing needs review.
  const negated =
    /\b(?:do not|don't|not asking to|how (?:do|can)|if you|can I)\s+(?:want to\s+)?(?:unsubscribe|remove|take)/i.test(
      authored,
    );
  return {
    request: (mailto || request) && !negated,
    organization: org,
    authored,
    source: mailto ? ("mailto" as const) : ("incoming_reply" as const),
  };
}
/** Preserve existing HTML and footer content. Append compliance details at composition time. */
export function promotionalContent(email: string, body: string, html: boolean) {
  if (!process.env.MARKETING_UNSUBSCRIBE_SECRET)
    return { body, headers: [] as string[] };
  const existing = body.match(
    /https:\/\/[^\s"<>]+\/api\/marketing\/unsubscribe\/([\w-]+\.[\w-]+)/,
  );
  let footer: ReturnType<typeof marketingFooter>;
  if (existing && readUnsubscribeToken(existing[1]) === normalizeEmail(email)) {
    const generated = marketingFooter(email, html);
    const complete =
      body.includes(process.env.MARKETING_BUSINESS_MAILING_ADDRESS ?? "") &&
      body.includes(generated.mailto) &&
      /Unsubscribe/i.test(body);
    footer = {
      ...generated,
      url: existing[0],
      body: complete ? "" : generated.body.replace(generated.url, existing[0]),
    };
  } else footer = marketingFooter(email, html);
  const updated = footer.body
    ? html && /<\/body>/i.test(body)
      ? body.replace(/<\/body>/i, footer.body + "</body>")
      : body + footer.body
    : body;
  return {
    body: updated,
    headers: [
      `List-Unsubscribe: <${footer.url}>, <${footer.mailto}>`,
      ...(process.env.MARKETING_ONE_CLICK_DKIM_CONFIRMED === "true"
        ? ["List-Unsubscribe-Post: List-Unsubscribe=One-Click"]
        : []),
    ],
  };
}
/** Decode only text leaf parts, never attachments or forwarded message bodies. */
export function visibleMimeBody(mime: string, depth = 0): string {
  if (depth > 12) throw suppressionError("MARKETING_MIME_REVIEW_REQUIRED");
  const match = mime.match(/\r?\n\r?\n/);
  if (!match) return "";
  const head = mime.slice(0, match.index).replace(/\r?\n[ \t]+/g, " "),
    body = mime.slice(match.index! + match[0].length);
  if (/^Content-Disposition:\s*attachment/im.test(head)) return "";
  const type =
    head.match(/^Content-Type:\s*([^;\r\n]+)/im)?.[1].toLowerCase() ??
    "text/plain";
  if (type.startsWith("multipart/")) {
    const boundary = head.match(/boundary=(?:"([^"\r\n]+)"|([^;\s]+))/i);
    if (!boundary) throw suppressionError("MARKETING_MIME_REVIEW_REQUIRED");
    return body
      .split("--" + (boundary[1] ?? boundary[2]))
      .slice(1, -1)
      .map((part) => visibleMimeBody(part.replace(/^\r?\n/, ""), depth + 1))
      .join("\n");
  }
  if (!["text/plain", "text/html"].includes(type)) return "";
  const encoding = head
    .match(/^Content-Transfer-Encoding:\s*(.+)/im)?.[1]
    .trim()
    .toLowerCase();
  const decoded =
    encoding === "base64"
      ? Buffer.from(body.replace(/\s/g, ""), "base64").toString("utf8")
      : encoding === "quoted-printable"
        ? body
            .replace(/=\r?\n/g, "")
            .replace(/=([0-9a-f]{2})/gi, (_, h) =>
              String.fromCharCode(parseInt(h, 16)),
            )
        : body;
  return decoded
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi, " $1 ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}
function purposePayload(raw: string) {
  const { mime, values } = headers(raw);
  const body = mime
    .split(/\r?\n\r?\n/)
    .slice(1)
    .join("\r\n\r\n")
    .replace(/\r?\n/g, "\r\n")
    .trim();
  return (
    JSON.stringify(
      [
        "To",
        "Cc",
        "Bcc",
        "Subject",
        "Content-Type",
        "Content-Transfer-Encoding",
        "In-Reply-To",
        "References",
      ].map((n) => [n, values(n)]),
    ) +
    ":" +
    body
  );
}
