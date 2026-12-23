/**
 * browser-k8s relay: makes a browser-k8s cluster's HTTP(S) requests for it,
 * so the nodes reach every site and pull images live. See relay.mjs.
 *
 *   import { createRelay } from "browser-k8s/relay";
 *   http.createServer(createRelay({ origins: ["https://lab.example.com"] }));
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export interface RelayOptions {
  /** Page origins that may use the relay: "self" (the relay's own host, the default), "*" (any), or origins. */
  origins?: string[];
  /** Relay only to these sites (example.com, *.example.com); default any public site. */
  allowHosts?: string[];
  /** Never relay to these sites. */
  denyHosts?: string[];
  /** Reach private, loopback and other reserved addresses too (testing only). */
  allowPrivate?: boolean;
  /** Target ports (default [80, 443]). */
  ports?: number[];
  /** The largest request body, in bytes (default 32 MiB). */
  maxBody?: number;
  /** Requests at once from one client address (default 64). */
  maxPerClient?: number;
  /** How long to wait for a site's headers (default 60 s). */
  headerTimeoutMs?: number;
  /** How long a site's body may stall (default 5 min). */
  idleTimeoutMs?: number;
  /** Take the client's address from X-Forwarded-For, its last entry (behind a proxy you run, which appends it). */
  trustProxy?: boolean;
  /** One line per request. */
  log?: (msg: string) => void;
  /** Resolve a host name (default: the system's resolver, every address). */
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>;
}

export const RELAY_VERSION: number;
export const RELAY_USAGE: string;
/** The relay's request handler, for http.createServer or any server with Node's (req, res). */
export function createRelay(options?: RelayOptions): (req: IncomingMessage, res: ServerResponse) => void;
/** Whether a relay may connect to this address. */
export function isPublicAddress(address: string): boolean;
/** example.com matches just it; *.example.com its subdomains. */
export function hostMatches(host: string, pattern: string): boolean;
/** A relayed request's parts (method, absolute URL, headers, body). */
export function parseRelayed(bytes: Buffer): { method: string; url: string; headers: [string, string][]; body: Buffer };
/** Options from the command line. */
export function parseRelayArgs(argv: string[]): RelayOptions & { port: number; listen?: string; quiet: boolean };
/** Run a relay from command-line arguments; resolves with the listening server. */
export function serveRelay(argv: string[]): Promise<import("node:http").Server>;
