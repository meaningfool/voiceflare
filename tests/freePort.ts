// A free loopback port, for the Lab of a check's own stage: the Lab smoke test's and the voice
// suite's runners give it to their stack (scripts/dev/lab.ts), as `pnpm dev --port` does.
import { createServer } from "node:net";

/** A free loopback port, for a check's own Lab. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));

  if (address === null || typeof address === "string") throw new Error("No free port");

  return address.port;
}
