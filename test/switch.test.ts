import { describe, expect, it } from "vitest";
import { FrameSwitch } from "../src/net/switch";

const BROADCAST = "ff:ff:ff:ff:ff:ff";
const mac = (n: number) => `02:00:00:00:00:0${n}`;

/** An Ethernet frame: destination, source, EtherType 0x0800, payload. */
function frame(dst: string, src: string, payload = "hi"): Uint8Array {
  const b = (m: string) => m.split(":").map((h) => parseInt(h, 16));
  return Uint8Array.from([...b(dst), ...b(src), 0x08, 0x00, ...new TextEncoder().encode(payload)]);
}

/** tapbridge's wire format: a 2-byte big-endian length, then the frame. */
const record = (f: Uint8Array) => Uint8Array.from([f.length >> 8, f.length & 0xff, ...f]);

/** A node: what it writes goes into the switch, and what the switch sends it lands in `got`. */
function node(sw: FrameSwitch, name: string) {
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const readable = new ReadableStream<Uint8Array>({ start: (c) => void (push = c) });
  const received: Uint8Array[] = [];
  const writable = new WritableStream<Uint8Array | string>({ write: (chunk) => void received.push(chunk as Uint8Array) });
  const done = sw.attach(name, { readable, writable });
  return {
    send: (...chunks: Uint8Array[]) => chunks.forEach((c) => push.enqueue(c)),
    unplug: () => push.close(),
    done,
    /** The frames received, decoded from their records. */
    frames(): string[] {
      const all = Uint8Array.from(received.flatMap((c) => [...c]));
      const out: string[] = [];
      for (let off = 0; off < all.length; ) {
        const len = (all[off] << 8) | all[off + 1];
        out.push(new TextDecoder().decode(all.subarray(off + 16, off + 2 + len)));
        off += 2 + len;
      }
      return out;
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("FrameSwitch", () => {
  it("floods broadcasts to every other port", async () => {
    const sw = new FrameSwitch();
    const [a, b, c] = ["a", "b", "c"].map((n) => node(sw, n));
    a.send(record(frame(BROADCAST, mac(1), "arp")));
    await settle();
    expect([a.frames(), b.frames(), c.frames()]).toEqual([[], ["arp"], ["arp"]]);
    expect(sw.stats).toMatchObject({ frames: 1, flooded: 1, dropped: 0 });
  });

  it("learns where a MAC address is and sends unicast only there", async () => {
    const sw = new FrameSwitch();
    const [a, b, c] = ["a", "b", "c"].map((n) => node(sw, n));
    a.send(record(frame(BROADCAST, mac(1), "who")));
    b.send(record(frame(mac(1), mac(2), "me")));
    await settle();
    a.send(record(frame(mac(2), mac(1), "hello b")));
    await settle();
    expect(a.frames()).toEqual(["me"]);
    expect(b.frames()).toEqual(["who", "hello b"]);
    expect(c.frames()).toEqual(["who"]);
    expect(sw.table()).toEqual({ [mac(1)]: "a", [mac(2)]: "b" });
  });

  it("floods unicast to an address it hasn't learned", async () => {
    const sw = new FrameSwitch();
    const [a, b, c] = ["a", "b", "c"].map((n) => node(sw, n));
    a.send(record(frame(mac(9), mac(1), "lost")));
    await settle();
    expect([b.frames(), c.frames()]).toEqual([["lost"], ["lost"]]);
  });

  it("reassembles records split across reads, and reads several from one", async () => {
    const sw = new FrameSwitch();
    const a = node(sw, "a");
    const b = node(sw, "b");
    const r1 = record(frame(BROADCAST, mac(1), "one"));
    const r2 = record(frame(BROADCAST, mac(1), "two"));
    const both = Uint8Array.from([...r1, ...r2]);
    a.send(both.subarray(0, 1), both.subarray(1, 9), both.subarray(9, r1.length + 3), both.subarray(r1.length + 3));
    await settle();
    expect(b.frames()).toEqual(["one", "two"]);
  });

  it("drops runt frames and doesn't learn multicast sources", async () => {
    const sw = new FrameSwitch();
    const a = node(sw, "a");
    const b = node(sw, "b");
    a.send(record(Uint8Array.from([1, 2, 3])));
    a.send(record(frame(BROADCAST, "03:00:00:00:00:01", "mc")));
    await settle();
    expect(b.frames()).toEqual(["mc"]);
    expect(sw.table()).toEqual({});
    expect(sw.stats.frames).toBe(1);
  });

  it("counts each port's traffic", async () => {
    const sw = new FrameSwitch();
    const a = node(sw, "a");
    const b = node(sw, "b");
    const f = frame(BROADCAST, mac(1), "x");
    a.send(record(f), record(f));
    await settle();
    expect(b.frames()).toEqual(["x", "x"]);
    expect(sw.portStats()).toEqual([
      { name: "a", rxFrames: 2, rxBytes: 2 * f.length, txFrames: 0, txBytes: 0, macs: 1 },
      { name: "b", rxFrames: 0, rxBytes: 0, txFrames: 2, txBytes: 2 * f.length, macs: 0 },
    ]);
  });

  it("forgets a node's addresses when it goes away", async () => {
    const sw = new FrameSwitch();
    const a = node(sw, "a");
    const b = node(sw, "b");
    const c = node(sw, "c");
    a.send(record(frame(BROADCAST, mac(1), "hi")));
    await settle();
    a.unplug();
    await a.done;
    expect(sw.table()).toEqual({});
    expect(sw.portStats().map((p) => p.name)).toEqual(["b", "c"]);
    b.send(record(frame(mac(1), mac(2), "to a")));
    await settle();
    expect(c.frames()).toEqual(["hi", "to a"]);
  });
});
