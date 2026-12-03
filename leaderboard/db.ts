import { Database } from "bun:sqlite";

// Opens the leaderboard DB and brings the schema up to date.
// Migrations are additive only: existing rows are never dropped or rewritten.
export function openDb(path: string): Database {
  const db = new Database(path);

  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      username  TEXT    NOT NULL UNIQUE COLLATE NOCASE,
      password  TEXT    NOT NULL,
      created_at INTEGER NOT NULL
    )
  `);
  db.run(`
    CREATE TABLE IF NOT EXISTS scores (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      username  TEXT    NOT NULL,
      score     INTEGER NOT NULL,
      submitted_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_scores_score ON scores(score DESC)`);

  // Game sessions: one per game, consumed by the score submitted at its end
  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id         TEXT    PRIMARY KEY,
      username   TEXT    NOT NULL,
      started_at INTEGER NOT NULL,
      used       INTEGER NOT NULL DEFAULT 0
    )
  `);

  // New columns on scores. Old rows get elapsed=NULL, suspect=0, hidden=0.
  addColumn(db, "scores", "elapsed", "INTEGER");
  addColumn(db, "scores", "suspect", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "scores", "hidden",  "INTEGER NOT NULL DEFAULT 0");

  return db;
}

function addColumn(db: Database, table: string, column: string, decl: string) {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column))
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}
