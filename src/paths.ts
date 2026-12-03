import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HOME_DIR = homedir();
export const MGIT_HOME = process.env.MGIT_HOME ?? join(HOME_DIR, ".mgit");
export const DB_PATH = join(MGIT_HOME, "mgit.db");
/** per-identity git config fragments, used by `use --local`, rules and `exec` */
export const FRAG_DIR = join(MGIT_HOME, "git");
export const RULES_FILE = join(FRAG_DIR, "rules.gitconfig");
/** public keys for agent / Proton Pass identities (ssh picks the agent key by its .pub) */
export const KEYS_DIR = join(MGIT_HOME, "keys");
/** Proton Pass ssh-agent sockets, one per vault */
export const AGENTS_DIR = join(MGIT_HOME, "agents");
export const LOG_DIR = join(MGIT_HOME, "logs");
export const SSH_INCLUDE = join(MGIT_HOME, "ssh_config");
export const USER_SSH_CONFIG = process.env.MGIT_SSH_CONFIG ?? join(HOME_DIR, ".ssh", "config");
export const GLOBAL_GITCONFIG = process.env.GIT_CONFIG_GLOBAL ?? join(HOME_DIR, ".gitconfig");

for (const d of [FRAG_DIR, KEYS_DIR, AGENTS_DIR, LOG_DIR]) mkdirSync(d, { recursive: true, mode: 0o700 });

/**
 * Unix socket paths are limited to ~104 bytes. Inside MGIT_HOME when that fits, else in a
 * short per-user directory under /tmp named after MGIT_HOME.
 */
export function sockPath(dir: string, name: string): string {
  const p = join(dir, name);
  if (Buffer.byteLength(p) < 100) return p;
  const short = join("/tmp", `mgit-${process.getuid?.() ?? 0}-${Bun.hash(MGIT_HOME).toString(36).slice(0, 8)}`);
  mkdirSync(short, { recursive: true, mode: 0o700 });
  return join(short, name);
}

export const SOCK_PATH = sockPath(MGIT_HOME, "mgit.sock");

export const fragPath = (id: string) => join(FRAG_DIR, `${id}.gitconfig`);
export const pubPath = (id: string) => join(KEYS_DIR, `${id}.pub`);

/** `~/x` → absolute */
export const expand = (p: string) => (p === "~" ? HOME_DIR : p.startsWith("~/") ? join(HOME_DIR, p.slice(2)) : p);
/** absolute → `~/x` for display and for files that should survive a username change */
export const tilde = (p: string) => (p === HOME_DIR ? "~" : p.startsWith(HOME_DIR + "/") ? "~" + p.slice(HOME_DIR.length) : p);
