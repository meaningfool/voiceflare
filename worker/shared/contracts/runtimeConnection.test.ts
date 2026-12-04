import { describe, expect, it } from "vitest";
import {
  decodeRuntimeConnectionExchange,
  decodeRuntimeConnectionResult,
} from "./runtimeConnection.ts";

describe("opaque Runtime connection wire", () => {
  it("carries optional/non-SDP contents while validating the owned envelope", () => {
    expect(decodeRuntimeConnectionExchange({ exchangeId: "first" })).toEqual({
      exchangeId: "first",
    });
    expect(
      decodeRuntimeConnectionResult({
        runId: "run",
        exchangeId: "next",
        acceptance: "accepted",
        reply: ["ready", 7],
      }),
    ).toEqual({ runId: "run", exchangeId: "next", acceptance: "accepted", reply: ["ready", 7] });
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
  it.each([
    { runId: "run", exchangeId: "first" },
    { runId: 42, exchangeId: "first", acceptance: "accepted" },
    { runId: "run", exchangeId: "first", acceptance: "live" },
    { runId: "run", exchangeId: "first", acceptance: "accepted", error: 42 },
    { runId: "run", exchangeId: "first", acceptance: "accepted", extra: true },
    Object.create({ runId: "run", exchangeId: "first", acceptance: "accepted" }),
  ])("rejects invalid semantic results: %j", (value) =>
    expect(() => decodeRuntimeConnectionResult(value)).toThrow(),
  );
});
