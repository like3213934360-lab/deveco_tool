import { connect, type ClientHttp2Session } from "node:http2";
import { invariant, ToolError } from "../core/errors.js";

// The local HOScrcpy ScrcpyService takes Empty requests. Read only its ReplyMessage
// payload map (string -> ParamValue), never arbitrary protobuf objects or keys.
const limit = 4 * 1024 * 1024;
const invalid = "UI_VIDEO_INVALID";

function fields(data: Buffer, visit: (id: number, value: Buffer | number) => void) {
  let pos = 0;
  function uint() {
    let value = 0;
    for (let shift = 0; shift < 53 && pos < data.length; shift += 7) {
      const b = data[pos++]!;
      value += (b & 127) * 2 ** shift;
      if (b < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new ToolError(invalid, "Invalid HOScrcpy integer");
  }
  while (pos < data.length) {
    const tag = uint(), wire = tag & 7, id = tag >>> 3;
    invariant(id && tag <= 0xffffffff && (wire === 0 || wire === 2), invalid, "Unexpected HOScrcpy field");
    if (wire === 0) visit(id, uint());
    else {
      const n = uint();
      invariant(pos + n <= data.length, invalid, "Truncated HOScrcpy field");
      visit(id, data.subarray(pos, pos + n));
      pos += n;
    }
  }
}

export function videoPacket(body: Buffer) {
  const values = new Map<string, number | Buffer>();
  fields(body, (field, entry) => {
    if (field !== 3 || !Buffer.isBuffer(entry)) return;
    let key: string | undefined, value: number | Buffer | undefined;
    fields(entry, (id, item) => {
      if (id === 1 && Buffer.isBuffer(item) && item.length <= 32) key = item.toString();
      if (id === 2 && Buffer.isBuffer(item)) fields(item, (type, v) => {
        if (type === 1 || type === 5) value = v;
      });
    });
    if (key && value !== undefined) {
      invariant(!values.has(key), invalid, "Duplicate HOScrcpy field");
      values.set(key, value);
    }
  });
  const data = values.get("data"), pts = values.get("pts");
  invariant(Buffer.isBuffer(data) && data.length === values.get("len") && data.length > 4 && data.readUInt32BE() === 1
    && typeof pts === "number" && pts > 0, invalid, "Expected a timestamped H.264 Annex B packet");
  return { data, pts, type: data[4]! & 31 };
}
export type VideoPacket = ReturnType<typeof videoPacket>;

/** Incremental gRPC record decoder. Each frame is allocated once, even across many HTTP/2 chunks. */
export function records(accept: (body: Buffer) => void) {
  const header = Buffer.alloc(5);
  let body: Buffer | undefined, offset = 0;
  const read = (chunk: Buffer) => {
    for (let start = 0; start < chunk.length;) {
      const part = body ?? header;
      const copied = chunk.copy(part, offset, start);
      offset += copied;
      start += copied;
      if (offset !== part.length) continue;
      offset = 0;
      if (body) { accept(body); body = undefined; }
      else {
        const size = header.readUInt32BE(1);
        invariant(header[0] === 0 && size <= limit, invalid, "Unsupported or oversized HOScrcpy packet");
        if (size) body = Buffer.allocUnsafe(size);
        else accept(Buffer.alloc(0));
      }
    }
  };
  read.complete = () => offset === 0 && !body;
  return read;
}

export class VideoStream {
  private readonly channel: ClientHttp2Session;
  private closing = false;
  private failed = false;
  constructor(port: number, private readonly failure: (error: unknown) => void) {
    this.channel = connect(`http://127.0.0.1:${port}`);
    this.channel.on("error", e => this.fail(e));
    this.channel.on("close", () => this.fail(new ToolError("UI_VIDEO_LOST", "Video channel closed")));
  }

  private fail(error: unknown) {
    if (this.failed || this.closing) return;
    this.failed = true;
    this.failure(error);
    this.channel.destroy();
  }

  private call(method: "onStart" | "onEnd" | "onRequestIDRFrame", accept?: (packet: VideoPacket) => void) {
    return new Promise<number>((resolve, reject) => {
      const stream = this.channel.request({ ":method": "POST", ":path": "/ScrcpyService/" + method,
        "content-type": "application/grpc", te: "trailers" });
      // Concurrent keyframe requests can receive their trailers in any order.
      let status: string | string[] | undefined, ok = false, received = false, reply = 0;
      const read = records(body => {
        if (accept) accept(videoPacket(body));
        // The reply integer varies even on success. Preserve it as telemetry only.
        // Require gRPC status and actual decoded video or confirmed device cleanup.
        else fields(body, (id, value) => {
          invariant(id === 1 && typeof value === "number" && value <= 0x7fffffff,
            invalid, `HOScrcpy rejected ${method}`, { result: typeof value === "number" ? value : undefined });
          reply = value;
        });
        received = true;
      });
      if (!accept) stream.setTimeout(1800, () => stream.destroy(new ToolError("TIMEOUT", `HOScrcpy ${method} timed out`)));
      stream.on("response", h => { ok = h[":status"] === 200 && !!h["content-type"]?.startsWith("application/grpc"); });
      stream.on("trailers", h => { status = h["grpc-status"]; });
      stream.on("data", chunk => {
        try { invariant(ok, invalid, "Unexpected HOScrcpy response"); read(chunk); }
        catch (error) { reject(error); stream.destroy(); }
      });
      stream.once("error", reject);
      stream.once("close", () => {
        if (ok && received && read.complete() && status === "0") resolve(reply);
        else reject(new ToolError("UI_VIDEO_LOST", `Incomplete HOScrcpy ${method}`, { status }));
      });
      stream.end(Buffer.alloc(5));
    });
  }

  start(accept: (packet: VideoPacket) => void) {
    void this.call("onStart", accept).then(() => this.fail(new ToolError("UI_VIDEO_LOST", "Video ended")), e => this.fail(e));
  }
  requestKey() { return this.call("onRequestIDRFrame"); }
  async close() {
    this.closing = true;
    try { if (!this.channel.destroyed && !this.failed) await this.call("onEnd"); }
    finally { this.channel.destroy(); }
  }
}
