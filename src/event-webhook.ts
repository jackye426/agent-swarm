import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export function webhookKey(secret: string) {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret))
    throw new Error("Invalid webhook secret");
  const encoded = secret.slice(6);
  const key = Buffer.from(encoded, "base64");
  if (
    key.length < 24 ||
    key.length > 64 ||
    key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")
  )
    throw new Error("Invalid webhook key");
  return key;
}
export function callbackUrl(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error(
      "Expected an HTTPS callback without credentials or fragment",
    );
  return url;
}
export function publicAddress(address: string) {
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  if (ip instanceof ipaddr.IPv4)
    return !ip.match(ipaddr.IPv4.parse("198.18.0.0"), 15);
  return (
    ip.match(ipaddr.IPv6.parse("2000::"), 3) &&
    !ip.match(ipaddr.IPv6.parse("2001::"), 23) &&
    !ip.match(ipaddr.IPv6.parse("3fff::"), 20)
  );
}

export type WebhookPost = (
  url: URL,
  headers: Record<string, string>,
  body: string,
) => Promise<{ status: number; body: string }>;
export const postWebhook: WebhookPost = async (url, headers, body) => {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const timeout = AbortSignal.timeout(10_000);
  const records = isIP(host)
    ? [{ address: host }]
    : await Promise.race([
        lookup(host, { all: true }),
        new Promise<never>((_, reject) =>
          timeout.addEventListener(
            "abort",
            () => reject(new Error("Callback timed out")),
            { once: true },
          ),
        ),
      ]);
  if (!records.length || records.some((r) => !publicAddress(r.address)))
    throw new Error("Callback requires a public address");
  // Pin the actual TCP connection to a validated address. TLS verifies the original host.
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: records[0].address,
        port: url.port || 443,
        servername: isIP(host) ? undefined : host,
        path: url.pathname + url.search,
        method: "POST",
        headers: { ...headers, host: url.host },
        agent: false,
        signal: timeout,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          resolve({ status, body: "" });
          res.destroy();
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        res.on("data", (part: Buffer) => {
          bytes += part.length;
          if (bytes > 8192)
            res.destroy(new Error("Oversize callback response"));
          else chunks.push(part);
        });
        res.once("error", reject);
        res.once("end", () =>
          resolve({ status, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.once("error", reject);
    req.end(body);
  });
};
export function signedPost(
  post: WebhookPost,
  target: URL,
  sub: string,
  keys: string[],
  id: string,
  payload: object,
) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signatures = keys.map(
    (key) =>
      "v1," +
      createHmac("sha256", webhookKey(key))
        .update(id + "." + timestamp + "." + body)
        .digest("base64"),
  );
  return post(
    target,
    {
      "Content-Type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": signatures.join(" "),
      "X-MCP-Subscription-Id": sub,
    },
    body,
  );
}
export async function verifyCallback(
  post: WebhookPost,
  target: URL,
  sub: string,
  key: string,
) {
  const challenge = randomBytes(32).toString("hex");
  const response = await signedPost(post, target, sub, [key], randomUUID(), {
    type: "verification",
    challenge,
  });
  if (response.status < 200 || response.status >= 300)
    throw new Error("Callback verification failed");
  const echo = JSON.parse(response.body)?.challenge;
  if (
    typeof echo !== "string" ||
    Buffer.byteLength(echo) !== challenge.length ||
    !timingSafeEqual(Buffer.from(challenge), Buffer.from(echo))
  )
    throw new Error("Callback challenge mismatch");
}
