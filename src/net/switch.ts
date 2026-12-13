// An Ethernet switch between browser-k8s nodes. Each node is its own unkernel
// instance; in its guest, tapbridge (build/tapbridge) connects the tap0 device
// to the page over vsock and sends every frame as a 2-byte big-endian length
// followed by the frame. The switch learns which port each MAC address is
// behind, forwards unicast frames to that port, and floods broadcast,
// multicast and unknown destinations to every other port.
//
// It has no dependencies (Node runs it directly, for the tests), and uses only
// type annotations Node can strip.

/** The part of unkernel's VsockConnection the switch uses. */
export interface FrameStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array | string>;
}

export interface SwitchStats {
  frames: number;
  bytes: number;
  flooded: number;
  dropped: number;
}

/** One port's traffic: rx is what the node sent into the switch, tx what the switch sent it. */
export interface PortStats {
  name: string;
  rxFrames: number;
  rxBytes: number;
  txFrames: number;
  txBytes: number;
  /** MAC addresses learned behind this port. */
  macs: number;
}

/** Bytes queued for one port before the switch drops frames to it (a congested link). */
const MAX_QUEUED = 4 * 1024 * 1024;

interface Port {
  name: string;
  writer: WritableStreamDefaultWriter<Uint8Array | string>;
  queue: Uint8Array[];
  queued: number;
  writing: boolean;
  closed: boolean;
  rxFrames: number;
  rxBytes: number;
  txFrames: number;
  txBytes: number;
}

export class FrameSwitch {
  private ports = new Map<number, Port>();
  private macs = new Map<string, number>();
  private nextId = 1;
  readonly stats: SwitchStats = { frames: 0, bytes: 0, flooded: 0, dropped: 0 };

  /** Plug a node's tapbridge stream into the switch. Resolves when it is unplugged (the stream ended). */
  attach(name: string, stream: FrameStream): Promise<void> {
    const id = this.nextId++;
    const port: Port = {
      name,
      writer: stream.writable.getWriter(),
      queue: [],
      queued: 0,
      writing: false,
      closed: false,
      rxFrames: 0,
      rxBytes: 0,
      txFrames: 0,
      txBytes: 0,
    };
    this.ports.set(id, port);
    return this.readLoop(id, stream.readable).finally(() => this.detach(id));
  }

  /** The node names behind each learned MAC address (for debugging). */
  table(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [mac, id] of this.macs) out[mac] = this.ports.get(id)?.name ?? "?";
    return out;
  }

  /** Per-port counters, in the order the ports were attached. */
  portStats(): PortStats[] {
    const macs = new Map<number, number>();
    for (const id of this.macs.values()) macs.set(id, (macs.get(id) ?? 0) + 1);
    return [...this.ports].map(([id, p]) => ({
      name: p.name,
      rxFrames: p.rxFrames,
      rxBytes: p.rxBytes,
      txFrames: p.txFrames,
      txBytes: p.txBytes,
      macs: macs.get(id) ?? 0,
    }));
  }

  private detach(id: number): void {
    const port = this.ports.get(id);
    if (!port) return;
    port.closed = true;
    this.ports.delete(id);
    for (const [mac, p] of this.macs) if (p === id) this.macs.delete(mac);
    port.writer.close().catch(() => {});
  }

  private async readLoop(id: number, readable: ReadableStream<Uint8Array>): Promise<void> {
    const reader = readable.getReader();
    let buf: Uint8Array = new Uint8Array(0);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf = buf.length ? concat(buf, value) : value;
        let off = 0;
        while (buf.length - off >= 2) {
          const len = (buf[off] << 8) | buf[off + 1];
          if (buf.length - off - 2 < len) break;
          // Copy out: the next read may reuse the buffer, and the frame may
          // sit in a port's queue for a while.
          this.forward(id, buf.slice(off + 2, off + 2 + len));
          off += 2 + len;
        }
        buf = off === buf.length ? new Uint8Array(0) : buf.subarray(off);
      }
    } catch {
      // The node went away (kernel exited, connection reset).
    } finally {
      reader.releaseLock();
    }
  }

  private forward(src: number, frame: Uint8Array): void {
    if (frame.length < 14) return;
    this.stats.frames++;
    this.stats.bytes += frame.length;
    const from = this.ports.get(src);
    if (from) {
      from.rxFrames++;
      from.rxBytes += frame.length;
    }
    const srcMac = macKey(frame, 6);
    if (!(frame[6] & 1)) this.macs.set(srcMac, src);
    const multicast = (frame[0] & 1) === 1;
    const dst = multicast ? undefined : this.macs.get(macKey(frame, 0));
    if (dst !== undefined && dst !== src) {
      this.send(dst, frame);
      return;
    }
    if (dst === src) return;
    this.stats.flooded++;
    for (const id of this.ports.keys()) if (id !== src) this.send(id, frame);
  }

  private send(id: number, frame: Uint8Array): void {
    const port = this.ports.get(id);
    if (!port || port.closed) return;
    if (port.queued + frame.length > MAX_QUEUED) {
      this.stats.dropped++;
      return;
    }
    const rec = new Uint8Array(2 + frame.length);
    rec[0] = frame.length >> 8;
    rec[1] = frame.length & 0xff;
    rec.set(frame, 2);
    port.txFrames++;
    port.txBytes += frame.length;
    port.queue.push(rec);
    port.queued += rec.length;
    if (!port.writing) void this.drain(port);
  }

  /** Write a port's queue, batching what piled up while the last write waited for credit. */
  private async drain(port: Port): Promise<void> {
    port.writing = true;
    try {
      while (port.queue.length && !port.closed) {
        const batch = port.queue.length === 1 ? port.queue[0] : concatAll(port.queue);
        port.queue = [];
        port.queued = 0;
        await port.writer.write(batch);
      }
    } catch {
      port.closed = true;
    } finally {
      port.writing = false;
    }
  }
}

function macKey(frame: Uint8Array, off: number): string {
  let s = "";
  for (let i = off; i < off + 6; i++) s += (frame[i] < 16 ? "0" : "") + frame[i].toString(16) + (i < off + 5 ? ":" : "");
  return s;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
