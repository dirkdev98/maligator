import assert from "node:assert/strict";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";

const policy = {
  issuer: "https://desk.example.invalid",
  audience: "repair-api",
  algorithms: ["HS256"],
};
const evaluationTime = new Date("2031-04-04T12:00:00Z");
const fixtureKey = new TextEncoder().encode("a fictional repair desk fixture credential");
const claims = z.object({
  sub: z.string().min(1),
  scope: z.string(),
  shop: z.enum(["north", "south"]),
});
const change = z.object({
  description: z.string().trim().min(4),
}).strict();

async function issue({ subject = "Mae", scope = "tickets:read", shop = "north", audience = policy.audience, expires = 30 } = {}) {
  const issued = Math.floor(evaluationTime.getTime() / 1000);
  return new SignJWT({ scope, shop })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(policy.issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt(issued - 60)
    .setExpirationTime(issued + expires)
    .sign(fixtureKey);
}

function permission(scope) {
  return async (context, next) => {
    const identity = context.get("identity");
    if (!identity.scope.split(" ").includes(scope)) {
      return context.json({ error: "insufficient scope" }, 403);
    }
    await next();
  };
}

function ticketService() {
  const app = new Hono();
  const repairs = new Map([
    ["north", [{ description: "Replace pump gasket", openedBy: "Jo" }]],
    ["south", [{ description: "Inspect motor relay", openedBy: "Lou" }]],
  ]);
  app.use("/tickets", async (context, next) => {
    const authorization = context.req.header("authorization") ?? "";
    const match = /^Bearer (\S+)$/.exec(authorization);
    if (!match) {
      context.header("www-authenticate", 'Bearer realm="repairs"');
      return context.json({ error: "bearer token required" }, 401);
    }
    let identity;
    try {
      const { payload } = await jwtVerify(match[1], fixtureKey, {
        ...policy,
        currentDate: evaluationTime,
        requiredClaims: ["sub", "exp", "iat", "shop", "scope"],
      });
      const parsed = claims.safeParse(payload);
      if (!parsed.success) return context.json({ error: "unsupported claims" }, 401);
      identity = parsed.data;
    } catch (error) {
      context.header("www-authenticate", 'Bearer error="invalid_token"');
      const message = error.code === "ERR_JWT_EXPIRED" ? "session expired" : "token refused";
      return context.json({ error: message }, 401);
    }
    context.set("identity", identity);
    await next();
  });
  app.get("/tickets", permission("tickets:read"), (context) => {
    const { shop } = context.get("identity");
    return context.json({ shop, tickets: repairs.get(shop) });
  });
  app.post("/tickets", permission("tickets:write"), async (context) => {
    const payload = await context.req.json().catch(() => undefined);
    const parsed = change.safeParse(payload);
    if (!parsed.success) return context.json({ error: "description required" }, 422);
    const { sub, shop } = context.get("identity");
    const ticket = { description: parsed.data.description, openedBy: sub };
    repairs.get(shop).push(ticket);
    return context.json(ticket, 201);
  });
  return app;
}

async function exercise(origin) {
  async function send(label, { token, method = "GET", data, status, expected, challenge }) {
    const headers = { "content-type": "application/json" };
    if (token) headers.authorization = "Bearer " + token;
    const response = await fetch(new URL("/tickets", origin), {
      method,
      headers,
      body: JSON.stringify(data),
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("www-authenticate"), challenge ?? null);
    const result = await response.json();
    assert.deepEqual(result, expected);
    console.log(label, status);
    console.log("body", JSON.stringify(result));
    if (challenge) console.log("challenge", challenge);
  }

  const north = await issue();
  const south = await issue({ subject: "Liv", shop: "south" });
  const supervisor = await issue({ subject: "Liv", shop: "south", scope: "tickets:read tickets:write" });
  const expired = await issue({ expires: -1 });
  const wrongAudience = await issue({ audience: "other-api" });
  const unknownShop = await issue({ shop: "east" });
  await send("anonymous", {
    status: 401, expected: { error: "bearer token required" }, challenge: 'Bearer realm="repairs"',
  });
  await send("expired", {
    token: expired, status: 401, expected: { error: "session expired" },
    challenge: 'Bearer error="invalid_token"',
  });
  await send("wrong audience", {
    token: wrongAudience, status: 401, expected: { error: "token refused" },
    challenge: 'Bearer error="invalid_token"',
  });
  await send("unsupported shop", { token: unknownShop, status: 401, expected: { error: "unsupported claims" } });
  const pump = { description: "Replace pump gasket", openedBy: "Jo" };
  const relay = { description: "Inspect motor relay", openedBy: "Lou" };
  const next = { description: "Repaint switch panel", openedBy: "Liv" };
  await send("north read", { token: north, status: 200, expected: { shop: "north", tickets: [pump] } });
  await send("south read", { token: south, status: 200, expected: { shop: "south", tickets: [relay] } });
  await send("read-only account tried to write", {
    token: south, method: "POST", data: next, status: 403, expected: { error: "insufficient scope" },
  });
  await send("invalid ticket", {
    token: supervisor, method: "POST", data: { description: "" }, status: 422,
    expected: { error: "description required" },
  });
  await send("supervisor opened ticket", {
    token: supervisor, method: "POST", data: { description: " Repaint switch panel " },
    status: 201, expected: next,
  });
  await send("south refreshed", {
    token: south, status: 200, expected: { shop: "south", tickets: [relay, next] },
  });
  await send("north refreshed", { token: north, status: 200, expected: { shop: "north", tickets: [pump] } });
}

const app = ticketService();
const server = serve({
  fetch: app.fetch,
  hostname: "127.0.0.1",
  port: 0,
});
await once(server, "listening");
try {
  const address = server.address();
  assert(address && typeof address !== "string");
  await exercise(`http://127.0.0.1:${address.port}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
