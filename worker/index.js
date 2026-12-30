export class RateLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    let input;
    try {
      input = await request.json();
    } catch {
      return new Response("Invalid limiter request", { status: 400 });
    }

    const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 5;
    const windowMs = Number.isInteger(input.windowMs) && input.windowMs > 0
      ? input.windowMs
      : 3600000;

    const now = Date.now();
    const timestamps = (await this.state.storage.get("timestamps") || [])
      .filter((timestamp) => now - timestamp < windowMs);

    if (timestamps.length >= limit) {
      await this.state.storage.put("timestamps", timestamps);
      return Response.json({ ok: false }, { status: 429 });
    }

    timestamps.push(now);
    await this.state.storage.put("timestamps", timestamps);
    return Response.json({ ok: true });
  }
}

const REVIEWS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_status_created ON reviews(status, created_at DESC);
`;

export class ReviewsStore {
  constructor(state) {
    this.state = state;
    try {
      this.state.storage.sql.exec(REVIEWS_TABLE_SQL);
    } catch (error) {
      console.error("reviews store init failed:", String(error && error.message || error).slice(0, 200));
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/internal/create" && request.method === "POST") {
        const input = await request.json().catch(() => null);
        if (!input || typeof input !== "object") return Response.json({ error: "invalid" }, { status: 400 });
        const id = String(input.id || "");
        const name = String(input.name || "").trim().slice(0, 60);
        const rating = Number(input.rating);
        const comment = String(input.comment || "").trim().slice(0, 600);
        const now = Date.now();
        if (!id || name.length < 2 || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 5) {
          return Response.json({ error: "invalid review" }, { status: 400 });
        }
        this.state.storage.sql.exec(
          "INSERT INTO reviews (id, name, rating, comment, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
          id, name, rating, comment, now, now
        );
        return Response.json({ ok: true, id });
      }

      if (url.pathname === "/internal/list-approved" && request.method === "GET") {
        const rows = this.state.storage.sql.exec(
          "SELECT id, name, rating, comment, created_at FROM reviews WHERE status = 'approved' ORDER BY created_at DESC LIMIT 50"
        ).toArray();
        const agg = this.state.storage.sql.exec(
          "SELECT COUNT(*) AS count, COALESCE(AVG(rating), 0) AS average FROM reviews WHERE status = 'approved'"
        ).toArray()[0] || { count: 0, average: 0 };
        return Response.json({
          reviews: rows.map((r) => ({ id: r.id, name: r.name, rating: Number(r.rating), comment: r.comment, createdAt: Number(r.created_at) })),
          average: Number(agg.average || 0),
          count: Number(agg.count || 0),
        });
      }

      if (url.pathname === "/internal/set-status" && request.method === "POST") {
        const input = await request.json().catch(() => null);
        if (!input || typeof input !== "object") return Response.json({ error: "invalid" }, { status: 400 });
        const id = String(input.id || "");
        const status = String(input.status || "");
        if (!id || !["approved", "rejected"].includes(status)) {
          return Response.json({ error: "invalid status" }, { status: 400 });
        }
        this.state.storage.sql.exec(
          "UPDATE reviews SET status = ?, updated_at = ? WHERE id = ?",
          status, Date.now(), id
        );
        return Response.json({ ok: true, id, status });
      }

      if (url.pathname === "/internal/get" && request.method === "GET") {
        const id = url.searchParams.get("id") || "";
        const row = this.state.storage.sql.exec(
          "SELECT id, name, rating, comment, status, created_at FROM reviews WHERE id = ? LIMIT 1", id
        ).toArray()[0];
        if (!row) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json({ id: row.id, name: row.name, rating: Number(row.rating), comment: row.comment, status: row.status, createdAt: Number(row.created_at) });
      }

      return Response.json({ error: "not found" }, { status: 404 });
    } catch (error) {
      console.error("reviews store failed:", String(error && error.message || error).slice(0, 300));
      return Response.json({ error: "store unavailable" }, { status: 500 });
    }
  }
}

const ALLOWED_ORIGINS = new Set([
  "https://vejar.me",
  "https://www.vejar.me"
]);

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff"
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders }
  });
}

function requestOrigin(request) {
  const origin = request.headers.get("Origin");
  if (origin) return origin;

  // Same-origin GET requests may omit the Origin header.
  const referer = request.headers.get("Referer");
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }

  if (request.headers.get("Sec-Fetch-Site") === "same-origin") {
    return new URL(request.url).origin;
  }

  return null;
}

function isAllowedOrigin(request) {
  return ALLOWED_ORIGINS.has(requestOrigin(request));
}

function corsHeaders(request) {
  const origin = requestOrigin(request);
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "vary": "Origin"
  };
}

async function checkRateLimit(env, ip, kind, limit, windowMs) {
  const id = env.RATE_LIMITER.idFromName(`${ip || "unknown"}:${kind}`);
  const limiter = env.RATE_LIMITER.get(id);
  const response = await limiter.fetch("https://rate-limit.internal/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ limit, windowMs })
  });
  return response.status === 200;
}

async function issueAblyToken(env, headers, url) {
  if (!env.ABLY_API_KEY || !env.ABLY_API_KEY.includes(":")) {
    return json({ error: "Authentication service not configured" }, 503, headers);
  }

  const keyName = env.ABLY_API_KEY.split(":")[0];
  const requestedClientId = url ? url.searchParams.get("clientId") || "" : "";
  const clientId = /^[^\s*][^\s]{0,127}$/.test(requestedClientId) ? requestedClientId : null;
  let response;
  try {
    response = await fetch(
      "https://rest.ably.io/keys/" + encodeURIComponent(keyName) + "/requestToken",
      {
        method: "POST",
        headers: {
          "authorization": "Basic " + btoa(env.ABLY_API_KEY),
          "content-type": "application/json"
        },
        body: JSON.stringify({
          capability: JSON.stringify({ visitors: ["subscribe", "presence"] }),
          ttl: 3600000,
          timestamp: Date.now(),
          keyName,
          ...(clientId ? { clientId } : {})
        })
      }
    );
  } catch (error) {
    console.error("ably token fetch failed:", String(error && error.message || error).slice(0, 200));
    return json({ error: "Authentication service unavailable" }, 502, headers);
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    console.error("ably token request failed:", response.status, detail.slice(0, 500));
    return json({ error: "Could not issue access token" }, 502, headers);
  }

  return json(await response.json(), 200, headers);
}

async function sendContact(request, env, headers) {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM || !env.CONTACT_TO) {
    return json({ error: "Contact service not configured" }, 503, headers);
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return json({ error: "Invalid request" }, 400, headers);
  }

  if (new TextEncoder().encode(rawBody).byteLength > 12000) {
    return json({ error: "Message too large" }, 413, headers);
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid request" }, 400, headers);
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return json({ error: "Invalid request" }, 400, headers);
  }

  // Honeypot: silently discard automated submissions.
  if (typeof data.website === "string" && data.website.trim()) {
    return json({ ok: true }, 200, headers);
  }

  const name = String(data.name || "").trim().slice(0, 80);
  const lastName = String(data.lastName || "").trim().slice(0, 80);
  const email = String(data.email || "").trim().slice(0, 254);
  const message = String(data.message || "").trim().slice(0, 4000);

  if (
    name.length < 2 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    message.length < 10
  ) {
    return json({ error: "Please check the required fields" }, 400, headers);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await checkRateLimit(env, ip, "contact", 5, 3600000))) {
    return json({ error: "Too many messages. Please try again later." }, 429, headers);
  }

  const text = [
    "New portfolio message — vejar.me",
    "",
    "Name: " + name + (lastName ? " " + lastName : ""),
    "Email: " + email,
    "",
    "Message:",
    message
  ].join("\n");

  let sent;
  try {
    sent = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "authorization": "Bearer " + env.RESEND_API_KEY,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        from: env.RESEND_FROM,
        to: [env.CONTACT_TO],
        reply_to: email,
        subject: "Portfolio contact — " + name,
        text
      })
    });
  } catch {
    return json({ error: "Could not send message right now" }, 502, headers);
  }

  if (!sent.ok) return json({ error: "Could not send message right now" }, 502, headers);
  return json({ ok: true }, 200, headers);
}

function reviewsStore(env) {
  if (!env.REVIEWS) return null;
  return env.REVIEWS.get(env.REVIEWS.idFromName("reviews-main"));
}

async function storeCall(env, pathname, init) {
  const store = reviewsStore(env);
  if (!store) return null;
  return store.fetch("https://reviews.internal" + pathname, init);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(String(a || ""));
  const y = enc.encode(String(b || ""));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendReviewModerationEmail(env, review) {
  const approveSig = await hmacHex(env.REVIEW_ADMIN_TOKEN, `approve:${review.id}`);
  const rejectSig = await hmacHex(env.REVIEW_ADMIN_TOKEN, `reject:${review.id}`);
  const base = "https://vejar.me/api/reviews/moderate";
  const approveUrl = `${base}?id=${encodeURIComponent(review.id)}&action=approve&sig=${approveSig}`;
  const rejectUrl = `${base}?id=${encodeURIComponent(review.id)}&action=reject&sig=${rejectSig}`;
  const text = [
    "Nueva reseña pendiente — vejar.me",
    "",
    `Nombre: ${review.name}`,
    `Estrellas: ${review.rating}/5`,
    "",
    review.comment,
    "",
    `Aprobar: ${approveUrl}`,
    `Rechazar: ${rejectUrl}`,
    "",
    "Si no reconoces esta solicitud, ignora este correo. La reseña no es pública hasta aprobarla.",
  ].join("\n");
  const html = `<!doctype html><meta charset="utf-8"><p>Nueva reseña pendiente — vejar.me</p><p><b>${escapeHtml(review.name)}</b> · ${review.rating}/5 estrellas</p><blockquote>${escapeHtml(review.comment).replace(/\n/g, "<br>")}</blockquote><p><a href="${approveUrl}">Aprobar reseña</a> · <a href="${rejectUrl}">Rechazar reseña</a></p><p style="color:#666;font-size:12px">La reseña no es pública hasta aprobarla.</p>`;
  const sent = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "authorization": "Bearer " + env.RESEND_API_KEY,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      from: env.RESEND_FROM,
      to: [env.CONTACT_TO],
      subject: "Nueva reseña por moderar — vejar.me",
      text,
      html
    })
  });
  return sent.ok;
}

async function listApprovedReviews(env, headers) {
  const res = await storeCall(env, "/internal/list-approved", { method: "GET" });
  if (!res) return json({ error: "Reviews service not configured" }, 503, headers);
  if (!res.ok) return json({ error: "Could not load reviews" }, 502, headers);
  const data = await res.json().catch(() => ({ reviews: [], average: 0, count: 0 }));
  return json({
    reviews: Array.isArray(data.reviews) ? data.reviews : [],
    average: Number(data.average || 0),
    count: Number(data.count || 0),
  }, 200, headers);
}

async function createReview(request, env, headers) {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM || !env.CONTACT_TO || !env.REVIEW_ADMIN_TOKEN || !reviewsStore(env)) {
    return json({ error: "Reviews service not configured" }, 503, headers);
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return json({ error: "Invalid request" }, 400, headers);
  }
  if (new TextEncoder().encode(rawBody).byteLength > 8000) {
    return json({ error: "Review too large" }, 413, headers);
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid request" }, 400, headers);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return json({ error: "Invalid request" }, 400, headers);
  }

  // Honeypot: discard silently, without storing or emailing.
  if (typeof data.website === "string" && data.website.trim()) {
    return json({ ok: true, pending: true }, 200, headers);
  }

  const name = String(data.name || "").trim().slice(0, 60);
  const comment = String(data.comment || "").trim().slice(0, 600);
  const rating = Number(data.rating);
  if (name.length < 2 || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length < 5) {
    return json({ error: "Please check the required fields" }, 400, headers);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await checkRateLimit(env, ip, "review", 3, 3600000))) {
    return json({ error: "Too many reviews. Please try again later." }, 429, headers);
  }

  const id = crypto.randomUUID();
  const created = await storeCall(env, "/internal/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, name, rating, comment })
  });
  if (!created || !created.ok) {
    return json({ error: "Could not save review" }, 502, headers);
  }

  let mailed = false;
  try {
    mailed = await sendReviewModerationEmail(env, { id, name, rating, comment });
  } catch (error) {
    console.error("review moderation email failed:", String(error && error.message || error).slice(0, 200));
  }
  if (!mailed) {
    console.error("review moderation email rejected by Resend for id", id);
  }

  // Never echo the review as public; it stays pending until moderation.
  return json({ ok: true, pending: true }, 201, headers);
}

async function moderateReview(request, env, url) {
  const id = url.searchParams.get("id") || "";
  const action = url.searchParams.get("action") || "";
  const sig = url.searchParams.get("sig") || "";
  const page = (title, body, status = 200) => new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><body style="font-family:Inter,system-ui,sans-serif;background:#0a0a0a;color:#f4f4f5;padding:40px 24px;line-height:1.6">${body}</body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } }
  );

  if (!env.REVIEW_ADMIN_TOKEN || !reviewsStore(env)) {
    return page("Moderación no configurada", "<h1>Moderación no configurada</h1><p>Falta el secreto de moderación o el almacenamiento de reseñas.</p>", 503);
  }
  if (!id || !["approve", "reject"].includes(action) || !sig) {
    return page("Enlace inválido", "<h1>Enlace inválido</h1><p>Este enlace de moderación está incompleto.</p>", 400);
  }
  const expected = await hmacHex(env.REVIEW_ADMIN_TOKEN, `${action}:${id}`);
  if (!timingSafeEqual(sig, expected)) {
    return page("Sin permiso", "<h1>Sin permiso</h1><p>La firma de este enlace no es válida.</p>", 403);
  }

  const status = action === "approve" ? "approved" : "rejected";
  const updated = await storeCall(env, "/internal/set-status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, status })
  });
  if (!updated || !updated.ok) {
    return page("No se pudo actualizar", "<h1>No se pudo actualizar</h1><p>La reseña puede que ya no exista o haya un error temporal.</p>", 502);
  }

  const got = await storeCall(env, `/internal/get?id=${encodeURIComponent(id)}`, { method: "GET" });
  const review = got && got.ok ? await got.json().catch(() => null) : null;
  const verb = action === "approve" ? "aprobada" : "rechazada";
  const detail = review
    ? `<p><b>${escapeHtml(review.name)}</b> · ${Number(review.rating)}/5</p><blockquote>${escapeHtml(review.comment)}</blockquote>`
    : "";
  return page("Reseña actualizada", `<h1>Reseña ${verb}</h1>${detail}<p>Ya puedes cerrar esta pestaña. ${action === "approve" ? "La reseña ya es pública en vejar.me." : "La reseña no se publicó."}</p>`);
}

const SECURITY_TXT = `Contact: mailto:luis@vejar.me
Expires: 2027-12-31T00:00:00.000Z
Preferred-Languages: es, en
Canonical: https://vejar.me/.well-known/security.txt
Policy: https://vejar.me/#contacto
`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request);

    // Public security.txt (GitHub Pages cannot serve dot-directories). No origin gate: any crawler may fetch it.
    if (url.pathname === "/.well-known/security.txt" && request.method === "GET") {
      return new Response(SECURITY_TXT, {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff"
        }
      });
    }

    // Moderation links arrive from email clients; protect them with the HMAC token instead of Origin.
    if (url.pathname === "/api/reviews/moderate" && request.method === "GET") {
      return moderateReview(request, env, url);
    }

    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(request)) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers });
    }

    if (!isAllowedOrigin(request)) return json({ error: "Forbidden" }, 403);

    if (url.pathname === "/api/ably-token" && request.method === "GET") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!(await checkRateLimit(env, ip, "ably", 30, 3600000))) {
        return json({ error: "Too many token requests" }, 429, headers);
      }
      return issueAblyToken(env, headers, url);
    }

    if (url.pathname === "/api/contact" && request.method === "POST") {
      return sendContact(request, env, headers);
    }

    if (url.pathname === "/api/reviews" && request.method === "GET") {
      return listApprovedReviews(env, headers);
    }

    if (url.pathname === "/api/reviews" && request.method === "POST") {
      return createReview(request, env, headers);
    }

    return json({ error: "Not found" }, 404, headers);
  }
};
