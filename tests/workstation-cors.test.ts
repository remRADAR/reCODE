import { describe, expect, it } from "vitest";
import { isSameOriginRequest } from "../server/_core/cors";

describe("same-origin CORS allowance", () => {
  it("allows an Origin whose host:port equals the request Host", () => {
    expect(isSameOriginRequest("http://127.0.0.1:3111", "127.0.0.1:3111")).toBe(true);
    expect(isSameOriginRequest("https://recode.example.com", "recode.example.com")).toBe(true);
  });

  it("rejects a different host or port", () => {
    expect(isSameOriginRequest("http://127.0.0.1:3111", "127.0.0.1:3000")).toBe(false);
    expect(isSameOriginRequest("https://evil.example.com", "recode.example.com")).toBe(false);
  });

  it("rejects malformed origins and missing Host", () => {
    expect(isSameOriginRequest("not-a-url", "recode.example.com")).toBe(false);
    expect(isSameOriginRequest("https://recode.example.com", undefined)).toBe(false);
  });
});
