import { describe, it, expect, beforeAll } from "vitest";
import {
  signObjectPath,
  verifySignedObjectPath,
  signObjectUrlsInHtml,
} from "../server/lib/signedObjects";

beforeAll(() => {
  process.env.SESSION_SECRET = "test-secret-for-signed-objects";
});

function parseSigned(url: string): { path: string; exp: string; sig: string } {
  const [path, qs] = url.split("?");
  const params = new URLSearchParams(qs);
  return { path, exp: params.get("exp")!, sig: params.get("sig")! };
}

describe("signObjectPath / verifySignedObjectPath", () => {
  it("round-trips a signed /objects/ path", () => {
    const signed = signObjectPath("/objects/uploads/abc-123")!;
    const { path, exp, sig } = parseSigned(signed);
    expect(path).toBe("/objects/uploads/abc-123");
    expect(verifySignedObjectPath(path, exp, sig)).toBe(true);
  });

  it("rejects a tampered signature", () => {
    const signed = signObjectPath("/objects/uploads/abc-123")!;
    const { path, exp, sig } = parseSigned(signed);
    const flipped = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
    expect(verifySignedObjectPath(path, exp, flipped)).toBe(false);
  });

  it("rejects a signature applied to a different object", () => {
    const signed = signObjectPath("/objects/uploads/abc-123")!;
    const { exp, sig } = parseSigned(signed);
    expect(verifySignedObjectPath("/objects/uploads/other", exp, sig)).toBe(false);
  });

  it("rejects an expired signature", () => {
    const signed = signObjectPath("/objects/uploads/abc-123", -10)!;
    const { path, exp, sig } = parseSigned(signed);
    expect(verifySignedObjectPath(path, exp, sig)).toBe(false);
  });

  it("rejects a forged exp with the old signature", () => {
    const signed = signObjectPath("/objects/uploads/abc-123", 60)!;
    const { path, sig } = parseSigned(signed);
    const farFuture = String(Math.floor(Date.now() / 1000) + 999999);
    expect(verifySignedObjectPath(path, farFuture, sig)).toBe(false);
  });

  it("rejects missing or malformed params", () => {
    expect(verifySignedObjectPath("/objects/uploads/x", undefined, undefined)).toBe(false);
    expect(verifySignedObjectPath("/objects/uploads/x", "notanumber", "zz")).toBe(false);
    expect(verifySignedObjectPath("/objects/uploads/x", "123", "short")).toBe(false);
  });

  it("normalizes historical double /objects/ prefixes the same as the serve route", () => {
    const signed = signObjectPath("/objects/uploads/abc-123")!;
    const { exp, sig } = parseSigned(signed);
    // The serve route sees "/objects/objects/uploads/abc-123" as the same key
    expect(verifySignedObjectPath("/objects/objects/uploads/abc-123", exp, sig)).toBe(true);
  });

  it("passes through non-object paths unchanged", () => {
    expect(signObjectPath("https://example.com/x.png")).toBe("https://example.com/x.png");
    expect(signObjectPath("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    expect(signObjectPath(null)).toBe(null);
    expect(signObjectPath(undefined)).toBe(null);
  });
});

describe("signObjectUrlsInHtml", () => {
  it("signs /objects/ img sources and leaves everything else alone", () => {
    const html = '<p>hi</p><img src="/objects/uploads/a1"><img src="https://cdn.example.com/b.png">';
    const out = signObjectUrlsInHtml(html);
    expect(out).toMatch(/src="\/objects\/uploads\/a1\?exp=\d+&sig=[0-9a-f]{64}"/);
    expect(out).toContain('src="https://cdn.example.com/b.png"');
  });

  it("handles empty/null content", () => {
    expect(signObjectUrlsInHtml("")).toBe("");
    expect(signObjectUrlsInHtml(null)).toBe("");
  });
});
