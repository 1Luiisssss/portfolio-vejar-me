export class RateLimiter {
  constructor(state) { this.state = state; }

  async fetch(request) {
    const { limit = 5, windowMs = 3600000 } = await request.json();
    const now = Date.now();
    const timestamps = (await this.state.storage.get("timestamps") || [])
      .filter((timestamp) => now - timestamp < windowMs);

    if (timestamps.length >= limit) {
      return Response.json({ ok: false }, { status: 429 });
    }

    timestamps.push(now);
    await this.state.storage.put("timestamps", timestamps);
    return Response.json({ ok: true });
  }
}

const SITE_ORIGIN = "https://vejar.me";
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function isAllowedOrigin(request) {
  return request.headers.get("Origin") === SITE_ORIGIN;
}

async function checkRateLimit(env, ip, limit, windowMs) {
  const id = env.RATE_LIMITER.idFromName(ip || "unknown");
  const limiter = env.RATE_LIMITER.get(id);
  const response = await limiter.fetch("https://rate-limit.internal/check", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ limit, windowMs })
  });
  return response.status === 200;
}

async function issueAblyToken(env) {
  if (!env.ABLY_API_KEY || !env.ABLY_API_KEY.includes(":")) {
    return json({ error: "Authentication service not configured" }, 503);
  }

  const keyName = env.ABLY_API_KEY.split(":")[0];
  const response = await fetch(
    "https://rest.ably.io/keys/" + encodeURIComponent(keyName) + "/requestToken",
    {
      method: "POST",
      headers: {
        "authorization": "Basic " + btoa(env.ABLY_API_KEY),
        "content-type": "application/json"
      },
      body: JSON.stringify({
        capability: JSON.stringify({ visitors: ["subscribe", "presence"] }),
        ttl: 3600000
      })
    }
  );

  if (!response.ok) {
    return json({ error: "Could not issue access token" }, 502);
  }

  return json(await response.json());
}

async function sendContact(request, env) {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM || !env.CONTACT_TO) {
    return json({ error: "Contact service not configured" }, 503);
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > 12000) return json({ error: "Message too large" }, 413);

  let data;
  try {
    data = await request.json();
  } catch {
    return json({ error: "Invalid request" }, 400);
  }

  // Honeypot: silently discard automated submissions.
  if (typeof data.website === "string" && data.website.trim()) {
    return json({ ok: true });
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
    return json({ error: "Please check the required fields" }, 400);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await checkRateLimit(env, ip, 5, 3600000))) {
    return json({ error: "Too many messages. Please try again later." }, 429);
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

  const sent = await fetch("https://api.resend.com/emails", {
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

  if (!sent.ok) return json({ error: "Could not send message right now" }, 502);
  return json({ ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (!isAllowedOrigin(request)) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": SITE_ORIGIN,
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "vary": "Origin"
        }
      });
    }

    if (!isAllowedOrigin(request)) return json({ error: "Forbidden" }, 403);

    if (url.pathname === "/api/ably-token" && request.method === "GET") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (!(await checkRateLimit(env, ip, 30, 3600000))) {
        return json({ error: "Too many token requests" }, 429);
      }
      return issueAblyToken(env);
    }

    if (url.pathname === "/api/contact" && request.method === "POST") {
      return sendContact(request, env);
    }

    return json({ error: "Not found" }, 404);
  }
};
