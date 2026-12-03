/**
 * Optional Proton Pass integration. Private keys never leave Pass: mgit runs one
 * `pass-cli ssh-agent` per vault on its own socket and points ssh at it, selecting the key
 * by its public half. Only public keys and item titles are ever read.
 */
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { AGENTS_DIR, sockPath } from "./paths";
import { agentKeys } from "./ssh";
import { has, pidAlive, run } from "./proc";

export const DEFAULT_VAULT = process.env.MGIT_PASS_VAULT ?? "SSH Keys";

export const passInstalled = () => has("pass-cli");

export async function passLoggedIn(): Promise<boolean> {
  return passInstalled() && (await run(["pass-cli", "info"], { timeoutMs: 15_000 })).ok;
}

const NOT_READY = "Proton Pass CLI is not logged in: run `pass-cli login` in a terminal (browser sign-in), then retry";

async function json<T>(args: string[]): Promise<T> {
  const r = await run(["pass-cli", ...args, "--output", "json"], { timeoutMs: 30_000 });
  if (!r.ok) throw new Error(/login|session|auth/i.test(r.err) ? NOT_READY : `pass-cli ${args.slice(0, 2).join(" ")}: ${r.err || r.out}`);
  return JSON.parse(r.out) as T;
}

export interface PassKey {
  vault: string;
  title: string;
  id: string;
}

export async function listVaults(): Promise<string[]> {
  const res = await json<{ vaults: { name: string }[] }>(["vault", "list"]);
  return res.vaults.map((v) => v.name);
}

/** SSH-key items (titles only) in one vault, or in every vault. */
export async function listSshKeys(vault?: string): Promise<PassKey[]> {
  if (!passInstalled()) throw new Error("pass-cli is not installed");
  const vaults = vault ? [vault] : await listVaults();
  const out: PassKey[] = [];
  for (const v of vaults) {
    const res = await json<{ items: { id: string; title: string; item_type?: string }[] }>(["item", "list", "--vault-name", v, "--filter-state", "active"]);
    for (const it of res.items) if (it.item_type === "ssh_key") out.push({ vault: v, title: it.title, id: it.id });
  }
  return out.sort((a, b) => a.vault.localeCompare(b.vault) || a.title.localeCompare(b.title));
}

/** Public key of an SSH-key item. Looks the id up among active items (titles can match trashed ones). */
export async function passPublicKey(vault: string, title: string): Promise<string> {
  const keys = await listSshKeys(vault);
  const hit = keys.find((k) => k.title === title) ?? keys.find((k) => k.title.toLowerCase() === title.toLowerCase());
  if (!hit) {
    const near = keys.filter((k) => k.title.toLowerCase().includes(title.toLowerCase())).map((k) => k.title);
    throw new Error(`no SSH key item "${title}" in Proton Pass vault "${vault}"${near.length ? ` — did you mean: ${near.slice(0, 5).join(", ")}` : ""}`);
  }
  const r = await run(["pass-cli", "item", "view", "--vault-name", vault, "--item-id", hit.id, "--field", "public_key"], { timeoutMs: 30_000 });
  if (!r.ok || !r.out.startsWith("ssh-")) throw new Error(`could not read the public key of "${title}": ${r.err || "empty"}`);
  return r.out.trim();
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "vault";

export const agentSock = (vault: string) => sockPath(AGENTS_DIR, `${slug(vault)}.sock`);
const agentPid = (vault: string) => join(AGENTS_DIR, `${slug(vault)}.pid`);
const agentLog = (vault: string) => join(AGENTS_DIR, `${slug(vault)}.log`);

export interface AgentState {
  vault: string;
  sock: string;
  alive: boolean;
  keys: number;
  pid: number | null;
}

export async function agentState(vault: string): Promise<AgentState> {
  const sock = agentSock(vault);
  let pid: number | null = null;
  try {
    const text = (await Bun.file(agentPid(vault)).text()).trim();
    // pass-cli 2.7 writes JSON {"pid": …}; older versions a bare number
    pid = Number(text.startsWith("{") ? (JSON.parse(text) as { pid?: number }).pid : text) || null;
  } catch {}
  const keys = existsSync(sock) ? await agentKeys(sock) : null;
  return { vault, sock, alive: keys !== null, keys: keys?.length ?? 0, pid: pidAlive(pid) ? pid : null };
}

/** Starts the vault's Pass agent unless it is already answering. Returns the socket. */
export async function ensureAgent(vault: string): Promise<string> {
  const st = await agentState(vault);
  if (st.alive) return st.sock;
  if (!passInstalled()) throw new Error("pass-cli is not installed, so Proton Pass identities cannot load their key");
  if (st.pid) process.kill(st.pid, "SIGTERM");
  if (existsSync(st.sock)) unlinkSync(st.sock);
  const r = await run(
    ["pass-cli", "ssh-agent", "daemon", "start", "--vault-name", vault, "--socket-path", st.sock, "--pid-file", agentPid(vault), "--log-file", agentLog(vault)],
    { timeoutMs: 30_000 },
  );
  if (!r.ok) throw new Error(/login|session|auth/i.test(r.err + r.out) ? NOT_READY : `pass-cli ssh-agent: ${r.err || r.out}`);
  for (let i = 0; i < 50; i++) {
    if ((await agentState(vault)).alive) return st.sock;
    await Bun.sleep(200);
  }
  throw new Error(`Proton Pass agent for "${vault}" did not come up; see ${agentLog(vault)}`);
}

export async function stopAgent(vault: string): Promise<boolean> {
  const st = await agentState(vault);
  if (!st.pid) return false;
  process.kill(st.pid, "SIGTERM");
  return true;
}
