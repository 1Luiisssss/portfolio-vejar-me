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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request);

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

    return json({ error: "Not found" }, 404, headers);
  }
};
