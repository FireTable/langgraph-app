import { describe, expect, it } from "vitest";
import {
  centeredPopupFeatures,
  hintsForEntry,
  parseAuthChannelMessage,
  parseEntry,
  popupCompleteUrl,
  popupStartUrl,
  prefersRedirect,
} from "@/lib/auth/logto-popup";

describe("logto popup helpers", () => {
  it("centres a 460x640 popup over the opener window", () => {
    expect(
      centeredPopupFeatures({ screenX: 100, screenY: 50, outerWidth: 1460, outerHeight: 940 }),
    ).toBe("popup=yes,width=460,height=640,left=600,top=200");
  });

  it("never positions the popup off-screen", () => {
    expect(
      centeredPopupFeatures({ screenX: 0, screenY: 0, outerWidth: 300, outerHeight: 300 }),
    ).toBe("popup=yes,width=460,height=640,left=0,top=0");
  });

  it("maps buttons to Logto hints", () => {
    expect(hintsForEntry("github", "signIn")).toEqual({ directSignIn: "github" });
    expect(hintsForEntry("google", "signUp")).toEqual({ directSignIn: "google" });
    expect(hintsForEntry("email", "signIn")).toEqual({});
    expect(hintsForEntry("email", "signUp")).toEqual({ firstScreen: "register" });
  });

  it("only accepts known entries", () => {
    expect(parseEntry("github")).toBe("github");
    expect(parseEntry("email")).toBe("email");
    expect(parseEntry("facebook")).toBeNull();
    expect(parseEntry(null)).toBeNull();
  });

  it("sanitizes returnTo in the start and completion URLs", () => {
    expect(popupStartUrl("github", "signIn", "//evil.com")).toBe(
      "/auth/logto/start?entry=github&intent=signIn&returnTo=%2Fchat",
    );
    expect(popupCompleteUrl("http://localhost:3000", "/settings/account")).toBe(
      "http://localhost:3000/auth/logto/complete?returnTo=%2Fsettings%2Faccount",
    );
    expect(popupCompleteUrl("http://localhost:3000", "https://evil.com")).toBe(
      "http://localhost:3000/auth/logto/complete?returnTo=%2Fchat",
    );
  });

  it("parses channel messages defensively", () => {
    expect(parseAuthChannelMessage({ type: "signed-in", returnTo: "/chat" })).toEqual({
      type: "signed-in",
      returnTo: "/chat",
    });
    expect(parseAuthChannelMessage({ type: "signed-in", returnTo: "https://evil.com" })).toEqual({
      type: "signed-in",
      returnTo: "/chat",
    });
    expect(parseAuthChannelMessage({ type: "error", error: "access_denied" })).toEqual({
      type: "error",
      error: "access_denied",
    });
    expect(parseAuthChannelMessage({ type: "signed-in" })).toBeNull();
    expect(parseAuthChannelMessage("signed-in")).toBeNull();
    expect(parseAuthChannelMessage(null)).toBeNull();
  });

  it("prefers redirect on small or touch screens", () => {
    expect(prefersRedirect({ matchMedia: () => ({ matches: true }) as MediaQueryList })).toBe(true);
    expect(prefersRedirect({ matchMedia: () => ({ matches: false }) as MediaQueryList })).toBe(
      false,
    );
  });
});
