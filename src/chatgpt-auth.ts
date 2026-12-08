import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const issuer = "https://auth.openai.com";
export const planResource = "https://api.openai.com/v1";
const directScope = "chatgpt.tokens.use.direct";
const scopes = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "resource.invoke",
  directScope,
];
const jwks = createRemoteJWKSet(new URL(issuer + "/.well-known/jwks.json"));
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  id_token: z.string().optional(),
  expires_in: z.number().int().positive(),
  token_type: z.string().regex(/^bearer$/i),
  scope: z.string().optional(),
});
type Grant = {
  client: string;
  subject: string;
  idToken: string;
  access: string;
  refresh: string;
  expires: number;
  scopes: string[];
};

function vault() {
  const dir =
    process.env.TASKGRAPH_AUTH_DIR ||
    join(
      process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
      "taskgraph",
      "auth",
    );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "account.sqlite");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(
    "PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS login (id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL, grant TEXT)",
  );
  if (!db.prepare("SELECT 1 FROM login WHERE id=1").get())
    db.prepare("INSERT OR IGNORE INTO login(id,host) VALUES (1,?)").run(
      "urn:uuid:" + randomUUID(),
    );
  return db;
}
function readGrant(db: DatabaseSync): Grant | undefined {
  const record = db.prepare("SELECT grant FROM login WHERE id=1").get()!;
  if (record.grant) return JSON.parse(String(record.grant));
}
function save(db: DatabaseSync, grant: Grant) {
  db.prepare("UPDATE login SET grant=? WHERE id=1").run(JSON.stringify(grant));
}
async function exchange(fields: Record<string, string>) {
  const res = await fetch(issuer + "/api/accounts/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ ...fields, resource: planResource }),
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok)
    throw new Error(
      "ChatGPT token exchange returned HTTP " +
        res.status +
        ". Reauthorize the runner if the grant expired.",
    );
  const parsed = tokenResponse.safeParse(await res.json());
  if (!parsed.success) throw new Error("Invalid ChatGPT token response");
  return parsed.data;
}
function granted(list: string[]) {
  if (!list.includes(directScope) || !list.includes("resource.invoke"))
    throw new Error(
      "This account did not grant TaskGraph permission to use its ChatGPT plan",
    );
  return list;
}
// Refresh tokens rotate. SQLite releases the lease even if a worker exits during refresh.
async function writeLease<T>(db: DatabaseSync, action: () => Promise<T>) {
  db.exec("PRAGMA busy_timeout=0");
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (e) {
      if ((e as { errcode?: number }).errcode !== 5 || Date.now() >= deadline)
        throw e;
      await delay(80);
    }
  }
  try {
    const result = await action();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export async function planAccessToken() {
  const db = vault();
  try {
    const current = readGrant(db);
    if (!current)
      throw new Error("Authorize this runner with npm run chatgpt -- login");
    if (current.expires > Date.now() + 30_000) return current.access;
    return await writeLease(db, async () => {
      const grant = readGrant(db);
      if (!grant) throw new Error("ChatGPT plan access was disconnected");
      if (grant.expires > Date.now() + 30_000) return grant.access;
      const next = await exchange({
        grant_type: "refresh_token",
        client_id: grant.client,
        refresh_token: grant.refresh,
      });
      save(db, {
        ...grant,
        access: next.access_token,
        refresh: next.refresh_token,
        scopes: granted(next.scope?.split(" ") ?? grant.scopes),
        expires: Date.now() + next.expires_in * 1000,
      });
      return next.access_token;
    });
  } finally {
    db.close();
  }
}

export async function authorizePlan(onReady: (url: string) => void) {
  const db = vault();
  const old = readGrant(db);
  const host = String(
    db.prepare("SELECT host FROM login WHERE id=1").get()!.host,
  );
  const state = randomBytes(32).toString("base64url"),
    nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const server = createServer();
  let finish!: () => void, fail!: (e: unknown) => void;
  const result = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const timeout = setTimeout(
    () => fail(new Error("ChatGPT sign-in timed out")),
    300_000,
  );
  try {
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", ok);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Cannot open the sign-in callback");
    const origin = "http://127.0.0.1:" + address.port;
    const redirect = origin + "/auth/callback";
    const authorization = new URL(issuer + "/api/accounts/authorize");
    authorization.search = new URLSearchParams({
      client_id: old?.client ?? "dynamic_agent_client",
      ext_agent_host_id: host,
      ...(old
        ? { id_token_hint: old.idToken }
        : { agent_name_hint: "TaskGraph Missions" }),
      response_type: "code",
      redirect_uri: redirect,
      scope: scopes.join(" "),
      resource: planResource,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    let claimed = false;
    server.on("request", async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.method !== "GET" || req.headers.host !== new URL(origin).host) {
        res.writeHead(400).end();
        return;
      }
      if (!req.url?.startsWith("/") || req.url.startsWith("//")) {
        res.writeHead(400).end();
        return;
      }
      const url = new URL(req.url || "/", origin);
      if (url.pathname === "/start") {
        res.writeHead(302, { location: authorization.href }).end();
        return;
      }
      const args = url.searchParams;
      if (
        url.pathname !== "/auth/callback" ||
        claimed ||
        args.get("state") !== state ||
        args.getAll("state").length !== 1
      ) {
        res.writeHead(400).end("Invalid sign-in callback");
        return;
      }
      claimed = true;
      clearTimeout(timeout);
      try {
        const client = args.get("client_id") ?? old?.client;
        if (
          args.has("error") ||
          !client ||
          client === "dynamic_agent_client" ||
          (old && client !== old.client) ||
          args.getAll("client_id").length > 1 ||
          args.getAll("code").length !== 1
        )
          throw new Error(
            "ChatGPT plan sign-in was declined or registration was incomplete",
          );
        const token = await exchange({
          grant_type: "authorization_code",
          client_id: client,
          code: args.get("code")!,
          code_verifier: verifier,
          redirect_uri: redirect,
        });
        if (!token.id_token) throw new Error("Missing ChatGPT identity token");
        const { payload } = await jwtVerify(token.id_token, jwks, {
          issuer,
          audience: client,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "sub", "nonce"],
        });
        if (payload.nonce !== nonce || (old && old.subject !== payload.sub))
          throw new Error("ChatGPT sign-in identity mismatch");
        const grant = {
          client,
          subject: payload.sub!,
          idToken: token.id_token,
          access: token.access_token,
          refresh: token.refresh_token,
          expires: Date.now() + token.expires_in * 1000,
          scopes: granted((token.scope ?? "").split(" ")),
        };
        await writeLease(db, async () => {
          if (readGrant(db)?.client !== old?.client)
            throw new Error("Another sign-in changed the active registration");
          save(db, grant);
        });
        res.end("TaskGraph Missions is authorized. You can close this tab.");
        finish();
      } catch (e) {
        res
          .writeHead(400)
          .end("Sign-in did not complete. Check the runner terminal.");
        fail(e);
      }
    });
    onReady(origin + "/start");
    await result;
  } finally {
    clearTimeout(timeout);
    server.close();
    db.close();
  }
}
if (import.meta.main) {
  try {
    if (process.argv[2] === "login")
      await authorizePlan((url) =>
        console.log(
          "Open this address on the runner host to authorize TaskGraph Missions:\n" +
            url,
        ),
      );
    else if (process.argv[2] === "models") {
      const token = await planAccessToken();
      const res = await fetch(planResource + "/models", {
        headers: { authorization: "Bearer " + token },
        redirect: "error",
      });
      if (!res.ok) throw new Error("Model catalog returned HTTP " + res.status);
      const body = z
        .object({
          models: z.array(
            z.object({ slug: z.string(), visibility: z.string() }),
          ),
        })
        .parse(await res.json());
      console.log(
        body.models
          .filter((m) => m.visibility === "list")
          .map((m) => m.slug)
          .join("\n"),
      );
    } else throw new Error("Use chatgpt login or chatgpt models");
  } catch (e) {
    console.error(e instanceof Error ? e.message : "ChatGPT operation failed");
    process.exitCode = 1;
  }
}
