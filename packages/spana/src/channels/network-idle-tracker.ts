/**
 * failFastWhenIdle's "is the network quiet?" for hosts that see requests from outside the page
 * (the Playwright engine). Direct CDP keeps the same rules inside `CdpDomChannel`.
 *
 * Busy: a request in flight (documents excluded: their load is waited for through readyState),
 * an open EventSource / WebSocket (a dev server's reload channel excepted), or any request end
 * or stream message in the last `quietMs`. With `idleStreams: "quiet-after-message"` a stream
 * that delivered a message no longer counts as in flight.
 */
export class NetworkIdleTracker {
  private inflight = new Set<unknown>();
  private streams = new Map<unknown, boolean>();
  private lastActivityAt = 0;

  start(key: unknown, type: string, url: string): void {
    const t = type.toLowerCase();
    if (t === "document") return;
    const stream = t === "eventsource" || t === "websocket";
    if (stream && isDevServerReloadChannel(url)) return;
    this.inflight.add(key);
    if (stream) this.streams.set(key, false);
    this.lastActivityAt = Date.now();
  }

  end(key: unknown): void {
    this.inflight.delete(key);
    this.streams.delete(key);
    this.lastActivityAt = Date.now();
  }

  message(key: unknown): void {
    if (this.streams.has(key)) this.streams.set(key, true);
    this.lastActivityAt = Date.now();
  }

  /** How long to wait before the network can count as quiet; 0 = quiet now. */
  busyForMs(quietMs: number, idleStreams?: "busy" | "quiet-after-message"): number {
    for (const key of this.inflight) {
      if (idleStreams === "quiet-after-message" && this.streams.get(key) === true) continue;
      return 50;
    }
    return Math.max(0, this.lastActivityAt + quietMs - Date.now());
  }
}

/**
 * A dev server's hot-reload socket/stream (Vite, webpack, Next.js, esbuild, livereload) stays open
 * for the whole session and pushes nothing the test waits for; it must not keep a page "busy".
 */
export function isDevServerReloadChannel(url: unknown): boolean {
  return (
    typeof url === "string" &&
    /hmr|__vite|webpack|livereload|\/esbuild(\?|$)|_next\/|sockjs-node/i.test(url)
  );
}
