import { describe, expect, it } from "vitest";
import { decodeStackUrls } from "./stackUrls.ts";

describe("the stack's URLs, as pnpm dev and the Lab smoke test read Alchemy's outputs file", () => {
  it("are Runtime's and Lab's, without any other output", () => {
    expect(
      decodeStackUrls(
        '{"runtime":"http://localhost:1337","lab":"http://localhost:8795","other":"x"}',
      ),
    ).toEqual({ runtime: "http://localhost:1337", lab: "http://localhost:8795" });
  });

  it.each([
    ["a missing URL", '{"runtime":"http://localhost:1337"}'],
    ["a URL that is no string", '{"runtime":"http://localhost:1337","lab":8795}'],
    ["outputs that are no object", '["http://localhost:1337","http://localhost:8795"]'],
    ["a file that is no JSON", "runtime=http://localhost:1337"],
  ])("refuse %s", (_case, text) => {
    expect(() => decodeStackUrls(text)).toThrow();
  });
});
