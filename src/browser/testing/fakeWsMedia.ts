import type { WsMediaObjectControl } from "../../../worker/shared/contracts/wsMedia.ts";
import type { WsMediaAudio, WsMediaPorts } from "../wsMediaSession";
import { FakeMicrophone } from "./fakeBrowserMedia";

type Listener = (event: Event) => void;

/** The Run's media attachment in memory: what the page sent, and frames the object sends it. */
class FakeAttachment {
  binaryType: BinaryType = "blob";
  readyState = 0;
  readonly sent: (string | number)[] = [];
  closed: Readonly<{ code: number | undefined; reason: string | undefined }> | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  send(data: string | ArrayBuffer): void {
    this.sent.push(typeof data === "string" ? data : data.byteLength);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closed = { code, reason };
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  private emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", new Event("open"));
  }

  control(message: WsMediaObjectControl): void {
    this.emit("message", new MessageEvent("message", { data: JSON.stringify(message) }));
  }

  audio(seconds: number): void {
    const data = new ArrayBuffer(Math.round(seconds * 24_000) * 2);
    this.emit("message", new MessageEvent("message", { data }));
  }

  dropped(): void {
    this.readyState = 3;
    this.emit("close", new Event("close"));
  }
}

/** The page's audio in memory, on a clock the test moves: what plays, and when it stops. */
class FakeAudio {
  time = 0;
  inPage = true;
  closed = false;
  readonly played: { at: number; seconds: number; stopped: boolean }[] = [];
  frame: (pcm: ArrayBuffer) => void = () => undefined;

  readonly audio: WsMediaAudio = {
    now: () => this.time,
    play: (samples, at) => {
      const entry = { at, seconds: samples.length / 24_000, stopped: false };
      this.played.push(entry);

      return {
        seconds: entry.seconds,
        stop: () => {
          entry.stopped = true;
        },
      };
    },
    remove: () => {
      this.inPage = false;
    },
    close: () => {
      this.closed = true;
    },
  };
}

/**
 * The page's microphone, audio and WebSocket for one Run, in memory: the attachment opens once the
 * page opens it, unless the test holds it.
 */
export class FakeWsMedia {
  readonly microphone = new FakeMicrophone();
  readonly attachment = new FakeAttachment();
  readonly audio = new FakeAudio();
  readonly socketUrls: string[] = [];
  /** The subprotocols each socket the page opened offered. */
  readonly socketProtocols: (readonly string[])[] = [];
  microphoneRequests = 0;
  /** Whether the attachment opens on its own once the page opens it. */
  opensAttachment = true;

  readonly ports: WsMediaPorts = {
    getUserMedia: () => {
      this.microphoneRequests += 1;

      return Promise.resolve(this.microphone);
    },
    openAudio: (_stream, frame) => {
      this.audio.frame = frame;

      return Promise.resolve(this.audio.audio);
    },
    openSocket: (url, protocols) => {
      this.socketUrls.push(url);
      this.socketProtocols.push(protocols);

      if (this.opensAttachment) queueMicrotask(() => this.attachment.open());

      return this.attachment;
    },
  };
}
