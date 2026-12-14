import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { captcha } from "better-auth/plugins";
import { afterEach, describe, expect, it } from "vitest";
import {
  TURNSTILE_IP_HEADERS,
  TURNSTILE_PROTECTED_ENDPOINTS,
  buildTurnstileCaptchaOptions,
  getTurnstileConfig,
} from "@/lib/auth/turnstile";

const FULL_ENV = {
  TURNSTILE_SITE_KEY: "0x4AAAAAABBBBBBCCCCCC",
  TURNSTILE_SECRET_KEY: "0x4AAAAAABBBBBBDDDDDD",
};

describe("getTurnstileConfig", () => {
  it("returns null when either variable is missing or blank", () => {
    expect(getTurnstileConfig({})).toBeNull();
    expect(getTurnstileConfig({ TURNSTILE_SITE_KEY: FULL_ENV.TURNSTILE_SITE_KEY })).toBeNull();
    expect(getTurnstileConfig({ TURNSTILE_SECRET_KEY: FULL_ENV.TURNSTILE_SECRET_KEY })).toBeNull();
    expect(getTurnstileConfig({ ...FULL_ENV, TURNSTILE_SITE_KEY: "   " })).toBeNull();
    expect(getTurnstileConfig({ ...FULL_ENV, TURNSTILE_SECRET_KEY: "" })).toBeNull();
  });

  it("trims and returns siteKey + secretKey when both are set", () => {
    expect(
      getTurnstileConfig({
        TURNSTILE_SITE_KEY: `  ${FULL_ENV.TURNSTILE_SITE_KEY}  `,
        TURNSTILE_SECRET_KEY: ` ${FULL_ENV.TURNSTILE_SECRET_KEY}\n`,
      }),
    ).toEqual({
      siteKey: FULL_ENV.TURNSTILE_SITE_KEY,
      secretKey: FULL_ENV.TURNSTILE_SECRET_KEY,
    });
  });
});

describe("buildTurnstileCaptchaOptions", () => {
  it("protects sign-up, sign-in, password reset, and verification email resend", () => {
    const cfg = getTurnstileConfig(FULL_ENV)!;
    const opts = buildTurnstileCaptchaOptions(cfg, "https://ai.firetable.tech");

    expect(opts).toEqual({
      provider: "cloudflare-turnstile",
      secretKey: FULL_ENV.TURNSTILE_SECRET_KEY,
      endpoints: [...TURNSTILE_PROTECTED_ENDPOINTS],
      allowedHostnames: ["ai.firetable.tech"],
    });
    expect(opts.endpoints).toEqual(
      expect.arrayContaining([
        "/sign-up/email",
        "/sign-in/email",
        "/request-password-reset",
        "/send-verification-email",
      ]),
    );
  });

  it("omits allowedHostnames for localhost and loopback dev URLs", () => {
    const cfg = getTurnstileConfig(FULL_ENV)!;
    for (const url of [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "not-a-url",
    ]) {
      const opts = buildTurnstileCaptchaOptions(cfg, url);
      expect(opts.allowedHostnames).toBeUndefined();
    }
  });
});

describe("Better Auth captcha plugin integration", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  async function startMockSiteVerify(
    handler: (body: Record<string, unknown>) => Record<string, unknown>,
  ) {
    const received: Array<Record<string, unknown>> = [];
    const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        received.push(parsed);
        const reply = handler(parsed);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply));
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    servers.push(srv);
    const { port } = srv.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/siteverify`, received };
  }

  function makeCtx() {
    return {
      options: {
        basePath: "/api/auth",
        advanced: {
          ipAddress: {
            ipAddressHeaders: [...TURNSTILE_IP_HEADERS],
          },
        },
      },
      logger: { error: () => {} },
    };
  }

  it("rejects protected endpoints with 400 when x-captcha-response header is missing", async () => {
    const cfg = getTurnstileConfig(FULL_ENV)!;
    const plugin = captcha(buildTurnstileCaptchaOptions(cfg, "https://ai.firetable.tech"));
    const ctx = makeCtx();

    for (const endpoint of TURNSTILE_PROTECTED_ENDPOINTS) {
      const req = new Request(`https://ai.firetable.tech/api/auth${endpoint}`, {
        method: "POST",
      });
      const result = await plugin.onRequest(req, ctx as never);
      expect(result?.response?.status).toBe(400);
    }
  });

  it("does not block unprotected endpoints like get-session or OAuth", async () => {
    const cfg = getTurnstileConfig(FULL_ENV)!;
    const plugin = captcha(buildTurnstileCaptchaOptions(cfg, "https://ai.firetable.tech"));
    const ctx = makeCtx();

    for (const path of ["/get-session", "/sign-in/social", "/verify-email"]) {
      const req = new Request(`https://ai.firetable.tech/api/auth${path}`, { method: "GET" });
      const result = await plugin.onRequest(req, ctx as never);
      expect(result).toBeUndefined();
    }
  });

  it("verifies token with siteverify, forwards cf-connecting-ip, and enforces hostname", async () => {
    const mock = await startMockSiteVerify((body) => {
      if (body.response === "valid-token") {
        return { success: true, hostname: "ai.firetable.tech" };
      }
      if (body.response === "wrong-host-token") {
        return { success: true, hostname: "evil.example" };
      }
      return { success: false, "error-codes": ["invalid-input-response"] };
    });

    const cfg = getTurnstileConfig(FULL_ENV)!;
    const plugin = captcha({
      ...buildTurnstileCaptchaOptions(cfg, "https://ai.firetable.tech"),
      siteVerifyURLOverride: mock.url,
    });
    const ctx = makeCtx();

    const validReq = new Request("https://ai.firetable.tech/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "x-captcha-response": "valid-token",
        "cf-connecting-ip": "203.0.113.42",
        "x-forwarded-for": "172.18.0.1",
      },
    });
    expect(await plugin.onRequest(validReq, ctx as never)).toBeUndefined();
    expect(mock.received[0]).toEqual({
      secret: FULL_ENV.TURNSTILE_SECRET_KEY,
      response: "valid-token",
      remoteip: "203.0.113.42",
    });

    const badReq = new Request("https://ai.firetable.tech/api/auth/sign-up/email", {
      method: "POST",
      headers: { "x-captcha-response": "bad-token" },
    });
    expect((await plugin.onRequest(badReq, ctx as never))?.response?.status).toBe(403);

    const wrongHostReq = new Request("https://ai.firetable.tech/api/auth/send-verification-email", {
      method: "POST",
      headers: { "x-captcha-response": "wrong-host-token" },
    });
    expect((await plugin.onRequest(wrongHostReq, ctx as never))?.response?.status).toBe(403);
  });
});
