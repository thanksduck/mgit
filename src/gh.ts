import type { Identity } from "./db";
import { has, run } from "./proc";

export const isGithubHost = (host: string) => host === "github.com" || /(^|\.)github\./.test(host) || host.endsWith(".ghe.com");

/** gh account for an identity: explicit gh_user, else its username on a GitHub site. */
export function ghUser(i: Identity): string | null {
  if (i.gh_user === "-") return null; // explicitly disabled
  return i.gh_user ?? (isGithubHost(i.host) ? i.username : null);
}

export async function ghAccounts(host: string): Promise<{ user: string; active: boolean }[]> {
  if (!has("gh")) return [];
  const r = await run(["gh", "auth", "status", "--hostname", host], { timeoutMs: 15_000 });
  const text = `${r.out}\n${r.err}`;
  const out: { user: string; active: boolean }[] = [];
  const re = /account (\S+)[\s\S]*?Active account: (true|false)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ user: m[1]!, active: m[2] === "true" });
  return out;
}

export async function ghSwitch(i: Identity): Promise<string | null> {
  const user = ghUser(i);
  if (!user) return null;
  if (!has("gh")) throw new Error("gh is not installed");
  const accounts = await ghAccounts(i.host);
  const acc = accounts.find((a) => a.user.toLowerCase() === user.toLowerCase());
  if (!acc) throw new Error(`gh has no login for ${user} on ${i.host}: run \`gh auth login --hostname ${i.host}\` as ${user}`);
  if (acc.active) return `gh already on ${user}`;
  const r = await run(["gh", "auth", "switch", "--hostname", i.host, "--user", acc.user], { timeoutMs: 15_000 });
  if (!r.ok) throw new Error(`gh auth switch: ${r.err}`);
  return `gh → ${acc.user}`;
}

/** Token for a non-active gh account, for GH_TOKEN in a spawned process. Never printed. */
export async function ghToken(i: Identity): Promise<string | null> {
  const user = ghUser(i);
  if (!user || !has("gh")) return null;
  const r = await run(["gh", "auth", "token", "--hostname", i.host, "--user", user], { timeoutMs: 15_000 });
  return r.ok && r.out ? r.out : null;
}

/** Shell snippet that fetches the token at eval time, so it never appears in mgit's output. */
export function ghTokenSnippet(i: Identity): string | null {
  const user = ghUser(i);
  return user ? `$(gh auth token --hostname ${i.host} --user ${user} 2>/dev/null)` : null;
}
