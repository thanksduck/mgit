/**
 * Making and publishing keys for a new identity: ed25519 ssh keys, GPG signing keys, the
 * site's key-settings pages, clipboard and browser helpers. Private keys stay where
 * ssh-keygen / gpg put them; only public halves are read.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isGithubHost } from "./gh";
import { expand, HOME_DIR, KEYS_DIR, tilde } from "./paths";
import { has, run } from "./proc";

/** Where new ssh keys go: ~/.ssh/keys/<id> (override with MGIT_SSH_KEYS_DIR). */
export const SSH_KEYS_DIR = process.env.MGIT_SSH_KEYS_DIR ?? join(HOME_DIR, ".ssh", "keys");

export interface LocalKey {
  /** private key path, ~-relative */
  path: string;
  type: string;
  comment: string;
}

/** Private keys in ~/.ssh and ~/.ssh/keys that sit next to their .pub. */
export function findSshKeys(dirs = [SSH_KEYS_DIR, join(HOME_DIR, ".ssh")]): LocalKey[] {
  const out: LocalKey[] = [];
  for (const d of dirs) {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      if (!n.endsWith(".pub")) continue;
      const priv = join(d, n.slice(0, -4));
      if (!existsSync(priv)) continue;
      const [type = "", , ...rest] = readFileSync(join(d, n), "utf8").trim().split(/\s+/);
      if (!/^(ssh-|ecdsa-|sk-)/.test(type)) continue;
      out.push({ path: tilde(priv), type: type.replace(/^ssh-/, ""), comment: rest.join(" ") });
    }
  }
  return out;
}

/**
 * `ssh-keygen -t ed25519`. The passphrase goes in as `-N`: ssh-keygen has no other
 * non-interactive way to take it, and it is only on its argv for the second it runs.
 */
export async function generateSshKey(o: { path: string; comment: string; passphrase: string }): Promise<string> {
  const p = expand(o.path);
  if (existsSync(p) || existsSync(`${p}.pub`)) throw new Error(`${tilde(p)} already exists`);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const r = await run(["ssh-keygen", "-q", "-t", "ed25519", "-a", "100", "-C", o.comment, "-f", p, "-N", o.passphrase]);
  if (!r.ok) throw new Error(`ssh-keygen: ${r.err || r.out}`);
  chmodSync(p, 0o600);
  return readFileSync(`${p}.pub`, "utf8").trim();
}

/** Stores the passphrase in the macOS Keychain and loads the key into the agent. */
export async function addToKeychain(path: string, passphrase: string): Promise<{ ok: boolean; detail: string }> {
  if (process.platform !== "darwin") return { ok: false, detail: "not macOS" };
  // ssh-add reads the passphrase from SSH_ASKPASS; a 0700 script that echoes an env var the
  // child alone gets, removed right after
  const script = join(KEYS_DIR, `.askpass-${process.pid}`);
  writeFileSync(script, '#!/bin/sh\nprintf "%s\\n" "$MGIT_ASKPASS_SECRET"\n', { mode: 0o700 });
  try {
    const r = await run(["ssh-add", "--apple-use-keychain", expand(path)], {
      env: { SSH_ASKPASS: script, SSH_ASKPASS_REQUIRE: "force", DISPLAY: process.env.DISPLAY ?? ":0", MGIT_ASKPASS_SECRET: passphrase },
      timeoutMs: 15_000,
    });
    return { ok: r.ok, detail: r.ok ? "passphrase saved in the macOS Keychain" : r.err || r.out };
  } finally {
    (await import("node:fs")).rmSync(script, { force: true });
  }
}

/** Does `ssh` look the passphrase up in the Keychain for this site (UseKeychain yes)? */
export async function usesKeychain(host: string): Promise<boolean> {
  const r = await run(["ssh", "-G", host]);
  return /^usekeychain (yes|true)$/m.test(r.out);
}

// ── GPG ─────────────────────────────────────────────────────────────────────

export interface GpgKey {
  fpr: string;
  keyid: string;
  uids: string[];
  created: number;
  expires: number | null;
}

/** Secret keys that can sign and are neither revoked nor expired. */
export async function listGpgKeys(): Promise<GpgKey[]> {
  if (!has("gpg")) return [];
  const r = await run(["gpg", "--batch", "--list-secret-keys", "--with-colons", "--fixed-list-mode"]);
  if (!r.ok) return [];
  const keys: GpgKey[] = [];
  let cur: GpgKey | null = null;
  let usable = false;
  for (const line of r.out.split("\n")) {
    const f = line.split(":");
    if (f[0] === "sec") {
      if (cur && usable) keys.push(cur);
      usable = !/[rei]/.test(f[1] ?? "") && /s/i.test(f[11] ?? "");
      cur = { fpr: "", keyid: f[4] ?? "", uids: [], created: Number(f[5]) * 1000, expires: f[6] ? Number(f[6]) * 1000 : null };
    } else if (cur && f[0] === "fpr" && !cur.fpr) cur.fpr = f[9] ?? "";
    else if (cur && f[0] === "uid" && f[1] !== "r") cur.uids.push(f[9] ?? "");
    else if (f[0] === "ssb" || f[0] === "sub") {
      // a subkey can sign for a cert-only primary
      if (cur && /s/.test(f[11] ?? "") && !/[rei]/.test(f[1] ?? "")) usable = true;
    }
  }
  if (cur && usable) keys.push(cur);
  return keys.filter((k) => k.fpr && (!k.expires || k.expires > Date.now()));
}

export const gpgHasEmail = (k: GpgKey, email: string) => k.uids.some((u) => u.toLowerCase().includes(`<${email.toLowerCase()}>`));

/** New ed25519 signing key for "Name <email>". Returns its fingerprint. */
export async function generateGpgKey(o: { name: string; email: string; passphrase: string; expire: string }): Promise<string> {
  if (/[<>]/.test(o.name)) throw new Error("name cannot contain < or >");
  const uid = `${o.name} <${o.email}>`;
  const base = ["gpg", "--batch", "--pinentry-mode", "loopback"];
  const pass = o.passphrase ? ["--passphrase-fd", "0"] : ["--passphrase", ""];
  const r = await run([...base, ...pass, "--quick-generate-key", uid, "ed25519", "sign", o.expire || "never"], {
    stdin: o.passphrase ? `${o.passphrase}\n` : undefined,
    timeoutMs: 60_000,
  });
  if (!r.ok) throw new Error(`gpg: ${r.err.split("\n").pop() || r.out}`);
  const fpr = `${r.out}\n${r.err}`.match(/openpgp-revocs\.d\/([0-9A-F]{40})\.rev/)?.[1];
  if (fpr) return fpr;
  const newest = (await listGpgKeys()).filter((k) => gpgHasEmail(k, o.email)).sort((a, b) => b.created - a.created)[0];
  if (!newest) throw new Error("gpg made a key but mgit cannot find it");
  return newest.fpr;
}

export async function exportGpgPublic(fpr: string): Promise<string> {
  const r = await run(["gpg", "--batch", "--armor", "--export", fpr]);
  if (!r.ok || !r.out) throw new Error(`gpg --export ${fpr}: ${r.err}`);
  return r.out;
}

// ── sites ───────────────────────────────────────────────────────────────────

export type KeyKind = "ssh" | "signing" | "gpg";

/** The page where a key of this kind is added on a site, when mgit knows it. */
export function keySettingsUrl(host: string, kind: KeyKind): string | null {
  const h = `https://${host}`;
  if (isGithubHost(host)) return kind === "gpg" ? `${h}/settings/gpg/new` : `${h}/settings/ssh/new`;
  if (host === "gitlab.com" || /(^|\.)gitlab\./.test(host)) return kind === "gpg" ? `${h}/-/user_settings/gpg_keys` : `${h}/-/user_settings/ssh_keys`;
  if (host === "bitbucket.org") return kind === "ssh" ? "https://bitbucket.org/account/settings/ssh-keys/" : null;
  if (host === "codeberg.org" || /(^|\.)(gitea|forgejo)\./.test(host)) return `${h}/user/settings/keys`;
  return null;
}

/** What to pick on that page so the key ends up doing the right job. */
export function keySettingsTip(host: string, kind: KeyKind): string | null {
  if (isGithubHost(host)) {
    if (kind === "ssh") return 'Key type "Authentication Key"';
    if (kind === "signing") return 'Add the same key again with Key type "Signing Key" (GitHub keeps them apart)';
    return "The key's email must be a verified email on the account, or commits show Unverified";
  }
  if (host === "gitlab.com" || /(^|\.)gitlab\./.test(host)) return kind === "gpg" ? "The email must be verified on GitLab" : 'Usage type "Authentication & Signing"';
  return null;
}

// ── desktop ─────────────────────────────────────────────────────────────────

export async function copyToClipboard(text: string): Promise<boolean> {
  const tools: string[][] =
    process.platform === "darwin"
      ? [["pbcopy"]]
      : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"], ["clip.exe"]];
  for (const t of tools) if (has(t[0]!) && (await run(t, { stdin: text, timeoutMs: 5000 })).ok) return true;
  return false;
}

export async function openUrl(url: string): Promise<boolean> {
  const cmd = process.platform === "darwin" ? "open" : has("xdg-open") ? "xdg-open" : has("wslview") ? "wslview" : null;
  return cmd ? (await run([cmd, url], { timeoutMs: 10_000 })).ok : false;
}
