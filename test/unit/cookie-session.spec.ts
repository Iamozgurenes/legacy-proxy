// Fork feature: HttpOnly cookie sessions for the webmail origins listed in
// COOKIE_AUTH_ORIGINS. Guards the behaviour across upstream merges.

import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { bootProxy, startFakeImap, type FakeImap } from "./fake-imap.js";

const WEBMAIL = "https://webmail.test";
const OTHER = "https://other.example";

let imap: FakeImap;
let app: FastifyInstance;
let dir: string;
beforeAll(async () => {
  process.env.COOKIE_AUTH_ORIGINS = `${WEBMAIL}/`;
  imap = await startFakeImap({ "uma@test.local": "pw" });
  ({ app, dir } = await bootProxy(imap));
}, 60_000);
afterAll(async () => {
  delete process.env.COOKIE_AUTH_ORIGINS;
  await app.close();
  await imap.close();
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* left for the OS temp cleanup */
  }
});

function cookieFrom(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : String(raw);
  return first.split(";")[0]!;
}

async function cookieLogin(slot = 0) {
  return app.inject({
    method: "POST",
    url: "/api/login",
    headers: { origin: WEBMAIL },
    payload: { username: "uma@test.local", password: "pw", cookieSession: true, rememberMe: true, slot },
  });
}

describe("cookie sessions", () => {
  it("sets an HttpOnly cookie and returns no token to an allowed origin", async () => {
    const res = await cookieLogin(2);
    expect(res.statusCode).toBe(200);
    expect(res.json().token).toBeUndefined();
    const setCookie = String(res.headers["set-cookie"]);
    expect(setCookie).toMatch(/^legacy_proxy_session_2=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Max-Age=/);
  });

  it("refuses a cookie login from an origin that is not listed", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: OTHER },
      payload: { username: "uma@test.local", password: "pw", cookieSession: true },
    });
    expect(res.statusCode).toBe(403);
  });

  it("authenticates JMAP with the cookie of the named slot, only from the allowed origin", async () => {
    const cookie = cookieFrom(await cookieLogin(1));
    const ok = await app.inject({
      method: "GET",
      url: "/jmap/session",
      headers: { origin: WEBMAIL, cookie, "x-jmap-cookie-slot": "1" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");

    const wrongSlot = await app.inject({
      method: "GET",
      url: "/jmap/session",
      headers: { origin: WEBMAIL, cookie, "x-jmap-cookie-slot": "0" },
    });
    expect(wrongSlot.statusCode).toBe(401);

    const foreign = await app.inject({ method: "GET", url: "/jmap/session", headers: { origin: OTHER, cookie } });
    expect(foreign.statusCode).toBe(401);
    expect(foreign.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("logout ends the session and clears the cookie", async () => {
    const cookie = cookieFrom(await cookieLogin(0));
    const out = await app.inject({
      method: "POST",
      url: "/api/logout",
      headers: { origin: WEBMAIL, cookie },
      payload: { slot: 0 },
    });
    expect(out.statusCode).toBe(200);
    expect(String(out.headers["set-cookie"])).toMatch(/Max-Age=0/);
    const after = await app.inject({ method: "GET", url: "/jmap/session", headers: { origin: WEBMAIL, cookie } });
    expect(after.statusCode).toBe(401);
  });
});
