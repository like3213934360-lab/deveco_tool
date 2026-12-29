import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { WebSocket, WebSocketServer } from "ws";
import { assetRoot } from "../core/config.js";
import { invariant, ToolError } from "../core/errors.js";
import { chromePath } from "./mirror-device.js";
import { clearDecoder } from "./ui-control.js";
import type { VideoPacket } from "./mirror-stream.js";

type Kind = "decoder" | "viewer" | "interactive";
interface Peer {
  kind: Kind;
  sync: boolean;
  seq: number;
  request?: number;
  pending?: boolean;
  decoding: number[];
  queue: Buffer[];
  bytes: number;
}
export interface Capture { seq: number; width: number; height: number; image: string }
export interface ViewControl {
  readonly viewerFence?: number;
  state(): { epoch: number; owner: string; busy: boolean };
  handle(event: string, seq: number, step: unknown, active: () => boolean): Promise<void>;
  lost(): void;
}
const address = "127.0.0.1";
const maxQueue = 2 * 1024 * 1024;
const assets = path.join(assetRoot, "resources/mirror");

/** One isolated decoder and optional loopback views. No personal browser data or external navigation. */
export class MirrorView {
  private readonly server = createServer();
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  private readonly peers = new Map<WebSocket, Peer>();
  private readonly tickets = new Map<string, { kind: Kind; expires: number; epoch: number }>();
  private host = "";
  private browser?: Browser;
  private directory?: string;
  private page?: Page;
  private stopped = false;
  private config?: Buffer;
  private backlog: Buffer[] = [];
  private buffered = 0;
  private lastRequest = -Infinity;
  private seq = 0;
  private rendered = 0;
  private size?: { width: number; height: number };
  private lastPts = 0;
  private readonly frames = new Map<number, { pts: number; at: number }>();
  private readonly started = performance.now();
  readonly stats = { video_bytes: 0, frames: 0, drawn: 0, dropped: 0, max_queue_bytes: 0,
    key_requests: 0, key_replies: 0, last_key_reply: 0, first_packet_ms: 0, first_key_ms: 0, first_draw_ms: 0,
    visible_draws: 0, stale_packets: 0, exports: 0, export_bytes: 0 };

  constructor(private readonly control: ViewControl, private readonly key: () => Promise<number>,
    private readonly fail: (error: unknown) => void) {}

  get latest() { return this.seq; }
  get drawn() { return this.rendered; }
  get dimensions() { return this.size; }
  get queueBytes() { return this.buffered; }
  get viewers() { return [...this.peers.values()].filter(p => p.kind !== "decoder").length; }
  get interactive() { return [...this.peers.values()].some(p => p.kind === "interactive"); }
  metadata(seq: number) { return this.frames.get(seq); }

  async listen() {
    const files = new Map([["/", ["text/html", "index.html"]], ["/player.js", ["text/javascript", "player.js"]]]);
    this.server.on("request", (req, res) => {
      const item = files.get(req.url ?? "");
      if (!item || req.headers.host !== this.host || req.socket.remoteAddress !== address || req.method !== "GET") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": item[0] + "; charset=utf-8", "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": `default-src 'none'; script-src 'self'; connect-src ws://${this.host}; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` });
      res.end(fs.readFileSync(path.join(assets, item[1]!)));
    });
    this.server.on("upgrade", (req, socket, head) => {
      if (this.stopped || req.url !== "/video" || req.headers.host !== this.host || req.socket.remoteAddress !== address ||
          req.headers.origin !== "http://" + this.host || this.sockets.clients.size >= 6) return socket.destroy();
      this.sockets.handleUpgrade(req, socket, head, client => this.connect(client));
    });
    this.server.listen(0, address);
    await once(this.server, "listening");
    this.host = address + ":" + (this.server.address() as AddressInfo).port;
  }

  async open(signal: AbortSignal, directory: string) {
    await this.listen();
    signal.throwIfAborted();
    const executablePath = chromePath();
    // Claim both paths before launch so a different MCP can clean this
    // exact profile even after SIGKILL. The decoder page itself is incognito.
    await fs.promises.mkdir(directory, { mode: 0o700 });
    this.directory = directory;
    try {
      const context = await chromium.launchPersistentContext(path.join(directory, "profile"), {
        executablePath, artifactsDir: directory, chromiumSandbox: true, timeout: 12000,
      });
      const browser = context.browser();
      if (!browser) { await context.close(); throw new Error("Missing Chromium process"); }
      this.browser = browser;
    } catch { throw new ToolError("TOOLCHAIN_MISSING", "Cannot start Chrome for H.264 decoding. Check Chrome or DEVECO_CHROME."); }
    this.browser.on("disconnected", () => { if (!this.stopped) this.fail(new ToolError("UI_VIDEO_LOST", "Decoder exited")); });
    signal.throwIfAborted();
    const page = this.page = await this.browser.newPage({ serviceWorkers: "block" });
    page.on("crash", () => this.fail(new ToolError("UI_VIDEO_LOST", "Decoder crashed")));
    // Never propagate navigation errors containing this private credential.
    try { await page.goto(this.ticket("decoder"), { timeout: 6000 }); }
    catch { throw new ToolError("UI_VIDEO_START", "Cannot start the private video page"); }
    invariant(await page.evaluate(() => typeof VideoDecoder === "function"), "CAPABILITY_UNAVAILABLE", "WebCodecs unavailable");
  }

  ticket(kind: Kind) {
    invariant(!this.stopped && this.host, "UI_VIDEO_LOST", "Video has ended");
    for (const [k, v] of this.tickets) if (v.expires <= Date.now() || kind === v.kind) this.tickets.delete(k);
    const token = randomBytes(32).toString("hex");
    this.tickets.set(token, { kind, expires: Date.now() + 60_000, epoch: this.control.state().epoch });
    return "http://" + this.host + "/#" + token;
  }

  private connect(ws: WebSocket) {
    const timer = setTimeout(() => ws.terminate(), 4000);
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      clearTimeout(timer);
      const old = this.peers.get(ws);
      this.peers.delete(ws);
      if (this.stopped) return;
      if (old?.kind === "interactive") this.control.lost();
      if (old?.kind === "decoder") this.fail(new ToolError("UI_VIDEO_LOST", "Private decoder disconnected"));
    });
    ws.on("message", (raw, binary) => {
      if (this.stopped || binary) return ws.terminate();
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return ws.terminate(); }
      if (!m || typeof m !== "object") return ws.terminate();
      const peer = this.peers.get(ws);
      if (!peer) {
        const ticket = this.tickets.get(m.token);
        if (!ticket || ticket.expires <= Date.now() || ticket.epoch !== this.control.state().epoch ||
            ticket.kind === "interactive" && this.interactive) return ws.terminate();
        this.tickets.delete(m.token);
        clearTimeout(timer);
        const connected: Peer = { kind: ticket.kind, seq: 0, sync: this.backlog.length > 0, decoding: [], queue: [], bytes: 0 };
        this.peers.set(ws, connected);
        this.update();
        for (const b of this.backlog) this.enqueue(ws, connected, b);
        if (!this.backlog.length && this.seq) this.requestKey();
        return;
      }
      if (m.event === "draw") {
        const completed = peer.decoding.indexOf(m.seq);
        if (completed < 0) return ws.terminate();
        peer.decoding.splice(0, completed + 1);
        peer.seq = m.seq;
        this.drain(ws, peer);
        if (peer.kind === "decoder") {
          if (![m.width, m.height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384)) return ws.terminate();
          this.size = { width: m.width, height: m.height };
          this.rendered = m.seq;
          this.stats.drawn++;
          this.stats.first_draw_ms ||= Math.round(performance.now() - this.started);
        } else this.stats.visible_draws++;
        return;
      }
      if (m.event === "decode_error") {
        if (peer.kind === "decoder") this.fail(new ToolError("UI_VIDEO_INVALID", "WebCodecs rejected H.264"));
        return ws.terminate();
      }
      if (m.event === "resync") {
        peer.decoding.length = 0;
        this.desync(peer);
        this.requestKey();
        return;
      }
      const epoch = this.control.state().epoch;
      if (peer.kind !== "interactive" || m.epoch !== epoch ||
          !["pause", "takeover", "release", "stop", "act"].includes(m.event)) return ws.terminate();
      const active = () => ws.readyState === WebSocket.OPEN && this.peers.get(ws) === peer && this.control.state().epoch === epoch;
      const action = m.event === "act";
      const reply = (action_sent: boolean | null, message?: string) =>
        this.update(message, action && active() ? { ws, request: m.request, action_sent } : undefined);
      if (action) {
        if (!Number.isSafeInteger(m.request) || m.request <= (peer.request ?? 0)) return ws.terminate();
        peer.request = m.request;
        if (!peer.seq || m.seq !== peer.seq || !peer.sync || m.seq !== this.latest)
          return reply(false, "画面已过期，未发送操作。请核对新画面");
        if (peer.pending || this.control.state().busy) return reply(false, "设备忙，未发送操作。请先核对当前操作");
        peer.pending = true;
      }
      void this.control.handle(m.event, m.seq, m.step, active).then(() => reply(true), e => {
        const code = e instanceof ToolError ? e.code : "UI_ACTION_FAILED";
        const sent = e instanceof ToolError ? e.details?.action_sent : undefined;
        if (sent === false) reply(false, "未发送操作，请核对当前画面 · " + code);
        else reply(sent === true ? true : null, "操作未确认，请先检查手机，避免重复发送 · " + code);
      }).finally(() => { if (action) peer.pending = false; });
    });
  }

  // Replay a bounded group of pictures at the actual decoder's pace. Dumping
  // it into a newly opened tab in one burst can exhaust WebCodecs before the
  // first draw. A stationary phone may not send another frame for a minute.
  private drain(ws: WebSocket, peer: Peer) {
    while (peer.queue.length && peer.decoding.length < 4 && ws.readyState === WebSocket.OPEN) {
      const packet = peer.queue.shift()!;
      peer.bytes -= packet.length;
      peer.decoding.push(packet.readUInt32BE(0));
      ws.send(packet);
    }
  }

  private enqueue(ws: WebSocket, peer: Peer, packet: Buffer) {
    peer.queue.push(packet);
    peer.bytes += packet.length;
    this.stats.max_queue_bytes = Math.max(peer.bytes + ws.bufferedAmount, this.stats.max_queue_bytes);
    this.drain(ws, peer);
  }

  private desync(peer: Peer) {
    peer.sync = false;
    // A cached picture cannot authorize input across a missing decoder reference.
    if (peer.kind === "decoder") this.frames.clear();
    this.stats.dropped += peer.queue.length + 1;
    peer.queue.length = 0;
    peer.bytes = 0;
  }

  revoke() {
    this.tickets.clear();
    for (const [ws, peer] of this.peers) if (peer.kind !== "decoder") {
      this.peers.delete(ws);
      ws.terminate();
    }
  }

  update(message?: string, result?: { ws: WebSocket; request: number; action_sent: boolean | null }) {
    for (const [ws, peer] of this.peers) if (ws.readyState === WebSocket.OPEN) {
      const receipt = ws === result?.ws ? { request: result.request, action_sent: result.action_sent } : undefined;
      const interactive = peer.kind === "interactive";
      if (ws.bufferedAmount < maxQueue) ws.send(JSON.stringify({ ...this.control.state(), interactive,
        min_seq: interactive ? this.control.viewerFence : undefined, message, receipt }));
      else if (receipt) ws.terminate(); // Never lose a command acknowledgement while keeping control enabled.
    }
  }

  requestKey() {
    if (this.stopped || performance.now() - this.lastRequest < 450) return;
    this.lastRequest = performance.now();
    this.stats.key_requests++;
    void this.key().then(reply => {
      this.stats.key_replies++;
      this.stats.last_key_reply = reply;
    }).catch(e => { if (!this.stopped) this.fail(e); });
  }

  push({ data, type, pts }: VideoPacket) {
    if (this.stopped) return;
    if (!this.stats.video_bytes) this.stats.first_packet_ms = Math.round(performance.now() - this.started);
    this.stats.video_bytes += data.length;
    if (type === 7) {
      invariant(data.length >= 8 && data.length < 65536, "UI_VIDEO_INVALID", "Invalid H.264 configuration");
      this.config = data;
      return;
    }
    if (type === 8 && this.config) {
      invariant(this.config.length + data.length < 65536, "UI_VIDEO_INVALID", "Invalid H.264 parameters");
      this.config = Buffer.concat([this.config, data]);
      return;
    }
    const key = type === 5;
    if (!this.config || !key && type !== 1) return;
    // A late packet cannot replace a newer image. Delta frames after a gap
    // are unsafe to decode until a new independently decodable frame arrives.
    if (pts < this.lastPts) {
      this.stats.stale_packets++;
      this.backlog = [];
      this.buffered = 0;
      for (const peer of this.peers.values()) this.desync(peer);
      this.requestKey();
      return;
    }
    this.lastPts = pts;
    if (key) {
      this.backlog = [];
      this.buffered = 0;
      this.stats.first_key_ms ||= Math.round(performance.now() - this.started);
    }
    const bytes = Buffer.concat(key ? [Buffer.alloc(4), this.config, data] : [Buffer.alloc(4), data]);
    invariant(bytes.length <= maxQueue, "UI_VIDEO_INVALID", "Video frame exceeds the decoder queue");
    bytes.writeUInt32BE(++this.seq);
    this.frames.set(this.seq, { pts, at: Date.now() });
    if (this.frames.size > 240) this.frames.delete(this.seq - 240);
    this.stats.frames++;
    // A new tab can decode a still screen. Never queue an incomplete GOP or grow it indefinitely.
    if ((key || this.backlog.length) && this.buffered + bytes.length <= maxQueue && this.backlog.length < 180) {
      this.backlog.push(bytes);
      this.buffered += bytes.length;
      if (!key && (this.backlog.length >= 120 || this.buffered > maxQueue * 0.75)) this.requestKey();
    } else { this.backlog = []; this.buffered = 0; }
    for (const [ws, peer] of this.peers) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (peer.queue.length >= 180 || peer.bytes + ws.bufferedAmount + bytes.length > maxQueue || !peer.sync && !key) {
        this.desync(peer);
        this.requestKey();
        continue;
      }
      peer.sync = true;
      this.enqueue(ws, peer, bytes);
    }
  }

  async capture() {
    invariant(this.page && !this.stopped, "UI_VIDEO_LOST", "Private decoder unavailable");
    const image = await this.page.evaluate(() => (window as unknown as { captureFrame(): Capture | null }).captureFrame());
    if (image) {
      this.stats.exports++;
      this.stats.export_bytes += Buffer.byteLength(image.image, "base64");
    }
    return image;
  }

  async close() {
    this.stopped = true;
    this.tickets.clear();
    this.backlog = [];
    this.config = undefined;
    this.frames.clear();
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
    const closing = this.server.listening ? new Promise<void>((resolve, reject) => {
      this.server.close(e => e ? reject(e) : resolve());
      this.server.closeAllConnections();
    }) : undefined;
    await Promise.all([closing, this.browser?.close()]);
    if (this.directory) {
      await clearDecoder(this.directory);
      this.directory = undefined;
    }
  }
}
