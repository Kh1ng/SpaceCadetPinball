import { Hono } from "hono";
import { cors } from "hono/cors";
import { createHmac, randomBytes } from "crypto";
import { openDb } from "./db";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET env var is required");

const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN ?? "https://pinball.coltonspurgin.tech";

// Score plausibility. Exported so tests can flip modes without reloading.
export const config = {
  // log: implausible scores are stored with suspect=1. enforce: they are rejected.
  checkMode:       process.env.SCORE_CHECK_MODE === "enforce" ? "enforce" : "log",
  maxPointsPerSec: Number(process.env.MAX_POINTS_PER_SEC ?? 20000),
  scoreGrace:      Number(process.env.SCORE_GRACE ?? 1_000_000),
  minElapsedSec:   Number(process.env.MIN_ELAPSED_SEC ?? 10),
  sessionTtlSec:   6 * 60 * 60,
  // Transition only: accept the old {score,timestamp,hmac} body, stored as suspect=1.
  allowLegacyHmac: process.env.ALLOW_LEGACY_HMAC === "1",
};

for (const k of ["maxPointsPerSec", "scoreGrace", "minElapsedSec"] as const)
  if (!Number.isFinite(config[k]) || config[k] < 0) throw new Error(`invalid ${k}`);

const SECRET = process.env.LEADERBOARD_SECRET;
if (config.allowLegacyHmac && !SECRET)
  throw new Error("ALLOW_LEGACY_HMAC=1 requires LEADERBOARD_SECRET");

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
export const db = openDb(process.env.DB_PATH ?? "leaderboard.db");

const findUser     = db.prepare("SELECT * FROM users WHERE username = ?");
const insertUser   = db.prepare("INSERT INTO users (username, password, created_at) VALUES (?, ?, ?)");
const insertScore  = db.prepare("INSERT INTO scores (username, score, submitted_at, elapsed, suspect) VALUES (?, ?, ?, ?, ?)");
const topScores    = db.prepare("SELECT username, score, submitted_at FROM scores WHERE hidden = 0 ORDER BY score DESC LIMIT 25");
const insertSession = db.prepare("INSERT INTO sessions (id, username, started_at) VALUES (?, ?, ?)");
const pruneSessions = db.prepare("DELETE FROM sessions WHERE started_at < ?");
const findSession   = db.prepare("SELECT * FROM sessions WHERE id = ?");
const useSession    = db.prepare("UPDATE sessions SET used = 1 WHERE id = ? AND used = 0");

// ---------------------------------------------------------------------------
// Auth helpers — simple JWT (header.payload.sig, all base64url, HMAC-SHA256)
// ---------------------------------------------------------------------------
function b64url(s: string) {
  return Buffer.from(s).toString("base64url");
}

function signJwt(payload: object): string {
  const header  = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body    = b64url(JSON.stringify(payload));
  const sig     = createHmac("sha256", JWT_SECRET!).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyJwt(token: string): { username: string; exp: number } | null {
  try {
    const [header, body, sig] = token.split(".");
    const expected = createHmac("sha256", JWT_SECRET!).update(`${header}.${body}`).digest("base64url");
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (payload.exp < Date.now() / 1000) return null;
    return payload;
  } catch { return null; }
}

function bearerUser(auth: string) {
  return verifyJwt(auth.startsWith("Bearer ") ? auth.slice(7) : "");
}

// Legacy (ALLOW_LEGACY_HMAC=1 only): the secret ships in the client, so this proves nothing.
function verifyHmac(username: string, score: number, timestamp: number, sig: string): boolean {
  if (!SECRET) return false;
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = createHmac("sha256", SECRET!)
    .update(`${username}|${score}|${timestamp}`)
    .digest("hex");
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
export const app = new Hono();

app.use("/*", cors({ origin: ALLOWED_ORIGIN }));

// POST /register
app.post("/register", async (c) => {
  const origin = c.req.header("origin") ?? "";
  if (origin && origin !== ALLOWED_ORIGIN) return c.json({ error: "forbidden" }, 403);

  const { username, password } = await c.req.json().catch(() => ({})) as any;
  if (typeof username !== "string" || typeof password !== "string")
    return c.json({ error: "missing fields" }, 400);
  if (!/^[a-zA-Z0-9_-]{2,20}$/.test(username))
    return c.json({ error: "username must be 2-20 chars, letters/numbers/_ only" }, 400);
  if (password.length < 4)
    return c.json({ error: "password must be at least 4 characters" }, 400);

  const existing = findUser.get(username);
  if (existing) return c.json({ error: "username taken" }, 409);

  const hash = await Bun.password.hash(password);
  insertUser.run(username, hash, Math.floor(Date.now() / 1000));

  const token = signJwt({ username, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 });
  return c.json({ token, username }, 201);
});

// POST /login
app.post("/login", async (c) => {
  const origin = c.req.header("origin") ?? "";
  if (origin && origin !== ALLOWED_ORIGIN) return c.json({ error: "forbidden" }, 403);

  const { username, password } = await c.req.json().catch(() => ({})) as any;
  if (typeof username !== "string" || typeof password !== "string")
    return c.json({ error: "missing fields" }, 400);

  const user = findUser.get(username) as any;
  if (!user) return c.json({ error: "invalid username or password" }, 401);

  const valid = await Bun.password.verify(password, user.password);
  if (!valid) return c.json({ error: "invalid username or password" }, 401);

  const token = signJwt({ username, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 });
  return c.json({ token, username });
});

// GET /scores
app.get("/scores", (c) => {
  return c.json(topScores.all());
});

// POST /session — call when a game starts; the id is spent by that game's score
app.post("/session", (c) => {
  const origin = c.req.header("origin") ?? "";
  if (origin && origin !== ALLOWED_ORIGIN) return c.json({ error: "forbidden" }, 403);

  const user = bearerUser(c.req.header("authorization") ?? "");
  if (!user) return c.json({ error: "unauthorized" }, 401);

  const now = Math.floor(Date.now() / 1000);
  pruneSessions.run(now - 24 * 60 * 60);
  const sessionId = randomBytes(24).toString("base64url");
  insertSession.run(sessionId, user.username, now);
  return c.json({ session_id: sessionId }, 201);
});

// POST /scores
app.post("/scores", async (c) => {
  const origin = c.req.header("origin") ?? "";
  if (origin && origin !== ALLOWED_ORIGIN) return c.json({ error: "forbidden" }, 403);

  // Verify JWT
  const user = bearerUser(c.req.header("authorization") ?? "");
  if (!user) return c.json({ error: "unauthorized" }, 401);

  const { score, session_id, timestamp, hmac } = await c.req.json().catch(() => ({})) as any;
  if (typeof score !== "number")
    return c.json({ error: "missing fields" }, 400);
  if (!Number.isInteger(score) || score < 0 || score > 2_000_000_000)
    return c.json({ error: "invalid score" }, 400);

  const now = Math.floor(Date.now() / 1000);

  // Old client path, off by default. Stored suspect=1 so it can be reviewed.
  if (session_id === undefined && hmac !== undefined) {
    if (!config.allowLegacyHmac) return c.json({ error: "session required" }, 400);
    if (typeof timestamp !== "number" || typeof hmac !== "string")
      return c.json({ error: "missing fields" }, 400);
    if (!verifyHmac(user.username, score, timestamp, hmac))
      return c.json({ error: "invalid signature" }, 403);
    insertScore.run(user.username, score, now, null, 1);
    console.log(`legacy score accepted as suspect: user=${user.username} score=${score}`);
    return c.json({ ok: true }, 201);
  }

  if (typeof session_id !== "string") return c.json({ error: "missing fields" }, 400);

  // Session checks are enforced in every mode
  const session = findSession.get(session_id) as any;
  if (!session) return c.json({ error: "unknown session" }, 404);
  if (session.username.toLowerCase() !== user.username.toLowerCase())
    return c.json({ error: "session belongs to another user" }, 403);
  if (now - session.started_at > config.sessionTtlSec)
    return c.json({ error: "session expired" }, 410);
  if (useSession.run(session_id).changes !== 1)
    return c.json({ error: "session already used" }, 409);

  // Plausibility: a game can't score faster than maxPointsPerSec (plus grace)
  const elapsed = now - session.started_at;
  const plausible =
    score === 0 ||
    (elapsed >= config.minElapsedSec &&
     score <= config.maxPointsPerSec * elapsed + config.scoreGrace);
  if (!plausible) {
    console.log(`implausible score (${config.checkMode}): user=${user.username} score=${score} elapsed=${elapsed}s`);
    if (config.checkMode === "enforce") return c.json({ error: "implausible score" }, 422);
  }

  insertScore.run(user.username, score, now, elapsed, plausible ? 0 : 1);
  return c.json({ ok: true }, 201);
});

export default {
  port: Number(process.env.PORT ?? 3456),
  fetch: app.fetch,
};
