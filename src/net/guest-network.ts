// A tiny host-side TCP/IP stack that bridges the browser to the guest's NIC.
//
// v86 always emulates a network card (ne2k by default). Whenever the guest
// transmits an Ethernet frame the card raises the `net0-send` bus event, and
// `bus.send("net0-receive", frame)` injects a frame the other way. By attaching
// a virtual peer on the guest LAN (10.0.2.0/24) and speaking just enough
// ARP/IPv4/TCP, the browser can open TCP connections *into* the cluster — to the
// node's InternalIP (10.0.2.15) or, because the node forwards (ip_forward=1),
// straight to a Pod IP on 10.244.0.0/24.
//
// This is deliberately minimal: a client-only TCP that assumes a lossless local
// link (no congestion control, fixed window, best-effort retransmit). It is
// enough to drive HTTP/1.1 requests against a Pod or NodePort-less Service.

// ---- Ethernet / IP / TCP constants --------------------------------------

const ETH_ARP = 0x0806;
const ETH_IPV4 = 0x0800;
const IP_PROTO_TCP = 6;

const FIN = 0x01;
const SYN = 0x02;
const RST = 0x04;
const PSH = 0x08;
const ACK = 0x10;

const BROADCAST_MAC = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

// ---- Small byte/IP helpers ----------------------------------------------

/** Parse "10.244.0.2" into 4 bytes. Throws on malformed input. */
export function ipStrToBytes(ip: string): Uint8Array {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) throw new Error(`invalid IPv4 address: ${ip}`);
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const n = Number(parts[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`invalid IPv4 address: ${ip}`);
    out[i] = n;
  }
  return out;
}

function bytesToIpStr(b: Uint8Array, off = 0): string {
  return `${b[off]}.${b[off + 1]}.${b[off + 2]}.${b[off + 3]}`;
}

/** Pack 4 IP bytes into an unsigned 32-bit key for Map lookups. */
function ipKey(b: Uint8Array, off = 0): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

function macEq(a: Uint8Array, b: Uint8Array): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5];
}

/** RFC 1071 internet checksum over the concatenation of the given buffers. */
function checksum(...buffers: Uint8Array[]): number {
  let sum = 0;
  let carryByte = -1;
  for (const buf of buffers) {
    let i = 0;
    if (carryByte >= 0) {
      sum += (carryByte << 8) | buf[0];
      i = 1;
      carryByte = -1;
    }
    for (; i + 1 < buf.length; i += 2) sum += (buf[i] << 8) | buf[i + 1];
    if (i < buf.length) carryByte = buf[i];
  }
  if (carryByte >= 0) sum += carryByte << 8;
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return (~sum) & 0xffff;
}

// ---- Packet builders -----------------------------------------------------

function buildEth(dstMac: Uint8Array, srcMac: Uint8Array, etherType: number, payload: Uint8Array): Uint8Array {
  // Pad to the 60-byte Ethernet minimum (sans FCS); the guest's ne2k driver can
  // drop runt frames, which would otherwise swallow our small ARP packets.
  const f = new Uint8Array(Math.max(14 + payload.length, 60));
  f.set(dstMac, 0);
  f.set(srcMac, 6);
  f[12] = etherType >> 8;
  f[13] = etherType & 0xff;
  f.set(payload, 14);
  return f;
}

function buildArp(
  oper: number,
  senderMac: Uint8Array,
  senderIp: Uint8Array,
  targetMac: Uint8Array,
  targetIp: Uint8Array,
): Uint8Array {
  const a = new Uint8Array(28);
  a[0] = 0x00; a[1] = 0x01; // htype = Ethernet
  a[2] = 0x08; a[3] = 0x00; // ptype = IPv4
  a[4] = 6; // hlen
  a[5] = 4; // plen
  a[6] = oper >> 8; a[7] = oper & 0xff;
  a.set(senderMac, 8);
  a.set(senderIp, 14);
  a.set(targetMac, 18);
  a.set(targetIp, 24);
  return a;
}

let ipIdCounter = 1;

function buildIpv4(srcIp: Uint8Array, dstIp: Uint8Array, proto: number, payload: Uint8Array): Uint8Array {
  const totalLen = 20 + payload.length;
  const h = new Uint8Array(totalLen);
  h[0] = 0x45; // version 4, IHL 5
  h[1] = 0x00; // DSCP/ECN
  h[2] = totalLen >> 8; h[3] = totalLen & 0xff;
  const id = ipIdCounter = (ipIdCounter + 1) & 0xffff;
  h[4] = id >> 8; h[5] = id & 0xff;
  h[6] = 0x40; h[7] = 0x00; // flags = DF
  h[8] = 64; // TTL
  h[9] = proto;
  // checksum (h[10..11]) left zero for the computation
  h.set(srcIp, 12);
  h.set(dstIp, 16);
  const sum = checksum(h.subarray(0, 20));
  h[10] = sum >> 8; h[11] = sum & 0xff;
  h.set(payload, 20);
  return h;
}

function buildTcp(
  srcIp: Uint8Array,
  dstIp: Uint8Array,
  srcPort: number,
  dstPort: number,
  seq: number,
  ackNum: number,
  flags: number,
  windowSize: number,
  payload: Uint8Array,
  withMss: boolean,
): Uint8Array {
  const optsLen = withMss ? 4 : 0;
  const headerLen = 20 + optsLen;
  const seg = new Uint8Array(headerLen + payload.length);
  seg[0] = srcPort >> 8; seg[1] = srcPort & 0xff;
  seg[2] = dstPort >> 8; seg[3] = dstPort & 0xff;
  seg[4] = (seq >>> 24) & 0xff; seg[5] = (seq >>> 16) & 0xff; seg[6] = (seq >>> 8) & 0xff; seg[7] = seq & 0xff;
  seg[8] = (ackNum >>> 24) & 0xff; seg[9] = (ackNum >>> 16) & 0xff; seg[10] = (ackNum >>> 8) & 0xff; seg[11] = ackNum & 0xff;
  seg[12] = (headerLen / 4) << 4; // data offset
  seg[13] = flags;
  seg[14] = windowSize >> 8; seg[15] = windowSize & 0xff;
  // checksum seg[16..17] zero for now
  // urgent pointer seg[18..19] zero
  if (withMss) {
    seg[20] = 0x02; seg[21] = 0x04; seg[22] = 0x05; seg[23] = 0xb4; // MSS = 1460
  }
  seg.set(payload, headerLen);

  // Pseudo-header for the TCP checksum.
  const pseudo = new Uint8Array(12);
  pseudo.set(srcIp, 0);
  pseudo.set(dstIp, 4);
  pseudo[8] = 0;
  pseudo[9] = IP_PROTO_TCP;
  pseudo[10] = seg.length >> 8;
  pseudo[11] = seg.length & 0xff;
  const sum = checksum(pseudo, seg);
  seg[16] = sum >> 8; seg[17] = sum & 0xff;
  return seg;
}

// ---- Parsed views --------------------------------------------------------

interface ParsedTcp {
  srcPort: number;
  dstPort: number;
  seq: number;
  ack: number;
  flags: number;
  payload: Uint8Array;
}

function parseTcp(ip: Uint8Array, ihl: number): ParsedTcp | null {
  const t = ip.subarray(ihl);
  if (t.length < 20) return null;
  const dataOffset = (t[12] >> 4) * 4;
  if (t.length < dataOffset) return null;
  return {
    srcPort: (t[0] << 8) | t[1],
    dstPort: (t[2] << 8) | t[3],
    seq: ((t[4] << 24) | (t[5] << 16) | (t[6] << 8) | t[7]) >>> 0,
    ack: ((t[8] << 24) | (t[9] << 16) | (t[10] << 8) | t[11]) >>> 0,
    flags: t[13],
    payload: t.subarray(dataOffset),
  };
}

// ---- Public socket API ---------------------------------------------------

export interface TcpSocket {
  onConnect?: () => void;
  onData?: (chunk: Uint8Array) => void;
  onClose?: () => void;
  onError?: (err: Error) => void;
  write(data: Uint8Array): void;
  end(): void;
}

type TcpState = "SYN_SENT" | "ESTABLISHED" | "FIN_WAIT" | "CLOSED";

const WINDOW = 64240;
const RETRANSMIT_MS = 600;
const MAX_RETRIES = 8;

class TcpConnection {
  state: TcpState = "SYN_SENT";

  private iss = (Math.random() * 0xffffffff) >>> 0;
  private sndNxt: number;
  private rcvNxt = 0;
  private rcvReady = false;
  private writeQueue: Uint8Array[] = [];
  /** Unacked segments that consume sequence space, kept for retransmission. */
  private unacked: { endSeq: number; ipPacket: Uint8Array }[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private retries = 0;

  constructor(
    private readonly net: GuestNetwork,
    readonly srcPort: number,
    readonly dstIp: Uint8Array,
    readonly dstPort: number,
    readonly handlers: TcpSocket,
  ) {
    this.sndNxt = this.iss;
  }

  // --- outbound -----------------------------------------------------------

  start(): void {
    this.sendSegment(SYN, new Uint8Array(0), true);
    this.armTimer();
  }

  write(data: Uint8Array): void {
    if (this.state !== "ESTABLISHED") {
      this.writeQueue.push(data);
      return;
    }
    this.sendSegment(PSH | ACK, data, false);
  }

  end(): void {
    if (this.state === "ESTABLISHED") {
      this.sendSegment(FIN | ACK, new Uint8Array(0), false);
      this.state = "FIN_WAIT";
    }
  }

  private sendSegment(flags: number, payload: Uint8Array, withMss: boolean): void {
    const seg = buildTcp(
      this.net.hostIp,
      this.dstIp,
      this.srcPort,
      this.dstPort,
      this.sndNxt,
      this.rcvNxt,
      flags,
      WINDOW,
      payload,
      withMss,
    );
    const ip = buildIpv4(this.net.hostIp, this.dstIp, IP_PROTO_TCP, seg);
    this.net.transmitIp(this.dstIp, ip);

    // SYN and FIN each consume one sequence number; data consumes its length.
    let consumed = payload.length;
    if (flags & SYN) consumed += 1;
    if (flags & FIN) consumed += 1;
    if (consumed > 0) {
      this.sndNxt = (this.sndNxt + consumed) >>> 0;
      this.unacked.push({ endSeq: this.sndNxt, ipPacket: ip });
      this.armTimer();
    }
  }

  private sendPureAck(): void {
    const seg = buildTcp(
      this.net.hostIp,
      this.dstIp,
      this.srcPort,
      this.dstPort,
      this.sndNxt,
      this.rcvNxt,
      ACK,
      WINDOW,
      new Uint8Array(0),
      false,
    );
    const ip = buildIpv4(this.net.hostIp, this.dstIp, IP_PROTO_TCP, seg);
    this.net.transmitIp(this.dstIp, ip);
  }

  // --- inbound ------------------------------------------------------------

  onSegment(seg: ParsedTcp): void {
    if (seg.flags & RST) {
      this.fail(new Error("connection reset by peer"));
      return;
    }

    if (this.state === "SYN_SENT") {
      if ((seg.flags & SYN) && (seg.flags & ACK) && seg.ack === ((this.iss + 1) >>> 0)) {
        this.rcvNxt = (seg.seq + 1) >>> 0;
        this.rcvReady = true;
        this.ackUpTo(seg.ack);
        this.state = "ESTABLISHED";
        this.sendPureAck();
        this.handlers.onConnect?.();
        const queued = this.writeQueue;
        this.writeQueue = [];
        for (const chunk of queued) this.sendSegment(PSH | ACK, chunk, false);
      }
      return;
    }

    if (seg.flags & ACK) this.ackUpTo(seg.ack);

    // In-order data only; anything else just re-acks what we have.
    if (seg.payload.length > 0) {
      if (this.rcvReady && seg.seq === this.rcvNxt) {
        this.rcvNxt = (this.rcvNxt + seg.payload.length) >>> 0;
        this.handlers.onData?.(seg.payload.slice());
      }
      this.sendPureAck();
    }

    if (seg.flags & FIN) {
      // Only consume the FIN if it lands exactly at our receive cursor.
      const finSeq = (seg.seq + seg.payload.length) >>> 0;
      if (this.rcvReady && finSeq === this.rcvNxt) {
        this.rcvNxt = (this.rcvNxt + 1) >>> 0;
        this.sendPureAck();
        this.finishGracefully();
      }
    }
  }

  private ackUpTo(ackNum: number): void {
    if (this.unacked.length === 0) return;
    this.unacked = this.unacked.filter((s) => seqGt(s.endSeq, ackNum));
    if (this.unacked.length === 0) {
      this.retries = 0;
      this.stopTimer();
    } else {
      this.retries = 0;
    }
  }

  private finishGracefully(): void {
    if (this.state !== "CLOSED") {
      if (this.state === "ESTABLISHED") {
        this.sendSegment(FIN | ACK, new Uint8Array(0), false);
      }
      this.state = "CLOSED";
      this.stopTimer();
      this.net.removeConnection(this.srcPort);
      this.handlers.onClose?.();
    }
  }

  // --- retransmission -----------------------------------------------------

  private armTimer(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.onTick(), RETRANSMIT_MS);
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private onTick(): void {
    if (this.unacked.length === 0) {
      this.stopTimer();
      return;
    }
    if (++this.retries > MAX_RETRIES) {
      this.fail(new Error("connection timed out"));
      return;
    }
    this.net.transmitIp(this.dstIp, this.unacked[0].ipPacket);
  }

  private fail(err: Error): void {
    if (this.state === "CLOSED") return;
    this.state = "CLOSED";
    this.stopTimer();
    this.net.removeConnection(this.srcPort);
    this.handlers.onError?.(err);
  }

  destroy(): void {
    this.stopTimer();
    this.state = "CLOSED";
  }
}

/** 32-bit serial-number "greater than" (RFC 1982), for ACK comparisons. */
function seqGt(a: number, b: number): boolean {
  return ((a - b) >>> 0) !== 0 && ((a - b) >>> 0) < 0x80000000;
}

// ---- The stack -----------------------------------------------------------

export interface GuestNetworkOptions {
  /** Inject an Ethernet frame into the guest (wired to `bus.send("net0-receive")`). */
  send: (frame: Uint8Array) => void;
  /** Address the browser peer presents on the guest LAN. Default 10.0.2.2. */
  hostIp?: string;
  /** MAC of the browser peer. Default 52:54:00:12:34:56 (locally administered). */
  hostMac?: Uint8Array;
  /** The node, used as the gateway for off-subnet (Pod) traffic. Default 10.0.2.15. */
  gatewayIp?: string;
}

export class GuestNetwork {
  readonly hostIp: Uint8Array;
  readonly hostMac: Uint8Array;
  private readonly gatewayIp: Uint8Array;
  private readonly subnetMask = new Uint8Array([255, 255, 255, 0]);
  private readonly send: (frame: Uint8Array) => void;

  private readonly arpTable = new Map<number, Uint8Array>();
  private readonly pending = new Map<number, Uint8Array[]>();
  private readonly connections = new Map<number, TcpConnection>();
  private nextPort = 49152;

  constructor(opts: GuestNetworkOptions) {
    this.send = opts.send;
    this.hostIp = ipStrToBytes(opts.hostIp ?? "10.0.2.2");
    this.hostMac = opts.hostMac ?? new Uint8Array([0x52, 0x54, 0x00, 0x12, 0x34, 0x56]);
    this.gatewayIp = ipStrToBytes(opts.gatewayIp ?? "10.0.2.15");
  }

  // --- bridge: guest -> host ---------------------------------------------

  /** Feed a frame the guest transmitted (the `net0-send` payload). */
  onFrame(frame: Uint8Array): void {
    if (frame.length < 14) return;
    const dstMac = frame.subarray(0, 6);
    // Accept only frames addressed to us or broadcast.
    if (!macEq(dstMac, this.hostMac) && !macEq(dstMac, BROADCAST_MAC)) return;
    const etherType = (frame[12] << 8) | frame[13];
    if (etherType === ETH_ARP) {
      this.handleArp(frame.subarray(14));
    } else if (etherType === ETH_IPV4) {
      this.handleIpv4(frame.subarray(6, 12), frame.subarray(14));
    }
  }

  private handleArp(arp: Uint8Array): void {
    if (arp.length < 28) return;
    const oper = (arp[6] << 8) | arp[7];
    const senderMac = arp.subarray(8, 14).slice();
    const senderIp = arp.subarray(14, 18);
    const targetIp = arp.subarray(24, 28);
    // Learn the sender's mapping regardless of operation.
    this.learnArp(ipKey(senderIp), senderMac);

    if (oper === 1 && ipKey(targetIp) === ipKey(this.hostIp)) {
      // ARP request for us -> reply with our MAC.
      const reply = buildArp(2, this.hostMac, this.hostIp, senderMac, senderIp.slice());
      this.send(buildEth(senderMac, this.hostMac, ETH_ARP, reply));
    }
  }

  private handleIpv4(srcMac: Uint8Array, ip: Uint8Array): void {
    if (ip.length < 20) return;
    const ihl = (ip[0] & 0x0f) * 4;
    const proto = ip[9];
    this.learnArp(ipKey(ip, 12), srcMac.slice()); // src IP -> the MAC it came from
    if (proto !== IP_PROTO_TCP) return;
    // Trim trailing Ethernet padding: small frames are zero-padded to the 60-byte
    // minimum, and those pad bytes must not be mistaken for TCP payload (doing so
    // over-advances the receive sequence and corrupts the stream).
    const totalLen = (ip[2] << 8) | ip[3];
    const datagram = totalLen >= ihl && totalLen <= ip.length ? ip.subarray(0, totalLen) : ip;
    const seg = parseTcp(datagram, ihl);
    if (!seg) return;
    const conn = this.connections.get(seg.dstPort);
    if (conn) conn.onSegment(seg);
  }

  private learnArp(key: number, mac: Uint8Array): void {
    this.arpTable.set(key, mac);
    const queued = this.pending.get(key);
    if (queued) {
      this.pending.delete(key);
      for (const frameIp of queued) this.send(buildEth(mac, this.hostMac, ETH_IPV4, frameIp));
    }
  }

  // --- bridge: host -> guest ---------------------------------------------

  /** Send a fully-built IPv4 datagram toward `dstIp`, resolving the next hop. */
  transmitIp(dstIp: Uint8Array, ipPacket: Uint8Array): void {
    const nextHop = this.inSubnet(dstIp) ? dstIp : this.gatewayIp;
    const key = ipKey(nextHop);
    const mac = this.arpTable.get(key);
    if (mac) {
      this.send(buildEth(mac, this.hostMac, ETH_IPV4, ipPacket));
      return;
    }
    // Queue until ARP resolves the next hop.
    const queue = this.pending.get(key);
    if (queue) queue.push(ipPacket);
    else this.pending.set(key, [ipPacket]);
    this.sendArpRequest(nextHop);
  }

  private sendArpRequest(targetIp: Uint8Array): void {
    const req = buildArp(1, this.hostMac, this.hostIp, new Uint8Array(6), targetIp);
    this.send(buildEth(BROADCAST_MAC, this.hostMac, ETH_ARP, req));
  }

  private inSubnet(ip: Uint8Array): boolean {
    for (let i = 0; i < 4; i++) {
      if ((ip[i] & this.subnetMask[i]) !== (this.hostIp[i] & this.subnetMask[i])) return false;
    }
    return true;
  }

  // --- connections --------------------------------------------------------

  /** Open a TCP connection to `ip:port`. Returns a socket whose handlers you set. */
  connect(ip: string, port: number): TcpSocket {
    const dstIp = ipStrToBytes(ip);
    const srcPort = this.allocPort();
    const socket = {
      write: (data: Uint8Array) => conn.write(data),
      end: () => conn.end(),
    } as TcpSocket;
    const conn = new TcpConnection(this, srcPort, dstIp, port, socket);
    this.connections.set(srcPort, conn);
    // Start on a microtask so the caller can attach handlers first.
    queueMicrotask(() => conn.start());
    return socket;
  }

  removeConnection(srcPort: number): void {
    this.connections.delete(srcPort);
  }

  private allocPort(): number {
    for (let i = 0; i < 16384; i++) {
      const port = this.nextPort;
      this.nextPort = this.nextPort >= 65535 ? 49152 : this.nextPort + 1;
      if (!this.connections.has(port)) return port;
    }
    throw new Error("no free local ports");
  }

  // --- HTTP convenience ---------------------------------------------------

  /**
   * Perform a simple HTTP/1.1 GET against a Pod/Service IP reachable from the
   * guest. Uses `Connection: close` so the response ends at the peer's FIN.
   */
  httpGet(url: string, timeoutMs = 20000): Promise<HttpResponse> {
    const parsed = new URL(url);
    const ip = parsed.hostname;
    const port = parsed.port ? Number(parsed.port) : 80;
    const path = (parsed.pathname || "/") + (parsed.search || "");

    return new Promise<HttpResponse>((resolve, reject) => {
      const sock = this.connect(ip, port);
      const chunks: Uint8Array[] = [];
      let settled = false;

      const timer = setTimeout(() => finish(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);

      const finish = (err: Error | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.onData = undefined;
        sock.onClose = undefined;
        sock.onError = undefined;
        if (err) reject(err);
        else resolve(parseHttpResponse(concat(chunks)));
      };

      sock.onConnect = () => {
        const req =
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${ip}\r\n` +
          `User-Agent: browser-k8s\r\n` +
          `Accept: */*\r\n` +
          `Connection: close\r\n\r\n`;
        sock.write(new TextEncoder().encode(req));
      };
      sock.onData = (chunk) => chunks.push(chunk);
      sock.onClose = () => finish(null);
      sock.onError = (err) => finish(err);
    });
  }
}

// ---- HTTP response parsing ----------------------------------------------

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: Uint8Array;
  text: string;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function parseHttpResponse(raw: Uint8Array): HttpResponse {
  // Find the header/body boundary (\r\n\r\n).
  let sep = -1;
  for (let i = 0; i + 3 < raw.length; i++) {
    if (raw[i] === 0x0d && raw[i + 1] === 0x0a && raw[i + 2] === 0x0d && raw[i + 3] === 0x0a) {
      sep = i;
      break;
    }
  }
  const decoder = new TextDecoder();
  if (sep < 0) {
    return { status: 0, statusText: "", headers: {}, body: raw, text: decoder.decode(raw) };
  }
  const headerText = decoder.decode(raw.subarray(0, sep));
  let body = raw.subarray(sep + 4);

  const lines = headerText.split("\r\n");
  const statusLine = lines[0] ?? "";
  const m = /^HTTP\/\d\.\d\s+(\d+)\s*(.*)$/.exec(statusLine);
  const status = m ? Number(m[1]) : 0;
  const statusText = m ? m[2] : "";

  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(":");
    if (idx > 0) headers[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim();
  }

  // Decode chunked transfer-encoding if present.
  if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
    body = dechunk(body);
  }

  return { status, statusText, headers, body, text: decoder.decode(body) };
}

function dechunk(body: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < body.length) {
    let lineEnd = i;
    while (lineEnd + 1 < body.length && !(body[lineEnd] === 0x0d && body[lineEnd + 1] === 0x0a)) lineEnd++;
    const sizeStr = new TextDecoder().decode(body.subarray(i, lineEnd)).trim();
    const size = parseInt(sizeStr, 16);
    if (!Number.isFinite(size) || size <= 0) break;
    const start = lineEnd + 2;
    out.push(body.subarray(start, start + size));
    i = start + size + 2; // skip chunk + trailing CRLF
  }
  return concat(out);
}

export { bytesToIpStr };
