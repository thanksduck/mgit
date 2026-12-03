import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { FRAG_DIR, GLOBAL_GITCONFIG, RULES_FILE, tilde } from "./paths";
import { run, runSync } from "./proc";

export type Scope = "global" | "local";

export async function gitGet(key: string, scope?: Scope, cwd?: string): Promise<string | null> {
  const r = await run(["git", "config", ...(scope ? [`--${scope}`] : []), "--get", key], { cwd });
  return r.ok ? r.out : null;
}

export async function gitSet(key: string, value: string, scope: Scope, cwd?: string) {
  const r = await run(["git", "config", `--${scope}`, key, value], { cwd });
  if (!r.ok) throw new Error(`git config --${scope} ${key}: ${r.err}`);
}

export async function gitUnset(key: string, scope: Scope, cwd?: string) {
  // exit 5 = key was not set, which is fine
  const r = await run(["git", "config", `--${scope}`, "--unset-all", key], { cwd });
  if (!r.ok && r.code !== 5) throw new Error(`git config --${scope} --unset-all ${key}: ${r.err}`);
}

export interface GlobalUser {
  name: string | null;
  email: string | null;
  signingkey: string | null;
  format: string | null;
  gpgsign: boolean;
}

export async function globalUser(): Promise<GlobalUser> {
  const [name, email, signingkey, format, gpgsign] = await Promise.all(
    ["user.name", "user.email", "user.signingkey", "gpg.format", "commit.gpgsign"].map((k) => gitGet(k, "global")),
  );
  return { name: name!, email: email!, signingkey: signingkey!, format: format!, gpgsign: gpgsign === "true" };
}

// ── config file fragments ───────────────────────────────────────────────────

const q = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;

/** Renders `{ "user.name": "x", "url.git@a:.insteadOf": "b" }` as git config text. */
export function renderConfig(entries: [string, string][], header: string): string {
  const groups = new Map<string, [string, string][]>();
  for (const [key, value] of entries) {
    const first = key.indexOf(".");
    const last = key.lastIndexOf(".");
    if (first < 1 || last === key.length - 1) throw new Error(`git config key "${key}" needs a section, like core.editor`);
    const section = key.slice(0, first);
    const sub = first === last ? null : key.slice(first + 1, last);
    const head = sub === null ? `[${section}]` : `[${section} ${q(sub)}]`;
    if (!groups.has(head)) groups.set(head, []);
    groups.get(head)!.push([key.slice(last + 1), value]);
  }
  let s = `${header}\n`;
  for (const [head, kv] of groups) s += `${head}\n${kv.map(([k, v]) => `\t${k} = ${q(v)}`).join("\n")}\n`;
  return s;
}

export function writeIfChanged(path: string, content: string, mode = 0o600): boolean {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
  writeFileSync(path, content, { mode });
  return true;
}

// ── ~/.gitconfig managed block (keeps rules last so they win) ──────────────

const BLOCK_START = "# >>> mgit >>>";
const BLOCK_END = "# <<< mgit <<<";

function blockText() {
  return `${BLOCK_START} identity rules from \`mgit rule\`; mgit keeps this block last so the rules win\n[include]\n\tpath = ${tilde(RULES_FILE)}\n${BLOCK_END}\n`;
}

function stripBlock(text: string): string {
  const re = new RegExp(`\\n?${BLOCK_START}[\\s\\S]*?${BLOCK_END}\\n?`, "g");
  return text.replace(re, "\n").replace(/\n{3,}/g, "\n\n");
}

/** Adds (or moves to the end, or removes) the include of the rules file in ~/.gitconfig. */
export function ensureGitBlock(enabled: boolean): boolean {
  const text = existsSync(GLOBAL_GITCONFIG) ? readFileSync(GLOBAL_GITCONFIG, "utf8") : "";
  let next = stripBlock(text).replace(/\s*$/, "\n");
  if (next === "\n") next = "";
  if (enabled) next += (next ? "\n" : "") + blockText();
  if (next === text) return false;
  writeFileSync(GLOBAL_GITCONFIG, next);
  return true;
}

export const hasGitBlock = () => existsSync(GLOBAL_GITCONFIG) && readFileSync(GLOBAL_GITCONFIG, "utf8").includes(BLOCK_START);

// ── repositories ────────────────────────────────────────────────────────────

export interface RepoInfo {
  root: string;
  remotes: { name: string; url: string }[];
  /** identity ids included through `.git/config` (mgit use --local) */
  localIncludes: string[];
  effective: { name: string | null; email: string | null; signingkey: string | null; sshCommand: string | null; gpgsign: boolean };
  /** where user.email comes from: a file path, or "command line" for GIT_CONFIG_* */
  emailOrigin: string | null;
  /** the identity whose fragment provides user.email, if any */
  fragIdentity: string | null;
}

export function repoRoot(cwd: string): string | null {
  const r = runSync(["git", "rev-parse", "--show-toplevel"], { cwd });
  return r.ok ? r.out : null;
}

export const fragIdFromPath = (p: string) => (dirname(p) === FRAG_DIR && p.endsWith(".gitconfig") && basename(p) !== "rules.gitconfig" ? basename(p, ".gitconfig") : null);

export async function repoInfo(cwd: string): Promise<RepoInfo | null> {
  const root = repoRoot(cwd);
  if (!root) return null;
  const [remotes, incl, name, email, signingkey, sshCommand, gpgsign, origin] = await Promise.all([
    run(["git", "config", "--get-regexp", "^remote\\..*\\.url$"], { cwd: root }),
    run(["git", "config", "--local", "--get-all", "include.path"], { cwd: root }),
    gitGet("user.name", undefined, root),
    gitGet("user.email", undefined, root),
    gitGet("user.signingkey", undefined, root),
    gitGet("core.sshCommand", undefined, root),
    gitGet("commit.gpgsign", undefined, root),
    run(["git", "config", "--show-origin", "--get", "user.email"], { cwd: root }),
  ]);
  let emailOrigin: string | null = null;
  if (origin.ok) {
    const src = origin.out.split("\t")[0] ?? "";
    emailOrigin = src.startsWith("file:") ? src.slice(5) : src;
  }
  const expandHome = (p: string) => (p.startsWith("~/") ? process.env.HOME + p.slice(1) : p);
  return {
    root,
    remotes: remotes.ok
      ? remotes.out.split("\n").filter(Boolean).map((l) => {
          const [k, url] = l.split(/\s+/, 2);
          return { name: k!.replace(/^remote\./, "").replace(/\.url$/, ""), url: url ?? "" };
        })
      : [],
    localIncludes: incl.ok ? incl.out.split("\n").map((p) => fragIdFromPath(expandHome(p.trim()))).filter((x): x is string => !!x) : [],
    effective: { name, email, signingkey, sshCommand, gpgsign: gpgsign === "true" },
    emailOrigin,
    fragIdentity: emailOrigin ? fragIdFromPath(expandHome(emailOrigin)) : null,
  };
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Points `.git/config` at an identity fragment, replacing any other mgit include. */
export async function setLocalInclude(root: string, fragFile: string | null) {
  // remove every include that points into ~/.mgit/git, written either as ~/… or absolute
  for (const form of [FRAG_DIR, tilde(FRAG_DIR)]) {
    const r = await run(["git", "config", "--local", "--unset-all", "include.path", `^${escRe(form)}/`], { cwd: root });
    if (!r.ok && r.code !== 5) throw new Error(`git config --local: ${r.err}`);
  }
  if (fragFile) {
    const r = await run(["git", "config", "--local", "--add", "include.path", tilde(fragFile)], { cwd: root });
    if (!r.ok) throw new Error(`git config --local: ${r.err}`);
  }
}

/** Expands a rule like `github.com/acme` into the remote URL globs git's hasconfig understands. */
export function remoteGlobs(pattern: string): string[] {
  const m = pattern.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:](.+)$/);
  if (!m) throw new Error(`remote rule "${pattern}" should look like github.com/acme or gitlab.com/group/*`);
  const host = m[1]!;
  const path = m[2]!.replace(/\.git$/, "").replace(/\/?\*+$/, "").replace(/\/$/, "");
  const tail = `${path}/**`;
  return [`git@${host}:${tail}`, `ssh://git@${host}/${tail}`, `https://${host}/${tail}`];
}

export function normalizeDir(p: string): string {
  let d = p.trim();
  if (!d.endsWith("/")) d += "/"; // gitdir:~/work/ matches every repo below ~/work
  return tilde(d);
}

export function renderRules(rules: { kind: string; pattern: string; frag: string }[]): string {
  let s = "# Managed by mgit (`mgit rule`). Regenerated on every change; edit with mgit, not here.\n";
  for (const r of rules) {
    const conds = r.kind === "dir" ? [`gitdir:${r.pattern}`] : remoteGlobs(r.pattern).map((g) => `hasconfig:remote.*.url:${g}`);
    for (const c of conds) s += `[includeIf ${q(c)}]\n\tpath = ${q(tilde(r.frag))}\n`;
  }
  return s;
}

export { RULES_FILE };
