import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Identity } from "./db";
import { expand, pubPath, SSH_INCLUDE, tilde, USER_SSH_CONFIG } from "./paths";
import { run, runSync } from "./proc";

/** ~/.mgit/agents/<vault>.sock for Proton Pass identities; the configured agent for agent identities */
export type AgentResolver = (i: Identity) => string | null;

/** The file ssh is told to use: the private key, or a .pub that selects one key out of an agent. */
export function identityFile(i: Identity): string | null {
  if (i.ssh_source === "file") return i.ssh_key ? expand(i.ssh_key) : null;
  if (i.ssh_source === "pass" || i.ssh_source === "agent") return i.ssh_pub ? pubPath(i.id) : i.ssh_key ? expand(i.ssh_key) : null;
  return null;
}

const shq = (s: string) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * Tag our own ssh invocations carry. The pinned `<site>` blocks in ~/.mgit/ssh_config are
 * `Match … !tagged mgit`, so a repo/exec identity's `-i` key isn't joined by the globally pinned
 * one. Without that, ssh offers the pinned key first (agent-held keys go before files) and the push
 * authenticates as the global account ("Repository not found").
 */
export const SSH_TAG = "mgit";

let tagSupport: boolean | undefined;
/** `Tag` / `Match tagged` arrived in OpenSSH 9.4; older ssh rejects both. */
export function sshSupportsTag(): boolean {
  if (tagSupport === undefined) {
    const r = runSync(["ssh", "-V"]);
    const m = `${r.out} ${r.err}`.match(/OpenSSH_(\d+)\.(\d+)/);
    tagSupport = !!m && (Number(m[1]) > 9 || (Number(m[1]) === 9 && Number(m[2]) >= 4));
  }
  return tagSupport;
}

/** ssh options pinning one key, as an argv tail (no `ssh` itself). */
export function sshOptions(i: Identity, agent: AgentResolver, tagged = sshSupportsTag()): string[] {
  const file = identityFile(i);
  if (!file) return [];
  const opts = [...(tagged ? ["-o", `Tag=${SSH_TAG}`] : []), "-o", "IdentitiesOnly=yes", "-i", file];
  const sock = agent(i);
  if (sock) opts.push("-o", `IdentityAgent=${sock}`);
  return opts;
}

/** For core.sshCommand / GIT_SSH_COMMAND. */
export function sshCommand(i: Identity, agent: AgentResolver, tagged = sshSupportsTag()): string | null {
  // git runs this through sh, so ~ expands; keeps the config readable
  const o = sshOptions(i, agent, tagged).map((x) => (x.startsWith("/") ? tilde(x) : x.replace(/^(IdentityAgent=)(.*)$/, (_, a, b) => a + tilde(b))));
  return o.length ? ["ssh", ...o.map(shq)].join(" ") : null;
}

export const aliasHost = (i: Identity) => `${i.host}-${i.id}`;

/** Text of ~/.mgit/ssh_config: one pinned block per site, plus a `<site>-<id>` alias for every identity. */
export function renderSshInclude(ids: Identity[], pinned: Map<string, Identity>, agent: AgentResolver, tagged = sshSupportsTag()): string {
  const block = (host: string, i: Identity, alias: boolean) => {
    const file = identityFile(i)!;
    const sock = agent(i);
    // the pinned key steps aside when an mgit-tagged ssh (core.sshCommand, exec, env) names its own
    const lines = [!alias && tagged ? `Match originalhost ${host} !tagged ${SSH_TAG}` : `Host ${host}`];
    if (alias) lines.push(`  HostName ${i.host}`, `  HostKeyAlias ${i.host}`, `  User git`);
    lines.push(`  IdentityFile ${tilde(file)}`, `  IdentitiesOnly yes`);
    if (sock) lines.push(`  IdentityAgent ${tilde(sock)}`);
    return lines.join("\n");
  };
  let s = `# Managed by mgit — regenerated on every switch. Change identities with \`mgit\`, not here.
# Included from the top of ${tilde(USER_SSH_CONFIG)}, so these settings win over later Host blocks.
`;
  const withKey = ids.filter((i) => identityFile(i));
  if (pinned.size) {
    s += `\n# ── active identity per site (mgit use) ──\n`;
    for (const [site, i] of pinned) if (identityFile(i)) s += `# ${i.id}${i.username ? ` (${i.username})` : ""}\n${block(site, i, false)}\n\n`;
  }
  if (withKey.length) {
    s += `\n# ── per-identity aliases: git clone git@<site>-<id>:owner/repo.git ──\n`;
    for (const i of withKey) s += `${block(aliasHost(i), i, true)}\n\n`;
  }
  return s.replace(/\n+$/, "\n");
}

const INCLUDE_MARK = "# mgit: identity switching (keep this line first)";

export function includeLine() {
  return `Include ${tilde(SSH_INCLUDE)}`;
}

export function hasSshInclude(): boolean {
  if (!existsSync(USER_SSH_CONFIG)) return false;
  const firstReal = readFileSync(USER_SSH_CONFIG, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  return firstReal === includeLine();
}

/** Puts `Include ~/.mgit/ssh_config` at the very top of ~/.ssh/config (before any Host). */
export function ensureSshInclude(): { changed: boolean; backup: string | null } {
  if (hasSshInclude()) return { changed: false, backup: null };
  const text = existsSync(USER_SSH_CONFIG) ? readFileSync(USER_SSH_CONFIG, "utf8") : "";
  const rest = text
    .split("\n")
    .filter((l) => l.trim() !== includeLine() && l.trim() !== INCLUDE_MARK)
    .join("\n");
  let backup: string | null = null;
  if (text) {
    backup = `${USER_SSH_CONFIG}.mgit-backup`;
    if (!existsSync(backup)) copyFileSync(USER_SSH_CONFIG, backup);
  }
  writeFileSync(USER_SSH_CONFIG, `${INCLUDE_MARK}\n${includeLine()}\n\n${rest.replace(/^\n+/, "")}`, { mode: 0o600 });
  return { changed: true, backup };
}

export function removeSshInclude(): boolean {
  if (!existsSync(USER_SSH_CONFIG)) return false;
  const text = readFileSync(USER_SSH_CONFIG, "utf8");
  const next = text
    .split("\n")
    .filter((l) => l.trim() !== includeLine() && l.trim() !== INCLUDE_MARK)
    .join("\n")
    .replace(/^\n+/, "");
  if (next === text) return false;
  writeFileSync(USER_SSH_CONFIG, next, { mode: 0o600 });
  return true;
}

/** `Host` blocks in ~/.ssh/config that also set an IdentityFile for `site` (they add keys after ours). */
export function conflictingBlocks(site: string): string[] {
  if (!existsSync(USER_SSH_CONFIG)) return [];
  const found: string[] = [];
  let current: string | null = null;
  for (const raw of readFileSync(USER_SSH_CONFIG, "utf8").split("\n")) {
    const line = raw.trim();
    const m = line.match(/^(Host|Match)\s+(.+)$/i);
    if (m) {
      current = m[1]!.toLowerCase() === "host" && m[2]!.split(/\s+/).includes(site) ? m[2]! : null;
      continue;
    }
    const idf = line.match(/^IdentityFile\s+(.+)$/i);
    if (current && idf) found.push(`Host ${current} → IdentityFile ${idf[1]}`);
  }
  return found;
}

const DISABLED = "# mgit-disabled: ";

/** Comments out IdentityFile lines in `Host <site>` blocks (backup kept). `restore` undoes it. */
export function toggleConflicts(sites: string[], restore = false): number {
  if (!existsSync(USER_SSH_CONFIG)) return 0;
  const text = readFileSync(USER_SSH_CONFIG, "utf8");
  let current = false;
  let n = 0;
  const lines = text.split("\n").map((raw) => {
    const line = raw.trim();
    const m = line.match(/^(Host|Match)\s+(.+)$/i);
    if (m) {
      current = m[1]!.toLowerCase() === "host" && m[2]!.split(/\s+/).some((h) => sites.includes(h));
      return raw;
    }
    if (restore && raw.trimStart().startsWith(DISABLED)) {
      n++;
      return raw.replace(DISABLED, "");
    }
    if (!restore && current && /^IdentityFile\s+/i.test(line)) {
      n++;
      return raw.replace(/^(\s*)/, `$1${DISABLED}`);
    }
    return raw;
  });
  if (!n) return 0;
  const backup = `${USER_SSH_CONFIG}.mgit-backup`;
  if (!existsSync(backup)) copyFileSync(USER_SSH_CONFIG, backup);
  writeFileSync(USER_SSH_CONFIG, lines.join("\n"), { mode: 0o600 });
  return n;
}

/** Public key line for a private key file: its .pub, else derived (only works without a passphrase). */
export async function pubFromKeyFile(path: string): Promise<string | null> {
  const p = expand(path);
  if (p.endsWith(".pub")) return existsSync(p) ? readFileSync(p, "utf8").trim() : null;
  if (existsSync(`${p}.pub`)) return readFileSync(`${p}.pub`, "utf8").trim();
  const r = await run(["ssh-keygen", "-y", "-P", "", "-f", p]);
  return r.ok ? r.out : null;
}

export async function fingerprint(pub: string): Promise<string | null> {
  const r = await run(["ssh-keygen", "-l", "-f", "-"], { stdin: pub + "\n" });
  return r.ok ? (r.out.split(/\s+/)[1] ?? null) : null;
}

/** Public keys held by an agent socket; null if the agent is unreachable. */
export async function agentKeys(sock: string | null): Promise<string[] | null> {
  const r = await run(["ssh-add", "-L"], { env: sock ? { SSH_AUTH_SOCK: expand(sock) } : {}, timeoutMs: 5000 });
  if (r.code === 1) return []; // agent up, no identities
  return r.ok ? r.out.split("\n").filter(Boolean) : null;
}

const keyBody = (pub: string) => pub.trim().split(/\s+/).slice(0, 2).join(" ");
export const samePub = (a: string, b: string) => keyBody(a) === keyBody(b);

const GREETINGS = [
  /Hi ([\w.-]+)! You've successfully authenticated/i, // GitHub
  /Welcome to GitLab, @([\w.-]+)!/i,
  /Hi there,? ([\w.-]+)!/i, // Gitea / Forgejo / Codeberg
  /logged in as ([\w.-]+)/i, // Bitbucket
  /authenticated as ([\w.-]+)/i,
];

export interface SshTest {
  ok: boolean;
  user: string | null;
  output: string;
}

/**
 * `ssh -T git@<site>` with only this identity's key; reads the account name from the greeting.
 * Runs with `-F /dev/null` (plus the HostName/Port/proxy ssh -G resolves) so an IdentityFile from
 * another Host block can't answer instead and report the wrong account.
 */
export async function sshTest(i: Identity, agent: AgentResolver): Promise<SshTest> {
  const g = await run(["ssh", "-G", i.host]);
  const conf = new Map<string, string>();
  for (const l of g.out.split("\n")) {
    const k = l.indexOf(" ");
    if (k > 0 && !conf.has(l.slice(0, k))) conf.set(l.slice(0, k), l.slice(k + 1));
  }
  const routing: string[] = [];
  if (conf.get("hostname")) routing.push("-o", `HostName=${conf.get("hostname")}`);
  if (conf.get("port")) routing.push("-o", `Port=${conf.get("port")}`);
  if (conf.get("proxycommand") && conf.get("proxycommand") !== "none") routing.push("-o", `ProxyCommand=${conf.get("proxycommand")}`);
  if (conf.get("proxyjump") && conf.get("proxyjump") !== "none") routing.push("-o", `ProxyJump=${conf.get("proxyjump")}`);
  routing.push("-o", `HostKeyAlias=${i.host}`);
  const r = await run(
    ["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "StrictHostKeyChecking=accept-new", ...routing, ...sshOptions(i, agent), `git@${i.host}`],
    { timeoutMs: 20_000 },
  );
  const output = [r.out, r.err].filter(Boolean).join("\n").split("\n").filter((l) => !/^Warning: Permanently added/.test(l)).join("\n");
  for (const re of GREETINGS) {
    const m = output.match(re);
    if (m) return { ok: true, user: m[1]!, output };
  }
  return { ok: false, user: null, output: output || `ssh exited ${r.code}` };
}

/** First IdentityFile ssh would use for a site today, according to `ssh -G`. */
export async function currentKeyFor(site: string): Promise<string | null> {
  const r = await run(["ssh", "-G", site]);
  if (!r.ok) return null;
  for (const l of r.out.split("\n")) {
    const m = l.match(/^identityfile (.+)$/);
    if (m && existsSync(expand(m[1]!))) return tilde(expand(m[1]!));
  }
  return null;
}
