/**
 * `mgit new`: builds an identity step by step, like a project scaffolder. Asks who you are
 * and where, makes or picks the ssh and signing keys, saves the identity, then walks through
 * adding the keys to the site (gh upload or clipboard + browser) and checks they work.
 */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  agentFor,
  createIdentity,
  editIdentity,
  prepareKey,
  signLabel,
  sshLabel,
  syncFiles,
  testIdentity,
  toInput,
  useIdentity,
  type IdentityInput,
} from "./core";
import { getIdentity, type Identity } from "./db";
import { ghAccounts, ghToken, ghUser, isGithubHost } from "./gh";
import { globalUser, repoRoot } from "./git";
import {
  addToKeychain,
  copyToClipboard,
  exportGpgPublic,
  findSshKeys,
  generateGpgKey,
  generateSshKey,
  gpgHasEmail,
  keySettingsTip,
  keySettingsUrl,
  listGpgKeys,
  openUrl,
  SSH_KEYS_DIR,
  usesKeychain,
  type KeyKind,
} from "./keygen";
import { listSshKeys, passInstalled } from "./pass";
import { expand, KEYS_DIR, tilde } from "./paths";
import { has, run } from "./proc";
import { agentKeys, aliasHost, ensureSshInclude, fingerprint, hasSshInclude, sshTest } from "./ssh";
import { bold, cyan, dim, fit, gray, green, red, yellow } from "./ui/ansi";
import { confirm, note, password, pause, select, spin, text, type Option } from "./ui/prompts";

type SshPlan =
  | { kind: "generate"; path: string; passphrase: string; keychain: boolean }
  | { kind: "file"; path: string }
  | { kind: "pass"; item: string }
  | { kind: "agent"; sock: string | null; pub: string }
  | { kind: "none" };

type SignPlan = { kind: "ssh" } | { kind: "gpg-new"; expire: string; passphrase: string } | { kind: "gpg"; fpr: string; label: string } | { kind: "none" };

export interface WizardPrefill {
  id?: string;
  host?: string;
  name?: string;
  email?: string;
  user?: string;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SITES = ["github.com", "gitlab.com", "codeberg.org", "bitbucket.org"];

const ok = (msg: string) => console.log(`${green("✔")} ${msg}`);
const warn = (msg: string) => console.log(`${yellow("!")} ${msg}`);
const say = (msg: string) => console.log(`${dim("·")} ${msg}`);

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "").slice(0, 40);

function suggestId(username: string, email: string, host: string): string {
  const base = slug(username) || slug(email.split("@")[0] ?? "") || "me";
  if (!getIdentity(base)) return base;
  const withSite = slug(`${base}-${host.split(".")[0]}`);
  if (!getIdentity(withSite)) return withSite;
  for (let n = 2; ; n++) if (!getIdentity(`${base}-${n}`)) return `${base}-${n}`;
}

/** Passphrase twice; empty = none. */
async function askPassphrase(what: string, hint: string): Promise<string> {
  for (;;) {
    const p = await password({ message: `Passphrase for the ${what}`, hint });
    if (!p) return "";
    const again = await password({
      message: "Same passphrase again",
      hint: "enter on empty to start over",
      validate: (v) => (v === "" || v === p ? null : "does not match"),
    });
    if (again === p) return p;
  }
}

// ── questions (nothing is written) ──────────────────────────────────────────

async function askSsh(mode: "new" | "existing", id: string): Promise<SshPlan> {
  const local = findSshKeys();
  const gen: Option<string> = { value: "generate", label: "Generate a new ed25519 key", hint: `saved in ${tilde(SSH_KEYS_DIR)}/` };
  const file: Option<string> = { value: "file", label: "Use a key file I already have", hint: local.length ? `${local.length} in ~/.ssh` : "type its path" };
  const pass: Option<string> = { value: "pass", label: "A Proton Pass SSH key", hint: "the private key stays in Pass" };
  const agent: Option<string> = { value: "agent", label: "A key held by an ssh-agent", hint: "1Password, Secretive, the system agent" };
  const none: Option<string> = { value: "none", label: "No ssh key", hint: "https remotes only" };
  const opts = (mode === "new" ? [gen, file, pass, agent, none] : [file, pass, agent, gen, none]).filter(
    (o) => (o !== gen || has("ssh-keygen")) && (o !== pass || passInstalled()),
  );

  for (;;) {
    const kind = await select({ message: "SSH key", options: opts });
    if (kind === "none") return { kind: "none" };

    if (kind === "generate") {
      const path = await text({
        message: "Save the new key as",
        initial: tilde(join(SSH_KEYS_DIR, id)),
        hint: "private key here, public key next to it as .pub",
        validate: (v) =>
          !v ? "required" : v.endsWith(".pub") ? "the private key path, without .pub" : existsSync(expand(v)) || existsSync(`${expand(v)}.pub`) ? `${v} already exists, pick another name` : null,
      });
      const passphrase = await askPassphrase("ssh key", "optional, enter for none. Protects the key file if it ever leaks");
      const keychain =
        !!passphrase &&
        process.platform === "darwin" &&
        (await confirm({ message: "Save the passphrase in the macOS Keychain?", hint: "so git does not ask for it on every push", initial: true }));
      return { kind: "generate", path, passphrase, keychain };
    }

    if (kind === "file") {
      let path = "";
      if (local.length) {
        path = await select({
          message: "Which key?",
          options: [...local.map((k) => ({ value: k.path, label: k.path, hint: `${k.type}${k.comment ? `  ${k.comment}` : ""}` })), { value: "", label: "Another path…" }],
        });
      }
      if (!path) {
        path = await text({
          message: "Private key file",
          validate: (v) => (!v ? "required" : v.endsWith(".pub") ? "the private key, not the .pub" : existsSync(expand(v)) ? null : `${v} does not exist`),
        });
      }
      return { kind: "file", path };
    }

    if (kind === "pass") {
      try {
        const keys = await spin("Reading SSH keys from Proton Pass", () => listSshKeys(), (k) => `${k.length} SSH keys in Proton Pass`);
        if (!keys.length) {
          warn("no SSH-key items in Proton Pass");
          continue;
        }
        const item = await select({ message: "Which Pass item?", options: keys.map((k) => ({ value: `${k.vault}/${k.title}`, label: k.title, hint: k.vault })) });
        return { kind: "pass", item };
      } catch (e) {
        warn((e as Error).message);
        continue;
      }
    }

    // agent
    const sock = await text({
      message: "Agent socket",
      hint: "enter for $SSH_AUTH_SOCK · 1Password: ~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock",
    });
    const keys = await agentKeys(sock || null);
    if (keys === null) {
      warn(`no agent answers on ${sock || "$SSH_AUTH_SOCK"}`);
      continue;
    }
    if (!keys.length) {
      warn("that agent holds no keys");
      continue;
    }
    const pub = await select({
      message: "Which key?",
      options: keys.map((k) => {
        const [type = "", body = "", ...c] = k.split(/\s+/);
        return { value: k, label: c.join(" ") || `${type} …${body.slice(-12)}`, hint: type };
      }),
    });
    return { kind: "agent", sock: sock || null, pub };
  }
}

async function askSigning(mode: "new" | "existing", ssh: SshPlan, email: string, sshPass: string): Promise<SignPlan> {
  const gpgKeys = await listGpgKeys();
  const mine = gpgKeys.filter((k) => gpgHasEmail(k, email));
  const opts: Option<string>[] = [];
  if (ssh.kind !== "none") opts.push({ value: "ssh", label: "SSH: sign with the same key", hint: "simplest; nothing else to install" });
  if (has("gpg")) opts.push({ value: "gpg-new", label: "GPG: generate a new key", hint: `ed25519 for ${email}` });
  if (gpgKeys.length) opts.push({ value: "gpg", label: "GPG: a key I already have", hint: mine.length ? `${mine.length} for ${email}` : `${gpgKeys.length} on this machine` });
  opts.push({ value: "none", label: "Don't sign commits" });
  const initial = mode === "existing" && mine.length ? opts.findIndex((o) => o.value === "gpg") : 0;

  const kind = await select({ message: "Sign commits with", options: opts, initial });
  if (kind === "ssh") return { kind: "ssh" };
  if (kind === "none") return { kind: "none" };
  if (kind === "gpg-new") {
    const expire = await select({
      message: "GPG key expires",
      options: [
        { value: "2y", label: "in 2 years", hint: "extend any time with gpg --quick-set-expire" },
        { value: "1y", label: "in 1 year" },
        { value: "never", label: "never" },
      ],
    });
    const same = !!sshPass && (await confirm({ message: "Use the ssh key's passphrase for the GPG key too?", initial: true }));
    const passphrase = same ? sshPass : await askPassphrase("GPG key", "optional, enter for none. gpg asks for it when signing, through pinentry");
    return { kind: "gpg-new", expire, passphrase };
  }
  const sorted = [...mine, ...gpgKeys.filter((k) => !mine.includes(k))];
  const fpr = await select({
    message: "Which GPG key?",
    options: sorted.map((k) => ({
      value: k.fpr,
      label: k.keyid,
      hint: `${k.uids[0] ?? ""}${k.expires ? `  expires ${new Date(k.expires).toISOString().slice(0, 10)}` : ""}`,
    })),
  });
  const k = sorted.find((x) => x.fpr === fpr)!;
  if (!gpgHasEmail(k, email)) warn(`that key has no uid with ${email}, so the site will show commits as Unverified`);
  return { kind: "gpg", fpr, label: `${k.keyid} ${k.uids[0] ?? ""}` };
}

// ── after saving ────────────────────────────────────────────────────────────

/** Uploads a key with gh as the identity's account (GH_TOKEN for that login only). */
async function ghUpload(i: Identity, kind: KeyKind, content: string): Promise<string> {
  const user = ghUser(i)!;
  const token = await ghToken(i);
  if (!token) throw new Error(`gh has no token for ${user}`);
  const file = join(KEYS_DIR, `.upload-${i.id}-${process.pid}`);
  writeFileSync(file, content + "\n", { mode: 0o600 });
  const title = `${i.id} (mgit, ${hostname().replace(/\.local$/, "")})`;
  const args = kind === "gpg" ? ["gh", "gpg-key", "add", file, "--title", title] : ["gh", "ssh-key", "add", file, "--title", title, "--type", kind === "signing" ? "signing" : "authentication"];
  const env = i.host === "github.com" ? { GH_TOKEN: token, GH_HOST: i.host } : { GH_ENTERPRISE_TOKEN: token, GH_HOST: i.host };
  try {
    const r = await run(args, { env, timeoutMs: 30_000 });
    const msg = `${r.out}\n${r.err}`.trim();
    if (r.ok || /already (in use|exists)/i.test(msg)) return /already/i.test(msg) ? "already on the account" : `added to ${user}`;
    const scope = kind === "gpg" ? "write:gpg_key" : kind === "signing" ? "admin:ssh_signing_key" : "admin:public_key";
    if (/scope|HTTP 40[34]|admin:|write:gpg/i.test(msg)) throw new Error(`gh's token for ${user} lacks the ${scope} scope. Run: gh auth switch -h ${i.host} -u ${user} && gh auth refresh -h ${i.host} -s ${scope}`);
    throw new Error(msg.split("\n").pop() || "gh failed");
  } finally {
    rmSync(file, { force: true });
  }
}

const ghHasLogin = async (i: Identity) => {
  const u = ghUser(i);
  return !!u && has("gh") && (await ghAccounts(i.host)).some((a) => a.user.toLowerCase() === u.toLowerCase());
};

const KIND_TITLE: Record<KeyKind, string> = { ssh: "SSH key", signing: "SSH signing key", gpg: "GPG key" };

/** Shows the key, copies it, and gets it onto the account. Returns false when skipped. */
async function publish(i: Identity, kind: KeyKind, content: string, skipLabel = "Skip for now"): Promise<boolean> {
  const url = keySettingsUrl(i.host, kind);
  const tip = keySettingsTip(i.host, kind);
  const copied = await copyToClipboard(content);
  note(`Add the ${KIND_TITLE[kind]} to ${i.username ?? "your account"} on ${i.host}`, [
    ...content.split("\n").map((l) => cyan(l)),
    "",
    copied ? green("copied to the clipboard") : dim("copy it from above"),
    url ? `paste it at ${bold(url)}` : `paste it in your ${i.host} account's key settings`,
    ...(tip ? [dim(tip)] : []),
  ]);
  let canGh = isGithubHost(i.host) && (await ghHasLogin(i));
  for (;;) {
    const opts: Option<string>[] = [];
    if (canGh) opts.push({ value: "gh", label: `Upload it with gh as ${ghUser(i)}`, hint: "no copy-paste" });
    if (url) opts.push({ value: "open", label: "Open the page in my browser", hint: url });
    opts.push({ value: "done", label: "I've added it" }, { value: "skip", label: skipLabel });
    const how = await select({ message: `How do you want to add the ${KIND_TITLE[kind]}?`, options: opts });
    if (how === "skip") return false;
    if (how === "done") return true;
    if (how === "open") {
      if (!(await openUrl(url!))) warn(`could not open a browser; go to ${url}`);
      if (copied) await copyToClipboard(content); // in case something else took the clipboard
      await pause("Paste it there, save, then press enter");
      return true;
    }
    try {
      ok(await spin(`Uploading the ${KIND_TITLE[kind]} with gh`, () => ghUpload(i, kind, content), (m) => `${KIND_TITLE[kind]} ${m}`));
      return true;
    } catch (e) {
      warn((e as Error).message);
      canGh = false;
    }
  }
}

/** ssh -T until the site greets the right account, or the user gives up. */
async function verifySsh(id: string, content: string): Promise<boolean> {
  for (;;) {
    let i = getIdentity(id)!;
    const t = await spin(`Logging in to ${i.host} with the key`, async () => {
      await prepareKey(i);
      return sshTest(i, agentFor);
    }, (t) => (t.ok ? `${i.host} greets ${bold(t.user ?? "?")}` : `${i.host} does not accept the key yet`));
    if (t.ok) {
      if (i.username && t.user && t.user.toLowerCase() !== i.username.toLowerCase()) {
        console.log(`${red("✖")} that key belongs to ${bold(t.user)}, not ${i.username}. Remove it from ${t.user}'s keys and add it to ${i.username}.`);
      } else {
        if (!i.username && t.user) {
          i = (await editIdentity(i.id, { ...toInput(i), username: t.user })).identity;
          ok(`account: ${t.user}`);
        }
        return true;
      }
    } else console.log(dim(`  ${t.output.split("\n").slice(-1)[0]}`));
    const next = await select({
      message: "Now what?",
      options: [
        { value: "retry", label: "Try again", hint: "after adding the key" },
        { value: "show", label: "Show me the key again" },
        { value: "skip", label: "Leave it, I'll fix it later", hint: `mgit test ${id}` },
      ],
    });
    if (next === "skip") return false;
    if (next === "show") await publish(i, "ssh", content);
  }
}

async function offerGhLogin(i: Identity) {
  if (!isGithubHost(i.host) || !has("gh") || !i.username) return;
  const accounts = await ghAccounts(i.host);
  if (accounts.some((a) => a.user.toLowerCase() === i.username!.toLowerCase())) return;
  const yes = await confirm({
    message: `Log the gh CLI in as ${i.username}?`,
    hint: "so mgit can upload the keys for you and switch gh along with the identity",
    initial: true,
  });
  if (!yes) return;
  console.log(dim(`  sign in as ${bold(i.username)} in the browser — if it opens logged in as another account, switch accounts there first`));
  const prev = accounts.find((a) => a.active)?.user;
  const p = Bun.spawn(
    ["gh", "auth", "login", "--hostname", i.host, "--git-protocol", "ssh", "--skip-ssh-key", "--web", "--scopes", "admin:public_key,admin:ssh_signing_key,write:gpg_key"],
    { stdio: ["inherit", "inherit", "inherit"] },
  );
  if ((await p.exited) !== 0) return warn("gh login did not finish; mgit will fall back to copy-paste");
  const now = (await ghAccounts(i.host)).find((a) => a.active)?.user;
  if (now && now.toLowerCase() !== i.username.toLowerCase()) warn(`gh logged in as ${now}, not ${i.username}; mgit will not use it for this identity`);
  if (prev && prev !== now) {
    await run(["gh", "auth", "switch", "--hostname", i.host, "--user", prev]);
    say(`gh is back on ${prev} (mgit use ${i.id} switches it)`);
  }
}

// ── the flow ────────────────────────────────────────────────────────────────

export async function runWizard(prefill: WizardPrefill = {}): Promise<void> {
  console.log(`\n${bold("mgit")} ${dim("·")} new identity`);
  console.log(dim("A few questions first. Nothing is written until you confirm; ctrl-c leaves.\n"));

  const mode = await select<"new" | "existing">({
    message: "What are you adding?",
    options: [
      { value: "new", label: "A new account", hint: "generate a fresh ssh key and signing key" },
      { value: "existing", label: "An account I already use", hint: "pick keys you already have" },
    ],
  });

  let host = prefill.host ?? "";
  if (!host) {
    host = await select({
      message: "Where does the account live?",
      options: [...SITES.map((s) => ({ value: s, label: s })), { value: "", label: "Somewhere else…", hint: "self-hosted GitLab, Gitea, GitHub Enterprise" }],
    });
    if (!host) {
      host = (
        await text({
          message: "Site host",
          hint: "like git.example.com",
          validate: (v) => (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(v) ? null : "a host name like git.example.com"),
        })
      ).toLowerCase();
    }
  }

  const g = await globalUser();
  const name = await text({ message: "Your name", initial: prefill.name ?? g.name ?? "", hint: "git user.name, shown on every commit", validate: (v) => (v ? null : "required") });
  const email = await text({
    message: "Email",
    initial: prefill.email ?? "",
    hint: isGithubHost(host) ? "git user.email; verify it on the account. <id>+<login>@users.noreply.github.com keeps it private" : "git user.email",
    validate: (v) => (EMAIL_RE.test(v) ? null : "that is not an email"),
  });
  const username = await text({
    message: `Username on ${host}`,
    initial: prefill.user ?? "",
    hint: isGithubHost(host) ? "your login; needed for gh. Enter to skip and let the ssh greeting fill it in" : "optional, the ssh greeting fills it in",
    validate: (v) => (!v || /^[A-Za-z0-9][\w.-]*$/.test(v) ? null : "letters, digits, - _ ."),
  });
  const id = await text({
    message: "Identity id",
    initial: prefill.id ?? suggestId(username, email, host),
    hint: "the short name you switch by: mgit use <id>",
    validate: (v) => (!ID_RE.test(v) ? "lowercase letters, digits, . _ - (max 40)" : getIdentity(v) ? `${v} already exists` : null),
  });

  const ssh = await askSsh(mode, id);
  const sign = await askSigning(mode, ssh, email, ssh.kind === "generate" ? ssh.passphrase : "");

  const sshDesc =
    ssh.kind === "generate"
      ? `new ed25519 → ${ssh.path}${dim(ssh.passphrase ? " (passphrase)" : " (no passphrase)")}`
      : ssh.kind === "file"
        ? ssh.path
        : ssh.kind === "pass"
          ? `Proton Pass ${ssh.item}`
          : ssh.kind === "agent"
            ? `agent key ${dim(ssh.pub.split(/\s+/).slice(2).join(" ") + (ssh.sock ? ` on ${ssh.sock}` : ""))}`
            : dim("none (https only)");
  const signDesc =
    sign.kind === "ssh" ? "ssh, same key" : sign.kind === "gpg-new" ? `new GPG ed25519 key, expires ${sign.expire}` : sign.kind === "gpg" ? `GPG ${sign.label}` : dim("not signed");
  const row = (k: string, v: string) => `${gray(fit(k, 9))} ${v}`;
  note("New identity", [
    row("id", bold(id)),
    row("site", `${host}${username ? ` as ${username}` : dim("  (account detected later)")}`),
    row("git", `${name} <${email}>`),
    row("ssh", sshDesc),
    row("signing", signDesc),
  ]);
  if (!(await confirm({ message: "Create it?", initial: true }))) return say("nothing written");

  // ── write ──
  const input: IdentityInput = { id, host, username: username || null, git_name: name, git_email: email };
  const made: string[] = [];
  let sshPub: string | null = null;
  if (ssh.kind === "generate") {
    sshPub = await spin(`Generating an ed25519 key at ${ssh.path}`, () => generateSshKey({ path: ssh.path, comment: email, passphrase: ssh.passphrase }), () => `ssh key ${ssh.path}`);
    made.push(ssh.path, `${ssh.path}.pub`);
    say(`fingerprint ${(await fingerprint(sshPub)) ?? "?"}`);
    if (ssh.keychain) {
      const r = await addToKeychain(ssh.path, ssh.passphrase);
      if (r.ok) {
        ok(r.detail);
        if (!(await usesKeychain(host))) warn(`ssh will not read it from the Keychain yet: add "UseKeychain yes" (with "IgnoreUnknown UseKeychain") under "Host *" in ~/.ssh/config`);
      } else warn(`Keychain: ${r.detail}`);
    }
    Object.assign(input, { ssh_source: "file", ssh_key: ssh.path });
  } else if (ssh.kind === "file") Object.assign(input, { ssh_source: "file", ssh_key: ssh.path });
  else if (ssh.kind === "pass") Object.assign(input, { ssh_source: "pass", pass_item: ssh.item });
  else if (ssh.kind === "agent") Object.assign(input, { ssh_source: "agent", ssh_agent: ssh.sock, ssh_pub: ssh.pub });

  let gpgFpr: string | null = null;
  if (sign.kind === "gpg-new") {
    gpgFpr = await spin(`Generating a GPG key for ${name} <${email}>`, () => generateGpgKey({ name, email, passphrase: sign.passphrase, expire: sign.expire }), (f) => `GPG key ${f}`);
    made.push(`GPG key ${gpgFpr}`);
  }
  if (sign.kind === "gpg") gpgFpr = sign.fpr;
  Object.assign(input, sign.kind === "ssh" ? { sign_format: "ssh" } : gpgFpr ? { sign_format: "openpgp", sign_key: gpgFpr } : { sign_format: "none" });

  let i: Identity;
  try {
    i = await createIdentity(input);
  } catch (e) {
    if (made.length) warn(`not saved; these were made and stay: ${made.join(", ")}`);
    throw e;
  }
  ok(`saved identity ${bold(i.id)}  ${dim(`ssh ${sshLabel(i)} · signing ${signLabel(i)}`)}`);

  if (i.ssh_source !== "none" && !hasSshInclude()) {
    if (await confirm({ message: "Turn on mgit's ssh switching?", hint: "adds one Include line to the top of ~/.ssh/config", initial: true })) {
      const r = ensureSshInclude();
      syncFiles();
      ok(`ssh switching enabled${r.backup ? dim(` (backup ${tilde(r.backup)})`) : ""}`);
    }
  }

  // ── get the keys onto the account ──
  await offerGhLogin(i);
  i = getIdentity(i.id)!;
  sshPub ??= i.ssh_pub;
  if (i.ssh_source !== "none" && sshPub) {
    let works = false;
    if (ssh.kind !== "generate") {
      // an existing key may already be on the account
      await prepareKey(i).catch(() => {});
      const t = await sshTest(i, agentFor);
      works = t.ok && (!i.username || t.user?.toLowerCase() === i.username.toLowerCase());
      if (works) {
        ok(`${i.host} already knows this key: ${bold(t.user ?? "")}`);
        if (!i.username && t.user) i = (await editIdentity(i.id, { ...toInput(i), username: t.user })).identity;
      } else say(t.ok ? `${i.host} says this key is ${t.user}, not ${i.username}` : `${i.host} does not know this key yet`);
    }
    if (!works && (await publish(i, "ssh", sshPub))) await verifySsh(i.id, sshPub);
    i = getIdentity(i.id)!;
    if (i.sign_format === "ssh" && isGithubHost(i.host)) await publish(i, "signing", sshPub, ssh.kind === "generate" ? "Skip for now" : "It's already there / skip");
  }
  if (gpgFpr && has("gpg")) {
    const armored = await exportGpgPublic(gpgFpr);
    await publish(i, "gpg", armored, sign.kind === "gpg" ? "It's already there / skip" : "Skip for now");
  }

  // ── final check ──
  i = getIdentity(i.id)!;
  console.log(`\n${bold(i.id)}`);
  for (const c of await testIdentity(i)) {
    const mark = c.ok === true ? green("✔") : c.ok === false ? red("✖") : gray("·");
    console.log(`  ${mark} ${fit(c.name, 5)} ${c.ok === false ? c.detail : dim(c.detail)}`);
  }
  i = getIdentity(i.id)!;

  const root = repoRoot(process.cwd());
  const how = await select({
    message: "Start using it?",
    options: [
      { value: "no", label: "Not now", hint: `mgit use ${i.id} whenever you want` },
      { value: "global", label: "Switch to it everywhere", hint: "git, ssh and gh for every terminal" },
      ...(root ? [{ value: "local", label: "Only in this repository", hint: tilde(root) }] : []),
    ],
  });
  if (how !== "no") {
    const r = await useIdentity(i.id, { local: how === "local" });
    for (const d of r.done) ok(d);
    for (const w of r.warnings) warn(w);
  }

  console.log(
    dim(
      [
        "",
        `one command   mgit exec ${i.id} -- git push`,
        `clone         mgit clone ${i.id} owner/repo${i.ssh_source !== "none" ? `   (or git@${aliasHost(i)}:owner/repo.git)` : ""}`,
        `by folder     mgit rule add ${i.id} ~/code/${i.id}/`,
        `check         mgit test ${i.id}`,
      ].join("\n"),
    ),
  );
}
