import { describe, expect, it } from "vitest";
import {
  LOGTO_PROVIDER_ID,
  buildLogtoOAuthConfig,
  getLogtoConfig,
  logtoAuthorizationParams,
  mapLogtoProfile,
} from "@/lib/auth/logto";

const FULL_ENV = {
  LOGTO_ENDPOINT: "https://auth.example.com/",
  LOGTO_APP_ID: "app-id",
  LOGTO_APP_SECRET: "app-secret",
};

describe("getLogtoConfig", () => {
  it("is null (feature off) when any variable is missing or blank", () => {
    expect(getLogtoConfig({})).toBeNull();
    expect(getLogtoConfig({ ...FULL_ENV, LOGTO_ENDPOINT: undefined })).toBeNull();
    expect(getLogtoConfig({ ...FULL_ENV, LOGTO_APP_ID: "" })).toBeNull();
    expect(getLogtoConfig({ ...FULL_ENV, LOGTO_APP_SECRET: "   " })).toBeNull();
  });

  it("derives issuer + discovery URL from the endpoint, trimming trailing slashes", () => {
    expect(getLogtoConfig(FULL_ENV)).toEqual({
      endpoint: "https://auth.example.com",
      appId: "app-id",
      appSecret: "app-secret",
      issuer: "https://auth.example.com/oidc",
      discoveryUrl: "https://auth.example.com/oidc/.well-known/openid-configuration",
    });
  });

  it("rejects a non-http(s) endpoint instead of half-enabling", () => {
    expect(getLogtoConfig({ ...FULL_ENV, LOGTO_ENDPOINT: "auth.example.com" })).toBeNull();
    expect(getLogtoConfig({ ...FULL_ENV, LOGTO_ENDPOINT: "ftp://auth.example.com" })).toBeNull();
  });
});

describe("buildLogtoOAuthConfig", () => {
  it("uses OIDC discovery, PKCE, issuer validation and the openid profile email scopes", () => {
    const cfg = buildLogtoOAuthConfig(getLogtoConfig(FULL_ENV)!);
    expect(cfg).toMatchObject({
      providerId: LOGTO_PROVIDER_ID,
      clientId: "app-id",
      clientSecret: "app-secret",
      discoveryUrl: "https://auth.example.com/oidc/.well-known/openid-configuration",
      issuer: "https://auth.example.com/oidc",
      requireIssuerValidation: true,
      pkce: true,
      scopes: ["openid", "profile", "email"],
    });
    expect(LOGTO_PROVIDER_ID).toBe("logto");
  });
});

describe("logtoAuthorizationParams", () => {
  it("maps allow-listed social shortcuts to direct_sign_in", () => {
    expect(logtoAuthorizationParams({ directSignIn: "github" })).toEqual({
      direct_sign_in: "social:github",
    });
    expect(logtoAuthorizationParams({ directSignIn: "google" })).toEqual({
      direct_sign_in: "social:google",
    });
  });

  it("maps the sign-up intent to first_screen=register", () => {
    expect(logtoAuthorizationParams({ firstScreen: "register" })).toEqual({
      first_screen: "register",
    });
  });

  it("drops anything not on the allow-list", () => {
    expect(logtoAuthorizationParams(undefined)).toEqual({});
    expect(logtoAuthorizationParams({})).toEqual({});
    expect(logtoAuthorizationParams({ directSignIn: "social:github" })).toEqual({});
    expect(logtoAuthorizationParams({ directSignIn: "facebook" })).toEqual({});
    expect(logtoAuthorizationParams({ directSignIn: ["github"] })).toEqual({});
    expect(logtoAuthorizationParams({ firstScreen: "reset_password" })).toEqual({});
  });
});

describe("mapLogtoProfile", () => {
  it("keeps the Logto sub as the account id", () => {
    expect(mapLogtoProfile({ sub: "abc", name: "Ada", email: "a@x.io" })).toMatchObject({
      id: "abc",
      name: "Ada",
    });
  });

  it("falls back to username, then email local part, when name is empty", () => {
    expect(mapLogtoProfile({ sub: "abc", username: "ada", email: "a@x.io" }).name).toBe("ada");
    expect(mapLogtoProfile({ sub: "abc", name: null, email: "ada.l@x.io" }).name).toBe("ada.l");
  });

  it("maps picture to image", () => {
    expect(mapLogtoProfile({ sub: "abc", name: "A", picture: "https://x/p.png" }).image).toBe(
      "https://x/p.png",
    );
  });
});
