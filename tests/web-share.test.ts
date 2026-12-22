import { describe, expect, it } from "vitest";
import { expiryText, hintFor, stoppedText } from "../web/src/share";
import { readSession } from "../web/src/sync";
import { menuItems } from "../web/src/Menu";

describe("share card texts", () => {
  it("counts down in minutes, rounded up", () => {
    const t = 1_000_000;
    expect(expiryText(t + 60 * 60_000, t)).toBe("Expires in 60 min");
    expect(expiryText(t + 41 * 60_000 - 1, t)).toBe("Expires in 41 min");
    expect(expiryText(t + 30_000, t)).toBe("Expires in under 1 min");
    expect(expiryText(t - 1, t)).toBe("Expires now");
  });

  it("gives a hint per failure", () => {
    expect(hintFor({ state: "error", reason: "not-installed" }).text).toBe("Install Tailscale and log in.");
    expect(hintFor({ state: "error", reason: "not-logged-in" }).text).toBe("Run `tailscale up`.");
    const a = hintFor({ state: "error", reason: "not-allowed", link: "https://login.tailscale.com/f/funnel?node=n" });
    expect(a.title).toBe("Funnel is off for your tailnet");
    expect(a.link).toBe("https://login.tailscale.com/f/funnel?node=n");
    expect(hintFor({ state: "error", reason: "failed", message: "boom" }).text).toBe("boom");
  });

  it("explains why a link stopped, but not a stop by the user", () => {
    expect(stoppedText({ state: "off", stopped: "handover" })).toMatch(/moved/);
    expect(stoppedText({ state: "off", stopped: "timeout" })).toMatch(/ran out/);
    expect(stoppedText({ state: "off", stopped: "user" })).toBeUndefined();
    expect(stoppedText({ state: "off" })).toBeUndefined();
  });
});

describe("viewer session and menu", () => {
  it("view=1 marks the public viewer", () => {
    expect(readSession("?doc=a&token=t&view=1")).toEqual({ docId: "a", token: "t", view: true });
    expect(readSession("?doc=a&token=t")).toEqual({ docId: "a", token: "t" });
    expect(readSession("?doc=a")).toBeUndefined();
  });

  it("the menus offer Share (both) and Open on phone (desktop)", () => {
    const desktop = menuItems(false).map((i) => i.label);
    expect(desktop.slice(-2)).toEqual(["Open on phone", "Share public link"]);
    const phone = menuItems(true).map((i) => i.label);
    expect(phone[phone.length - 1]).toBe("Share public link");
    expect(phone).not.toContain("Open on phone");
  });
});
