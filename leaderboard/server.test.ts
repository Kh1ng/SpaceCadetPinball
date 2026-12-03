import { test, expect, beforeEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { openDb } from "./db";

const dir = mkdtempSync(join(tmpdir(), "leaderboard-test-"));
process.env.DB_PATH = join(dir, "server.db");
process.env.JWT_SECRET = "test-jwt-secret";
delete process.env.ALLOW_LEGACY_HMAC;
delete process.env.SCORE_CHECK_MODE;

const { app, db, config } = await import("./server");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
  db.run("DELETE FROM scores");
  db.run("DELETE FROM sessions");
  config.checkMode = "log";
});

const tokens: Record<string, string> = {};
async function token(username: string): Promise<string> {
  if (tokens[username]) return tokens[username];
  const res = await app.request("/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password: "password1" }),
  });
  expect(res.status).toBe(201);
  return (tokens[username] = (await res.json()).token);
}

async function post(path: string, username: string, body?: object) {
  return app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await token(username)}` },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function startSession(username: string, agoSec = 0): Promise<string> {
  const res = await post("/session", username);
  expect(res.status).toBe(201);
  const { session_id } = await res.json();
  expect(typeof session_id).toBe("string");
  if (agoSec) db.run("UPDATE sessions SET started_at = started_at - ? WHERE id = ?", [agoSec, session_id]);
  return session_id;
}

const lastScore = () => db.query("SELECT * FROM scores ORDER BY id DESC LIMIT 1").get() as any;

test("POST /session requires a JWT", async () => {
  const res = await app.request("/session", { method: "POST" });
  expect(res.status).toBe(401);
});

test("session create + plausible score is stored clean", async () => {
  const sid = await startSession("alice", 300);
  const row = db.query("SELECT * FROM sessions WHERE id = ?").get(sid) as any;
  expect(row.username).toBe("alice");
  expect(row.used).toBe(0);

  const res = await post("/scores", "alice", { score: 1_500_000, session_id: sid });
  expect(res.status).toBe(201);
  const s = lastScore();
  expect(s.username).toBe("alice");
  expect(s.score).toBe(1_500_000);
  expect(s.elapsed).toBe(300);
  expect(s.suspect).toBe(0);
  expect(s.hidden).toBe(0);
});

test("session reuse is rejected", async () => {
  const sid = await startSession("alice", 300);
  expect((await post("/scores", "alice", { score: 1000, session_id: sid })).status).toBe(201);
  expect((await post("/scores", "alice", { score: 2000, session_id: sid })).status).toBe(409);
  expect((db.query("SELECT COUNT(*) AS n FROM scores").get() as any).n).toBe(1);
});

test("another user's session is rejected", async () => {
  const sid = await startSession("alice", 300);
  expect((await post("/scores", "bob", { score: 1000, session_id: sid })).status).toBe(403);
  // and it was not consumed
  expect((await post("/scores", "alice", { score: 1000, session_id: sid })).status).toBe(201);
});

test("unknown session is rejected", async () => {
  expect((await post("/scores", "alice", { score: 1000, session_id: "nope" })).status).toBe(404);
});

test("expired session (>6h) is rejected", async () => {
  const sid = await startSession("alice", 6 * 60 * 60 + 1);
  expect((await post("/scores", "alice", { score: 1000, session_id: sid })).status).toBe(410);
  expect(lastScore()).toBeNull();
});

test("log mode: implausible score is stored as suspect", async () => {
  const sid = await startSession("alice", 60); // limit = 20000*60 + 1M = 2.2M
  const res = await post("/scores", "alice", { score: 50_000_000, session_id: sid });
  expect(res.status).toBe(201);
  const s = lastScore();
  expect(s.score).toBe(50_000_000);
  expect(s.elapsed).toBe(60);
  expect(s.suspect).toBe(1);
});

test("log mode: nonzero score under the minimum elapsed is suspect", async () => {
  const sid = await startSession("alice");
  expect((await post("/scores", "alice", { score: 5000, session_id: sid })).status).toBe(201);
  expect(lastScore().suspect).toBe(1);
});

test("enforce mode: implausible score is rejected, plausible accepted", async () => {
  config.checkMode = "enforce";
  const bad = await startSession("alice", 60);
  expect((await post("/scores", "alice", { score: 50_000_000, session_id: bad })).status).toBe(422);
  expect(lastScore()).toBeNull();

  const quick = await startSession("alice", 5);
  expect((await post("/scores", "alice", { score: 5000, session_id: quick })).status).toBe(422);

  const good = await startSession("alice", 60);
  expect((await post("/scores", "alice", { score: 2_000_000, session_id: good })).status).toBe(201);
  expect(lastScore().suspect).toBe(0);
});

test("legacy HMAC body is rejected by default", async () => {
  expect(config.allowLegacyHmac).toBe(false);
  const res = await post("/scores", "alice", {
    score: 1000, timestamp: Math.floor(Date.now() / 1000), hmac: "00".repeat(32),
  });
  expect(res.status).toBe(400);
  expect(lastScore()).toBeNull();
});

test("GET /scores excludes hidden rows and keeps the response shape", async () => {
  const now = Math.floor(Date.now() / 1000);
  db.run("INSERT INTO scores (username, score, submitted_at) VALUES ('alice', 100, ?)", [now]);
  db.run("INSERT INTO scores (username, score, submitted_at, hidden) VALUES ('mallory', 999999999, ?, 1)", [now]);
  const res = await app.request("/scores");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual([{ username: "alice", score: 100, submitted_at: now }]);
});

test("old-schema DB migrates without losing rows", () => {
  const path = join(dir, "old.db");
  const old = new Database(path);
  old.run(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
           password TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  old.run(`CREATE TABLE scores (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL,
           score INTEGER NOT NULL, submitted_at INTEGER NOT NULL)`);
  old.run(`CREATE INDEX idx_scores_score ON scores(score DESC)`);
  old.run("INSERT INTO users (username, password, created_at) VALUES ('alice', 'hash', 1700000000)");
  old.run("INSERT INTO scores (username, score, submitted_at) VALUES ('alice', 123456, 1700000001)");
  old.run("INSERT INTO scores (username, score, submitted_at) VALUES ('bob', 654321, 1700000002)");
  old.close();

  // Run the migration twice to prove it is idempotent
  openDb(path).close();
  const m = openDb(path);
  expect(m.query("SELECT * FROM users").all()).toEqual([
    { id: 1, username: "alice", password: "hash", created_at: 1700000000 },
  ]);
  expect(m.query("SELECT * FROM scores ORDER BY id").all()).toEqual([
    { id: 1, username: "alice", score: 123456, submitted_at: 1700000001, elapsed: null, suspect: 0, hidden: 0 },
    { id: 2, username: "bob",   score: 654321, submitted_at: 1700000002, elapsed: null, suspect: 0, hidden: 0 },
  ]);
  expect(m.query("SELECT name FROM sqlite_master WHERE name = 'sessions'").get()).toEqual({ name: "sessions" });
  m.close();
});

test("admin CLI hides and unhides scores", () => {
  const path = join(dir, "admin.db");
  const a = openDb(path);
  a.run("INSERT INTO scores (username, score, submitted_at) VALUES ('mallory', 1, 1), ('Mallory', 2, 2), ('alice', 3, 3)");
  a.close();
  const run = (...args: string[]) =>
    Bun.spawnSync(["bun", "run", join(import.meta.dir, "admin.ts"), ...args], { env: { ...process.env, DB_PATH: path } });

  expect(run("delete-user-scores", "mallory").stdout.toString()).toContain("hid 2 score(s)");
  expect(run("unhide", "1").exitCode).toBe(0);
  expect(run("hide", "3").exitCode).toBe(0);
  expect(run("hide", "999").exitCode).toBe(1);
  expect(run("list", "--limit", "2").exitCode).toBe(0);

  const b = new Database(path);
  expect(b.query("SELECT id, hidden FROM scores ORDER BY id").all()).toEqual([
    { id: 1, hidden: 0 }, { id: 2, hidden: 1 }, { id: 3, hidden: 1 },
  ]);
  b.close();
});
