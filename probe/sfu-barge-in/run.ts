/**
 * Throwaway probe for #136: drives the whole rig on a GitHub-hosted runner.
 *
 * 1. Starts the probe Worker and its Durable Object with `wrangler dev` (local, nothing deployed),
 *    and a cloudflared quick tunnel in front of it: the public `wss://` endpoint.
 * 2. Opens the probe page in Chromium and measures the `ws-media-v1` baseline through the tunnel.
 * 3. Creates a Realtime SFU WebSocket ingest adapter that dials the object through the tunnel,
 *    subscribes the page to its track over WebRTC, and measures Strategy A (stop sending, and
 *    silence frames), Strategy C (mute on out-of-band `output.cancelled`) and the Stop check.
 * 4. Writes `probe-results/results.json`: numbers only.
 *
 * Only this process sees the SFU App ID and App Token, from `REALTIME_SFU_APP_ID` and
 * `REALTIME_SFU_APP_TOKEN`. Nothing it prints or writes holds them, the tunnel's address, the
 * object's token, SFU session or adapter IDs, SDP or any IP address: every line goes through
 * `sanitize`, and GitHub masks the values it was told of.
 *
 * `PROBE_LOCAL_ONLY=1` rehearses the baseline over loopback, with no tunnel and no SFU.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { Option, Schema } from "effect";
import { build } from "esbuild";
import {
  analyseSeries,
  jitterBuffer,
  summary,
  tail,
  type SeriesResult,
  type SeriesShape,
} from "./analysis.ts";
import type { Command, SeriesConfig, SessionDescription } from "./probeApi.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const outDir = join(root, "probe-results");
const port = 8787;
const trialsPerSeries = Number(process.env.PROBE_TRIALS ?? "25");
const localOnly = process.env.PROBE_LOCAL_ONLY === "1";

const secrets: string[] = [];

function secret(value: string): string {
  if (value.length > 0 && !secrets.includes(value)) {
    secrets.push(value);

    if (process.env.GITHUB_ACTIONS === "true") process.stdout.write(`::add-mask::${value}\n`);
  }

  return value;
}

function sanitize(text: string): string {
  let out = text;

  for (const value of secrets) out = out.split(value).join("<redacted>");

  return out
    .replace(/[a-z0-9-]+\.trycloudflare\.com/gi, "<tunnel>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "<ip>");
}

function log(message: string): void {
  process.stdout.write(`${sanitize(message)}\n`);
}

/** A prerequisite failed: the probe stops early and reports it. */
class Blocked extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | null>) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const value = await probe().catch(() => null);

    if (value !== null) return value;
    await sleep(500);
  }

  throw new Blocked(what);
}

function startProcess(command: string, args: readonly string[], lines: string[]): ChildProcess {
  const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const keep = (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) if (line.trim() !== "") lines.push(line);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);

  return child;
}

async function bundle(entry: string, workletSource: string | null): Promise<string> {
  const result = await build({
    entryPoints: [join(here, entry)],
    bundle: true,
    format: "esm",
    target: "chrome130",
    write: false,
    define: workletSource === null ? {} : { WORKLET_SOURCE: JSON.stringify(workletSource) },
  });

  return result.outputFiles[0]?.text ?? "";
}

// --- The SFU's Connection API -------------------------------------------------------------------

const SfuItem = Schema.Struct({
  adapterId: Schema.optionalKey(Schema.String),
  sessionId: Schema.optionalKey(Schema.String),
  errorCode: Schema.optionalKey(Schema.String),
  errorDescription: Schema.optionalKey(Schema.String),
});
const SfuReply = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  tracks: Schema.optionalKey(Schema.Array(SfuItem)),
  sessionDescription: Schema.optionalKey(
    Schema.Struct({ type: Schema.Literals(["offer", "answer"]), sdp: Schema.String }),
  ),
  errorCode: Schema.optionalKey(Schema.String),
  errorDescription: Schema.optionalKey(Schema.String),
});
const decodeSfuReply = Schema.decodeUnknownOption(Schema.fromJsonString(SfuReply));
type SfuReply = typeof SfuReply.Type;

type SfuRequest =
  | Readonly<{
      path: "/adapters/websocket/new";
      body: {
        tracks: { location: "local"; trackName: string; endpoint: string; inputCodec: "pcm" }[];
      };
    }>
  | Readonly<{ path: "/adapters/websocket/close"; body: { tracks: { adapterId: string }[] } }>
  | Readonly<{ path: "/sessions/new"; body: null }>
  | Readonly<{
      path: `/sessions/${string}/tracks/new`;
      body: { tracks: { location: "remote"; sessionId: string; trackName: string }[] };
    }>
  | Readonly<{
      path: `/sessions/${string}/renegotiate`;
      body: { sessionDescription: SessionDescription };
    }>;

type Credentials = Readonly<{ appId: string; appToken: string }>;

async function sfu(credentials: Credentials, request: SfuRequest): Promise<SfuReply> {
  const method = request.path.endsWith("/renegotiate") ? "PUT" : "POST";
  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/apps/${credentials.appId}${request.path}`,
    {
      method,
      headers: {
        authorization: `Bearer ${credentials.appToken}`,
        "content-type": "application/json",
      },
      body: request.body === null ? null : JSON.stringify(request.body),
    },
  );
  const reply = Option.getOrNull(decodeSfuReply(await response.text()));
  const where = request.path.replace(/\/sessions\/[^/]+/, "/sessions/<id>");

  if (reply === null) throw new Blocked(`sfu ${where}: HTTP ${response.status}, unreadable reply`);

  if (!response.ok) {
    const codes = (reply.tracks ?? []).map((item) => item.errorCode ?? "").join(",");
    throw new Blocked(
      `sfu ${where}: HTTP ${response.status} ${codes} ${reply.errorCode ?? ""} ${reply.errorDescription ?? ""}`,
    );
  }

  return reply;
}

// --- Local processes -----------------------------------------------------------------------------

const DohAnswer = Schema.Struct({
  Status: Schema.Finite,
  Answer: Schema.optionalKey(
    Schema.Array(Schema.Struct({ type: Schema.Finite, data: Schema.String })),
  ),
});
const decodeDoh = Schema.decodeUnknownOption(Schema.fromJsonString(DohAnswer));

/**
 * The tunnel's IPv4 address, from Cloudflare's resolver over HTTPS and from public resolvers over
 * UDP, whichever answers first. Logs how each failed (status codes only) while it waits.
 */
async function resolveTunnel(host: string): Promise<string> {
  const resolver = new Resolver({ timeout: 3_000, tries: 1 });
  resolver.setServers(["1.1.1.1", "8.8.8.8"]);
  const seen = new Set<string>();
  const note = (what: string) => {
    if (!seen.has(what)) log(`tunnel name: ${what}`);
    seen.add(what);
  };
  // The name exists a few seconds after the tunnel registers; asking earlier only caches a miss.
  await sleep(5_000);

  return await waitFor("the quick tunnel's name never resolved", 180_000, async () => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${host}&type=A`, {
      headers: { accept: "application/dns-json" },
    }).catch(() => null);
    const doh = response === null ? null : Option.getOrNull(decodeDoh(await response.text()));
    note(`DoH status ${doh === null ? "unreadable" : String(doh.Status)}`);
    const viaDoh = doh?.Answer?.find((answer) => answer.type === 1)?.data;

    if (viaDoh !== undefined) return viaDoh;
    const viaUdp = await resolver.resolve4(host).catch((error: NodeJS.ErrnoException) => {
      note(`UDP DNS ${error.code ?? "error"}`);

      return [];
    });

    return viaUdp[0] ?? null;
  });
}

/** A GET over HTTPS to `host` at `address`, past the runner's own resolver. */
function healthAt(host: string, address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpsRequest(
      {
        host,
        path: "/health",
        timeout: 5_000,
        lookup: (_hostname, _options, callback) => callback(null, [{ address, family: 4 }]),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    request.on("error", () => resolve(false));
    request.on("timeout", () => request.destroy());
    request.end();
  });
}

/**
 * The quick tunnel's hostname and the address it resolves to. The runner's resolver caches a
 * negative answer for a name looked up before it exists, so the probe asks public resolvers
 * directly, and Chromium is pinned to the address they give.
 */
async function openTunnel(
  children: ChildProcess[],
  tunnelLog: string[],
): Promise<Readonly<{ host: string; address: string }>> {
  children.push(
    startProcess(
      process.env.CLOUDFLARED ?? "cloudflared",
      ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${port}`],
      tunnelLog,
    ),
  );
  const host = secret(
    await waitFor("cloudflared printed no quick tunnel address", 60_000, () => {
      const found = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i.exec(tunnelLog.join("\n"));

      return Promise.resolve(found?.[1] ?? null);
    }),
  );
  await waitFor("the quick tunnel registered no connection", 60_000, () =>
    Promise.resolve(
      tunnelLog.some((line) => line.includes("Registered tunnel connection")) || null,
    ),
  );
  const address = secret(await resolveTunnel(host));
  await waitFor("the quick tunnel never answered", 120_000, async () =>
    (await healthAt(host, address)) ? true : null,
  );
  log("quick tunnel: reachable");

  return { host, address };
}

async function openPage(browser: Browser): Promise<Page> {
  // Worklet modules bypass Playwright's routing: the page loads it from a Blob of this source.
  const workletJs = await bundle("tapWorklet.ts", null);
  const pageJs = await bundle("page.ts", workletJs);
  const page = await browser.newPage();
  await page.route(`http://localhost:${port}/probe/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/probe/page.js")
      return await route.fulfill({ contentType: "text/javascript", body: pageJs });

    return await route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><meta charset="utf-8"><title>probe</title><script type="module" src="/probe/page.js"></script>',
    });
  });
  page.on("pageerror", (error) => log(`page error: ${error.message}`));
  await page.goto(`http://localhost:${port}/probe/`);
  await page.waitForFunction(() => window.probe !== undefined);

  return page;
}

function found<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("the probe page lost its probe");

  return value;
}

/** The page's probe, called from here: each call runs in the page. */
function pageProbe(page: Page) {
  return {
    init: async (controlUrl: string) => {
      await page.evaluate((value) => window.probe?.init(value), controlUrl);
    },
    clockSync: async (clockUrl: string) =>
      found(await page.evaluate((value) => window.probe?.clockSync(value), clockUrl)),
    startWsMedia: async (mediaUrl: string) => {
      await page.evaluate((value) => window.probe?.startWsMedia(value), mediaUrl);
    },
    stopWsMedia: async () => {
      await page.evaluate(() => window.probe?.stopWsMedia());
    },
    prepareSfu: async () => {
      await page.evaluate(() => window.probe?.prepareSfu());
    },
    acceptOffer: async (offer: SessionDescription) =>
      found(await page.evaluate((value) => window.probe?.acceptOffer(value), offer)),
    waitConnected: async (timeoutMs: number) =>
      found(await page.evaluate((value) => window.probe?.waitConnected(value), timeoutMs)),
    inboundStats: async () => (await page.evaluate(() => window.probe?.inboundStats())) ?? null,
    iceSummary: async () => (await page.evaluate(() => window.probe?.iceSummary())) ?? null,
    runSeries: async (config: SeriesConfig) =>
      found(await page.evaluate((value) => window.probe?.runSeries(value), config)),
    stopCheck: async (trials: number) =>
      found(await page.evaluate((value) => window.probe?.stopCheck(value), trials)),
    send: async (command: Command) => {
      await page.evaluate((value) => window.probe?.send(value), command);
    },
    closeAll: async () => {
      await page.evaluate(() => window.probe?.closeAll());
    },
    dump: async () => found(await page.evaluate(() => window.probe?.dump())),
  };
}

// --- The run -------------------------------------------------------------------------------------

type Results = {
  date: string;
  status?: string;
  reason?: string | null;
  chromium?: string;
  clock?: unknown;
  ice?: unknown;
  series?: unknown[];
  stop?: unknown;
};

async function main(): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const credentials: Credentials = {
    appId: secret(process.env.REALTIME_SFU_APP_ID ?? ""),
    appToken: secret(process.env.REALTIME_SFU_APP_TOKEN ?? ""),
  };
  const results: Results = { date: new Date().toISOString().slice(0, 10) };
  const children: ChildProcess[] = [];
  const wranglerLog: string[] = [];
  const tunnelLog: string[] = [];
  const adapters: string[] = [];
  let browser: Browser | null = null;

  const finish = async (status: string, reason: string | null) => {
    results.status = status;
    results.reason = reason === null ? null : sanitize(reason);
    const json = sanitize(JSON.stringify(results, null, 2));
    await writeFile(join(outDir, "results.json"), `${json}\n`);
    log(json);
  };

  try {
    if (!localOnly && (credentials.appId === "" || credentials.appToken === ""))
      throw new Blocked("missing REALTIME_SFU_APP_ID or REALTIME_SFU_APP_TOKEN");
    const probeToken = secret(randomUUID().replaceAll("-", ""));
    const runId = `run-${randomUUID().slice(0, 8)}`;

    children.push(
      startProcess(
        join(root, "node_modules", ".bin", "wrangler"),
        [
          "dev",
          "--config",
          join(here, "wrangler.jsonc"),
          "--ip",
          "127.0.0.1",
          "--port",
          String(port),
          "--var",
          `PROBE_TOKEN:${probeToken}`,
          "--show-interactive-dev-session=false",
        ],
        wranglerLog,
      ),
    );
    await waitFor("wrangler dev did not start", 120_000, async () => {
      const response = await fetch(`http://127.0.0.1:${port}/health`);

      return response.ok ? true : null;
    });
    log("probe Worker: up on loopback");
    const tunnel = localOnly ? null : await openTunnel(children, tunnelLog);
    const host = tunnel?.host ?? `127.0.0.1:${port}`;
    const base = `${localOnly ? "ws" : "wss"}://${host}/run/${runId}`;
    const url = (route: string) => `${base}/${route}?k=${probeToken}`;

    browser = await chromium.launch({
      args: [
        "--autoplay-policy=no-user-gesture-required",
        "--use-fake-ui-for-media-stream",
        // The clock sync reaches the object over loopback from the page.
        "--disable-features=LocalNetworkAccessChecks",
        // The rehearsal's container proxies HTTPS; loopback must stay direct.
        ...(localOnly ? ["--no-proxy-server"] : []),
        ...(tunnel === null ? [] : [`--host-resolver-rules=MAP ${tunnel.host} ${tunnel.address}`]),
      ],
    });
    results.chromium = browser.version();
    const page = await openPage(browser);
    const api = pageProbe(page);

    await api.init(url("control"));
    const clock = await api.clockSync(`ws://127.0.0.1:${port}/run/${runId}/clock?k=${probeToken}`);
    const best = [...clock].sort((a, b) => a.rttMs - b.rttMs)[0];
    results.clock = {
      note: "object Date.now() minus page wall clock over loopback, lowest-RTT of 20 pings",
      offsetMs: best === undefined ? null : Math.round(best.offsetMs * 10) / 10,
      rttMs: best === undefined ? null : Math.round(best.rttMs * 10) / 10,
      offsets: summary(clock.map((sample) => sample.offsetMs)),
    };
    const series: unknown[] = [];
    results.series = series;

    // The baseline: ws-media-v1 through the same tunnel.
    await api.startWsMedia(url("media"));
    await sleep(500);
    const run = async (shape: SeriesShape, trials: number, gapMs: number) => {
      const before = await api.inboundStats();
      const done = await api.runSeries({
        name: shape.name,
        transport: shape.transport,
        trials,
        mode: shape.mode,
        gapMs,
        mute: shape.mute,
      });
      const after = await api.inboundStats();
      const result: SeriesResult = analyseSeries(shape, done, await api.dump());

      return { ...result, gapMs, jitterBuffer: jitterBuffer(before, after) };
    };
    const baseline = { transport: "ws", mode: "pause", mute: false } as const;
    await run({ ...baseline, name: "warm-ws" }, 2, 0);
    series.push(await run({ ...baseline, name: "ws-media-v1" }, trialsPerSeries, 0));
    await api.stopWsMedia();
    log("baseline: done");

    if (localOnly) {
      await api.closeAll();
      await finish("local-only", null);
      return;
    }

    // The SFU: an ingest adapter that dials the object through the tunnel.
    const created = await sfu(credentials, {
      path: "/adapters/websocket/new",
      body: {
        tracks: [
          { location: "local", trackName: "agent", endpoint: url("ingest"), inputCodec: "pcm" },
        ],
      },
    });
    const adapter = created.tracks?.[0];

    if (adapter?.adapterId === undefined || adapter.sessionId === undefined)
      throw new Blocked(
        `ingest adapter not created: ${adapter?.errorCode ?? "no item"} ${adapter?.errorDescription ?? ""}`,
      );
    adapters.push(secret(adapter.adapterId));
    const publisherSession = secret(adapter.sessionId);
    await waitFor("the SFU's adapter never reached the object", 20_000, async () => {
      const dump = await api.dump();

      return dump.marks.some((m) => m.type === "probe.ingest" && m.state === "open") ? true : null;
    });
    log("ingest adapter: connected to the object through the tunnel");
    await api.send({ cmd: "configure", transport: "sfu", silenceFill: false });
    await api.prepareSfu();
    const subscriber = await sfu(credentials, { path: "/sessions/new", body: null });

    if (subscriber.sessionId === undefined) throw new Blocked("no subscriber session");
    const subscriberSession = secret(subscriber.sessionId);
    const pulled = await sfu(credentials, {
      path: `/sessions/${subscriberSession}/tracks/new`,
      body: { tracks: [{ location: "remote", sessionId: publisherSession, trackName: "agent" }] },
    });
    const offer = pulled.sessionDescription;

    if (offer === undefined || pulled.tracks?.[0]?.errorCode !== undefined)
      throw new Blocked(
        `subscribe failed: ${pulled.tracks?.[0]?.errorCode ?? "no offer"} ${pulled.tracks?.[0]?.errorDescription ?? ""}`,
      );
    const answer = await api.acceptOffer(offer);
    await sfu(credentials, {
      path: `/sessions/${subscriberSession}/renegotiate`,
      body: { sessionDescription: answer },
    });
    const connected = await api.waitConnected(30_000);

    if (connected !== "connected")
      throw new Blocked(`WebRTC to the SFU did not connect (${connected}): no outbound UDP?`);
    results.ice = await api.iceSummary();
    log("WebRTC: connected");

    const runSfu = async (
      shape: Omit<SeriesShape, "transport">,
      silenceFill: boolean,
      trials: number,
      gapMs: number,
    ) => {
      await api.send({ cmd: "configure", transport: "sfu", silenceFill });
      await sleep(1_000);
      const result = await run({ ...shape, transport: "sfu" }, trials, gapMs);
      log(`${shape.name}: done`);

      return { ...result, silenceFill };
    };
    const pause = { mode: "pause", mute: false } as const;
    const chain = { mode: "chain", mute: true } as const;
    await runSfu({ ...pause, name: "warm-sfu" }, false, 3, 0);
    series.push(await runSfu({ ...pause, name: "sfu-a-stop" }, false, trialsPerSeries, 0));
    series.push(await runSfu({ ...pause, name: "sfu-a-silence" }, true, trialsPerSeries, 0));
    series.push(await runSfu({ ...chain, name: "sfu-c-gap0" }, false, trialsPerSeries, 0));
    series.push(await runSfu({ ...chain, name: "sfu-c-gap250" }, false, trialsPerSeries, 250));

    // Stop: the page mutes the remote track mid-output.
    await api.send({ cmd: "configure", transport: "sfu", silenceFill: false });
    await sleep(1_000);
    const stops = await api.stopCheck(5);
    const stopEvents = (await api.dump()).toneEvents;
    const stopTails = stops.map((stop) =>
      tail(stopEvents, "player", stop.freq, 0, stop.mutedAt, stop.mutedAt + 600),
    );
    results.stop = {
      note: "player tap: from the page muting the remote track to silence (-20 dB)",
      silenceAfterMuteMs: summary(stopTails.filter((value) => value !== null)),
      unfinished: stopTails.filter((value) => value === null).length,
    };
    await api.closeAll();
    await finish("measured", null);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    log("--- wrangler (last lines) ---");

    for (const line of wranglerLog.slice(-15)) log(line);
    log("--- cloudflared (last lines) ---");

    for (const line of tunnelLog.slice(-30)) log(line);
    await finish(error instanceof Blocked ? "blocked" : "failed", reason);
    process.exitCode = error instanceof Blocked ? 3 : 1;
  } finally {
    if (adapters.length > 0)
      await sfu(credentials, {
        path: "/adapters/websocket/close",
        body: { tracks: adapters.map((adapterId) => ({ adapterId })) },
      }).catch(() => log("adapter close failed"));
    await browser?.close().catch(() => undefined);

    for (const child of children) child.kill("SIGTERM");
  }
}

await main();
process.exit();
