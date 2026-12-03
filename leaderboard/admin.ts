// Local moderation CLI. Run inside the container, against the same DB_PATH:
//   bun run admin.ts list [--suspect] [--limit N]
//   bun run admin.ts hide <score_id>
//   bun run admin.ts unhide <score_id>
//   bun run admin.ts delete-user-scores <username>   (hides them; rows are kept)
import { openDb } from "./db";

const USAGE = `usage:
  bun run admin.ts list [--suspect] [--limit N]
  bun run admin.ts hide <score_id>
  bun run admin.ts unhide <score_id>
  bun run admin.ts delete-user-scores <username>`;

const [cmd, ...args] = process.argv.slice(2);
const db = openDb(process.env.DB_PATH ?? "leaderboard.db");

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function scoreId(arg: string | undefined): number {
  const id = Number(arg);
  if (!Number.isInteger(id) || id <= 0) fail(USAGE);
  return id;
}

switch (cmd) {
  case "list": {
    const suspectOnly = args.includes("--suspect");
    const li = args.indexOf("--limit");
    const limit = li >= 0 ? Number(args[li + 1]) : 50;
    if (!Number.isInteger(limit) || limit <= 0) fail(USAGE);
    const rows = db.query(`
      SELECT id, username, score, elapsed, suspect, hidden, submitted_at FROM scores
      ${suspectOnly ? "WHERE suspect = 1" : ""}
      ORDER BY score DESC LIMIT ?`).all(limit) as any[];
    console.table(rows.map((r) => ({
      id: r.id,
      username: r.username,
      score: r.score,
      elapsed_s: r.elapsed,
      pts_per_s: r.elapsed ? Math.round(r.score / r.elapsed) : null,
      suspect: r.suspect,
      hidden: r.hidden,
      submitted: new Date(r.submitted_at * 1000).toISOString(),
    })));
    break;
  }
  case "hide":
  case "unhide": {
    const id = scoreId(args[0]);
    const res = db.run("UPDATE scores SET hidden = ? WHERE id = ?", [cmd === "hide" ? 1 : 0, id]);
    if (res.changes === 0) fail(`no score with id ${id}`);
    console.log(`${cmd === "hide" ? "hid" : "unhid"} score ${id}`);
    break;
  }
  case "delete-user-scores": {
    const username = args[0];
    if (!username) fail(USAGE);
    const res = db.run("UPDATE scores SET hidden = 1 WHERE username = ? COLLATE NOCASE", [username]);
    console.log(`hid ${res.changes} score(s) for ${username}`);
    break;
  }
  default:
    fail(USAGE);
}
