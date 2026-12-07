import { describe, expect, it } from "vitest";
import { decodeRuntimeConnectionExchange } from "./runtimeConnection.ts";

describe("opaque Runtime connection wire", () => {
  it("carries optional/non-SDP contents while validating the owned envelope", () => {
    expect(decodeRuntimeConnectionExchange({ exchangeId: "first" })).toEqual({
      exchangeId: "first",
    });
    expect(decodeRuntimeConnectionExchange({ exchangeId: "next", input: ["ready", 7] })).toEqual({
      exchangeId: "next",
      input: ["ready", 7],
    });
  });
  it.each([
    {},
    { exchangeId: 42 },
    { exchangeId: "" },
    { exchangeId: "valid", extra: true },
    Object.create({ exchangeId: "inherited" }),
  ])("rejects missing, malformed, unknown and inherited exchange fields: %j", (value) => {
    expect(() => decodeRuntimeConnectionExchange(value)).toThrow();
  });
});
