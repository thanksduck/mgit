import { Database } from "bun:sqlite";
import { DB_PATH } from "./paths";

export type SshSource = "none" | "file" | "pass" | "agent";
export type SignFormat = "none" | "openpgp" | "ssh" | "x509";

export interface Identity {
  /** short slug: `work`, `personal`, `client-acme` */
  id: string;
  /** site the account lives on: github.com, gitlab.com, codeberg.org, git.company.com */
  host: string;
  /** account login on that site (shown, used for gh and checked by `mgit test`) */
  username: string | null;
  git_name: string;
  git_email: string;
  ssh_source: SshSource;
  /** file: private key path · agent: public key path (optional if ssh_pub is set) */
  ssh_key: string | null;
  /** agent: socket of the agent holding the key (1Password, Secretive, …); null = $SSH_AUTH_SOCK */
  ssh_agent: string | null;
  /** pass: Proton Pass vault and SSH-key item title */
  pass_vault: string | null;
  pass_item: string | null;
  /** cached public key line, written to ~/.mgit/keys/<id>.pub */
  ssh_pub: string | null;
  sign_format: SignFormat;
  /** openpgp/x509: key id · ssh: public key path, or empty to reuse the ssh key */
  sign_key: string | null;
  /** gh CLI account to switch to; null = username when the site is a GitHub */
  gh_user: string | null;
  /** extra git config for this identity, JSON object of key → value */
  git_extra: string;
  note: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

/** `scope` is `*` for the global git identity, otherwise a site whose ssh key is pinned */
export interface Active {
  scope: string;
  identity_id: string;
  since: number;
  /** auto-revert time for `use --for`, ms epoch */
  until: number | null;
  /** what to revert to; null = clear */
  previous: string | null;
}

export type RuleKind = "dir" | "remote";

export interface Rule {
  id: number;
  identity_id: string;
  kind: RuleKind;
  pattern: string;
  created_at: number;
}

export interface MgitEvent {
  id: number;
  ts: number;
  identity_id: string | null;
  kind: string;
  msg: string;
}

export const db = new Database(DB_PATH, { create: true, strict: true });
try {
  (await import("node:fs")).chmodSync(DB_PATH, 0o600);
} catch {}
db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;");
db.exec(`
  CREATE TABLE IF NOT EXISTS identities (
    id           TEXT PRIMARY KEY,
    host         TEXT NOT NULL DEFAULT 'github.com',
    username     TEXT,
    git_name     TEXT NOT NULL,
    git_email    TEXT NOT NULL,
    ssh_source   TEXT NOT NULL DEFAULT 'none',
    ssh_key      TEXT,
    ssh_agent    TEXT,
    pass_vault   TEXT,
    pass_item    TEXT,
    ssh_pub      TEXT,
    sign_format  TEXT NOT NULL DEFAULT 'none',
    sign_key     TEXT,
    gh_user      TEXT,
    git_extra    TEXT NOT NULL DEFAULT '{}',
    note         TEXT,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS active (
    scope       TEXT PRIMARY KEY,
    identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE ON UPDATE CASCADE,
    since       INTEGER NOT NULL,
    until       INTEGER,
    previous    TEXT
  );
  CREATE TABLE IF NOT EXISTS rules (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    identity_id TEXT NOT NULL REFERENCES identities(id) ON DELETE CASCADE ON UPDATE CASCADE,
    kind        TEXT NOT NULL,
    pattern     TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    UNIQUE (kind, pattern)
  );
  CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          INTEGER NOT NULL,
    identity_id TEXT,
    kind        TEXT NOT NULL,
    msg         TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

type Val = string | number | null;

// ── identities ──────────────────────────────────────────────────────────────

export const listIdentities = () => db.query<Identity, []>("SELECT * FROM identities ORDER BY id").all();
export const getIdentity = (id: string) => db.query<Identity, [string]>("SELECT * FROM identities WHERE id = ?").get(id);

export type IdentityFields = Omit<Identity, "created_at" | "updated_at" | "last_used_at">;

export function insertIdentity(i: IdentityFields): Identity {
  const row: Record<string, Val> = { ...i, created_at: Date.now(), updated_at: Date.now() };
  const keys = Object.keys(row);
  db.query(`INSERT INTO identities (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row));
  return getIdentity(i.id)!;
}

export function updateIdentity(id: string, patch: Partial<Identity>) {
  const row: Record<string, Val> = { ...patch, updated_at: Date.now() } as Record<string, Val>;
  const keys = Object.keys(row);
  db.query(`UPDATE identities SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).run(...Object.values(row), id);
}

export const touchIdentity = (id: string) => db.query("UPDATE identities SET last_used_at = ? WHERE id = ?").run(Date.now(), id);
export const deleteIdentity = (id: string) => db.query("DELETE FROM identities WHERE id = ?").run(id);

// ── active ──────────────────────────────────────────────────────────────────

export const listActive = () => db.query<Active, []>("SELECT * FROM active ORDER BY scope").all();
export const getActive = (scope: string) => db.query<Active, [string]>("SELECT * FROM active WHERE scope = ?").get(scope);

export function setActive(scope: string, identityId: string, until: number | null, previous: string | null) {
  db.query(
    `INSERT INTO active (scope, identity_id, since, until, previous) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(scope) DO UPDATE SET identity_id = excluded.identity_id, since = excluded.since,
       until = excluded.until, previous = excluded.previous`,
  ).run(scope, identityId, Date.now(), until, previous);
}

export const clearActive = (scope: string) => db.query("DELETE FROM active WHERE scope = ?").run(scope);

// ── rules ───────────────────────────────────────────────────────────────────

export const listRules = () => db.query<Rule, []>("SELECT * FROM rules ORDER BY id").all();

export function insertRule(identityId: string, kind: RuleKind, pattern: string): Rule {
  const res = db.query("INSERT INTO rules (identity_id, kind, pattern, created_at) VALUES (?, ?, ?, ?)").run(identityId, kind, pattern, Date.now());
  return db.query<Rule, [number]>("SELECT * FROM rules WHERE id = ?").get(Number(res.lastInsertRowid))!;
}

export const deleteRule = (id: number) => db.query("DELETE FROM rules WHERE id = ?").run(id).changes > 0;

// ── events ──────────────────────────────────────────────────────────────────

export function addEvent(identityId: string | null, kind: string, msg: string) {
  db.query("INSERT INTO events (ts, identity_id, kind, msg) VALUES (?, ?, ?, ?)").run(Date.now(), identityId, kind, msg);
  db.query("DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT 1000)").run();
}

export const listEvents = (limit = 30, identityId?: string) =>
  identityId
    ? db.query<MgitEvent, [string, number]>("SELECT * FROM events WHERE identity_id = ? ORDER BY id DESC LIMIT ?").all(identityId, limit)
    : db.query<MgitEvent, [number]>("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit);

// ── meta ────────────────────────────────────────────────────────────────────

export const getMeta = (key: string) => db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;

export const setMeta = (key: string, value: string) =>
  db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

/** Consistent single-file copy of the database, safe to take while the daemon writes. */
export function snapshotTo(path: string) {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.query("VACUUM INTO ?").run(path);
}
