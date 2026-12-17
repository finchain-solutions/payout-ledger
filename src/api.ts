/** HTTP API on node:http. Money-moving calls need the API key and an Idempotency-Key header. */
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { LedgerError, NotFound } from "./errors.js";
import type { Flows } from "./flows.js";
import type { Ledger } from "./ledger.js";
import { format } from "./money.js";
import type { Payouts } from "./payouts.js";
import type { RailResult } from "./rails.js";
import { reconcile } from "./reconcile.js";

const MAX_BODY = 1_000_000;

const equal = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Signature header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "rail.t.body">`. */
export function sign(secret: string, rail: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${rail}.${timestamp}.${body}`).digest("hex")}`;
}

export function verify(secret: string, rail: string, body: string, header: string, now = Date.now() / 1000): boolean {
  const match = /^t=(\d+),v1=[0-9a-f]{64}$/.exec(header);
  if (!match || Math.abs(now - Number(match[1])) > 300) return false;
  return equal(header, sign(secret, rail, body, Number(match[1])));
}

export function api(deps: { ledger: Ledger; flows: Flows; payouts: Payouts; apiKey: string; webhookSecret: string }): Server {
  const { ledger, flows, payouts, apiKey, webhookSecret } = deps;
  if (apiKey.length < 24 || webhookSecret.length < 24) throw new Error("API key and webhook secret need at least 24 characters");

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
  };

  const read = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new LedgerError("Body too large");
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  const json = (raw: string): Record<string, any> => {
    try {
      const value = JSON.parse(raw || "{}");
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // fall through
    }
    throw new LedgerError("Body must be a JSON object");
  };

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const parts = new URL(req.url ?? "/", "http://local").pathname.split("/").filter(Boolean);
    const [version, resource, a, b] = parts;
    const method = req.method ?? "GET";
    if (parts.length === 1 && version === "health") return send(res, 200, { ok: true });
    if (version !== "v1") throw new NotFound("Not found");

    if (resource === "webhooks" && method === "POST" && a) {
      const raw = await read(req);
      if (!verify(webhookSecret, a, raw, String(req.headers["x-signature"] ?? ""))) return send(res, 401, { error: "Bad signature" });
      const event = json(raw) as unknown as RailResult & { payout_id: string };
      if (!["accepted", "paid", "rejected"].includes(event.state)) throw new LedgerError("Unknown state");
      return send(res, 200, await payouts.apply(a, String(event.payout_id), event));
    }

    const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!equal(token, apiKey)) return send(res, 401, { error: "Unauthorized" });
    const idempotencyKey = String(req.headers["idempotency-key"] ?? "");

    if (method === "POST" && resource === "flows" && a && !b) {
      const body = json(await read(req));
      return send(res, 201, await flows.run(a, { idempotencyKey, currency: body.currency, amount: body.amount, params: body.params, metadata: body.metadata }));
    }
    if (resource === "transfers" && a) {
      if (method === "GET" && !b) return send(res, 200, await ledger.get(a));
      if (method === "POST" && b === "capture") return send(res, 200, await ledger.capture(a));
      if (method === "POST" && b === "void") return send(res, 200, await ledger.voidTransfer(a));
    }
    if (resource === "payouts") {
      if (method === "POST" && !a) {
        const body = json(await read(req));
        return send(res, 201, await payouts.request({ idempotencyKey, account: body.account, currency: body.currency, amount: body.amount, destination: body.destination }));
      }
      if (method === "GET" && a) return send(res, 200, await payouts.get(a));
    }
    if (method === "GET" && resource === "accounts" && a && b) {
      const balance = await ledger.balance(a, b);
      return send(res, 200, Object.fromEntries(Object.entries(balance).map(([k, v]) => [k, format(v, b)])));
    }
    if (method === "POST" && resource === "reconcile" && a) {
      const body = json(await read(req));
      if (!Array.isArray(body.lines)) throw new LedgerError("`lines` must be an array");
      return send(res, 200, await reconcile(ledger, a, body.lines));
    }
    if (method === "GET" && resource === "invariants") return send(res, 200, await ledger.checkInvariants());
    throw new NotFound("Not found");
  };

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (error instanceof LedgerError) return send(res, error.status, { error: error.message });
      console.error(error);
      return send(res, 500, { error: "Internal error" });
    });
  });
}
