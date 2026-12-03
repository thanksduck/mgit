#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json";
import {
  addRule,
  ALL_PARTS,
  childEnv,
  createIdentity,
  describe,
  editIdentity,
  envScript,
  exportAll,
  expireDue,
  extras,
  GLOBAL,
  importAll,
  matchIdentity,
  off,
  passVaults,
  removeIdentity,
  removeRule,
  resolve,
  sshLabel,
  signLabel,
  status,
  syncFiles,
  testIdentity,
  toInput,
  useIdentity,
  type Check,
  type IdentityInput,
  type Part,
  type ShellKind,
} from "./core";
import { getActive, listEvents, listIdentities, listRules, snapshotTo, type SignFormat } from "./db";
import { daemonStatus, installDaemon, runDaemon, uninstallDaemon } from "./daemon";
import { ghUser } from "./gh";
import { globalUser, repoRoot, setLocalInclude } from "./git";
import { agentState, DEFAULT_VAULT, listSshKeys, passInstalled, passLoggedIn, stopAgent } from "./pass";
import { DB_PATH, fragPath, MGIT_HOME, SSH_INCLUDE, tilde } from "./paths";
import { has, parseDuration, run } from "./proc";
import { aliasHost, conflictingBlocks, currentKeyFor, ensureSshInclude, hasSshInclude, removeSshInclude, sshTest, toggleConflicts } from "./ssh";
import { bold, cyan, dim, fit, fmtTime, gray, green, layout, red, row, yellow } from "./ui/ansi";
import { ID_COLS, identityCells, marks } from "./ui/identities";

const HELP = `${bold("mgit")} ${dim(`v${pkg.version}`)} — many git identities, one switch

${bold("Identities")}
  mgit                              live dashboard (TUI)
  mgit init [id]                    import your current global git identity and enable ssh switching
  mgit new [id]                     step-by-step: generate an ed25519 key and a GPG key (or pick yours),
                                    add them to GitHub/GitLab/…, verify, switch  (also: mgit add, no args)
  mgit add <id> --name N --email E [--host github.com] [--user login]
               [--key ~/.ssh/key | --pass "Vault/item" | --agent <sock> --pub <file.pub>]
               [--sign none|openpgp:<KEYID>|ssh[:<file.pub>]] [--gh <login>|-] [--set git.key=value]... [--note text]
  mgit edit <id> [same flags] [key=value ...]   keys: id name email host user key pass vault agent pub ssh sign gh note git.<k>
  mgit rm <id> [-y]
  mgit ls [--json]                  list identities  (● global  ◐ ssh pinned for its site)
  mgit show <id> [--json]

${bold("Switching")}
  mgit use <id>                     global: user.name/email, signing, ssh key for its site, gh account
           [--local]                only this repository (.git/config include; follows later edits)
           [--for 2h]               revert to the previous identity afterwards
           [--only git,ssh,gh]
  mgit off [--local | <site>]       drop the local override / the ssh pin for a site / all pins
  mgit status [--json]              what is active globally, per site and in this repository  (alias: whoami)
  mgit rule add <id> <~/dir/ | github.com/org>   auto-pick an identity by folder or remote (git includeIf)
  mgit rule ls | rule rm <n>

${bold("Spawning (no global change — for agents and parallel work)")}
  mgit exec <id> -- <cmd...>        run a command as an identity (git, ssh, gh all follow)
  mgit shell <id>                   subshell as an identity
  mgit env <id> [--shell sh|fish|json]   eval "$(mgit env work)"
  mgit clone <id> <owner/repo|url> [dir]  clone with that identity and pin it in the clone

${bold("Checks & data")}
  mgit test [id|all]                ssh greeting, signing key, gh login
  mgit doctor                       setup problems
  mgit pass keys [--vault V]        Proton Pass SSH keys you can use with --pass
  mgit pass agents | pass stop      Proton Pass agents run by mgit
  mgit export [file] | import <file>   identities + rules as JSON (no secrets)
  mgit backup [file]                consistent copy of the SQLite database
  mgit log [-n 30]  ·  mgit sync  ·  mgit uninit    history · rewrite managed files · undo ~/.ssh/config changes
  mgit daemon install|uninstall|status|run    background daemon + API on ${tilde(join(MGIT_HOME, "mgit.sock"))}

${bold("Examples")}
  mgit add work --name "Jane Doe" --email jane@acme.com --user jane-acme --key ~/.ssh/keys/acme --sign ssh
  mgit add oss --name Jane --email jane@hey.com --user janedoe --pass "SSH Keys/ssh: keys:janedoe" --sign openpgp:ABCD1234
  mgit use work --for 3h
  mgit rule add work ~/Developer/acme/      mgit rule add work github.com/acme
  mgit exec oss -- git push                 mgit clone work acme/api

${dim(`data: ${DB_PATH}`)}`;

class UsageError extends Error {}

const ok = (msg: string) => console.log(`${green("✔")} ${msg}`);
const warn = (msg: string) => console.log(`${yellow("!")} ${msg}`);
const bad = (msg: string) => console.error(`${red("✖")} ${msg}`);
const info = (msg: string) => console.log(`${dim("·")} ${msg}`);

function ask(question: string, yes: boolean): boolean {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new UsageError(`${question} — re-run with -y to confirm`);
  return confirm(question);
}

function promptFor(label: string, def?: string | null): string {
  if (!process.stdin.isTTY) throw new UsageError(`${label} is required`);
  const v = prompt(`${label}${def ? dim(` [${def}]`) : ""}:`);
  return (v ?? "").trim() || def || "";
}

function parseSign(spec: string): { sign_format: SignFormat; sign_key: string | null } {
  const s = spec.trim();
  if (s === "none" || s === "off" || s === "") return { sign_format: "none", sign_key: null };
  if (s === "ssh") return { sign_format: "ssh", sign_key: null };
  const m = s.match(/^(openpgp|gpg|ssh|x509):(.+)$/);
  if (m) return { sign_format: m[1] === "gpg" ? "openpgp" : (m[1] as SignFormat), sign_key: m[2]! };
  if (/^[0-9A-Fa-f]{8,40}$/.test(s)) return { sign_format: "openpgp", sign_key: s };
  throw new UsageError(`cannot read signing "${spec}" — none, ssh, ssh:<file.pub>, openpgp:<KEYID>`);
}

function parseKV(args: string[]): [string, string][] {
  return args.map((a) => {
    const i = a.indexOf("=");
    if (i < 1) throw new UsageError(`expected key=value, got ${a}`);
    return [a.slice(0, i), a.slice(i + 1)];
  });
}

type Flags = Record<string, string | boolean | string[] | undefined>;

/** Applies --flags and key=value pairs onto an identity input. */
function applyChanges(input: IdentityInput, flags: Flags, kv: [string, string][]) {
  const extra: Record<string, string> = typeof input.git_extra === "object" && input.git_extra ? { ...input.git_extra } : {};
  const set = (k: string, v: string) => {
    const val = v === "" || v === "none" ? null : v;
    switch (k) {
      case "id": input.id = v; break;
      case "name": input.git_name = v; break;
      case "email": input.git_email = v; break;
      case "host": case "site": input.host = v; break;
      case "user": case "username": input.username = val; break;
      case "key": input.ssh_source = val ? "file" : "none"; input.ssh_key = val; input.ssh_pub = null; break;
      case "pass": input.ssh_source = val ? "pass" : "none"; input.pass_item = val; input.ssh_pub = null; break;
      case "vault": input.pass_vault = val; input.ssh_pub = null; break;
      case "agent": input.ssh_source = "agent"; input.ssh_agent = v === "default" ? null : val; break;
      case "pub":
        if (v.startsWith("ssh-") || v.startsWith("ecdsa-") || v.startsWith("sk-")) input.ssh_pub = v;
        else { input.ssh_key = v; input.ssh_pub = null; }
        if (input.ssh_source !== "agent") input.ssh_source = "agent";
        break;
      case "ssh": input.ssh_source = (v || "none") as IdentityInput["ssh_source"]; break;
      case "sign": Object.assign(input, parseSign(v)); break;
      case "gh": input.gh_user = v === "-" || v === "off" ? "-" : val; break;
      case "note": input.note = val; break;
      default:
        if (k.startsWith("git.")) {
          if (val === null) delete extra[k.slice(4)];
          else extra[k.slice(4)] = v;
        } else throw new UsageError(`unknown key "${k}" — use id name email host user key pass vault agent pub ssh sign gh note git.<key>`);
    }
  };
  const map: [string, string][] = [
    ["name", "name"], ["email", "email"], ["host", "host"], ["user", "user"], ["key", "key"], ["pass", "pass"],
    ["vault", "vault"], ["agent", "agent"], ["pub", "pub"], ["sign", "sign"], ["gh", "gh"], ["note", "note"],
  ];
  // --agent with no value is impossible in parseArgs; `--agent default` means $SSH_AUTH_SOCK
  for (const [flag, key] of map) if (typeof flags[flag] === "string") set(key, flags[flag] as string);
  for (const s of (flags.set as string[] | undefined) ?? []) {
    const [[k, v]] = parseKV([s]) as [[string, string]];
    set(k.startsWith("git.") ? k : `git.${k}`, v);
  }
  for (const [k, v] of kv) set(k, v);
  input.git_extra = extra;
}

// ── output ──────────────────────────────────────────────────────────────────

async function printTable() {
  const ids = listIdentities();
  if (!ids.length) return console.log(dim("no identities yet — `mgit init` imports your current one, `mgit add` adds more"));
  const g = await globalUser();
  const matched = matchIdentity(g.email, g.name)?.id ?? null;
  const m = marks();
  const cells = ids.map((i) => identityCells(i, m, matched));
  const widths = layout(ID_COLS, cells, process.stdout.columns || 160);
  console.log(dim(row(ID_COLS.map((c) => c.title), ID_COLS, widths)).trimEnd());
  for (const c of cells) console.log(row(c, ID_COLS, widths).trimEnd());
}

function printChecks(id: string, checks: Check[]) {
  console.log(bold(id));
  for (const c of checks) {
    const mark = c.ok === true ? green("✔") : c.ok === false ? red("✖") : gray("·");
    console.log(`  ${mark} ${fit(c.name, 5)} ${c.ok === false ? c.detail : dim(c.detail)}`);
  }
}

function printResult(r: { done: string[]; warnings: string[] }) {
  for (const d of r.done) ok(d);
  for (const w of r.warnings) warn(w);
}

async function printStatus(asJson: boolean) {
  const st = await status(process.cwd());
  if (asJson) return console.log(JSON.stringify(st, null, 2));
  const g = st.global;
  const exp = g.expected;
  console.log(bold("Global"));
  console.log(`  ${g.identity ? green(`● ${g.identity}`) : yellow("○ no matching identity")}  ${g.name ?? dim("no name")} <${g.email ?? dim("no email")}>  ${dim(g.gpgsign ? `signs ${g.format ?? "openpgp"} ${g.signingkey ?? ""}` : "unsigned")}`);
  if (exp?.until) info(`timed: reverts to ${exp.previous ?? "(nothing)"} at ${fmtTime(exp.until)}`);
  for (const d of g.drift) warn(`changed outside mgit: ${d} — \`mgit use ${exp!.identity_id}\` puts it back`);
  console.log(bold("\nSSH per site") + dim(st.sshInclude ? "" : "  (Include missing from ~/.ssh/config — run mgit init)"));
  if (!st.sites.length) console.log(dim("  nothing pinned: ssh uses ~/.ssh/config as usual"));
  for (const s of st.sites) console.log(`  ${cyan("◐")} ${fit(s.scope, 18)} ${s.identity_id}  ${dim(s.label)}${s.until ? dim(`  until ${fmtTime(s.until)}`) : ""}`);
  if (st.repo) {
    const r = st.repo;
    const via = { local: "pinned here (mgit use --local)", rule: "matched by a rule", global: "global identity", env: "GIT_CONFIG env (mgit exec/shell)", other: r.emailOrigin ? `from ${tilde(r.emailOrigin)}` : "not set" }[r.via];
    console.log(bold(`\nThis repository`) + dim(`  ${tilde(r.root)}`));
    console.log(`  ${r.identity ? green(`● ${r.identity}`) : yellow("○ unknown")}  ${r.effective.name ?? ""} <${r.effective.email ?? ""}>  ${dim(via)}`);
    if (r.effective.sshCommand) console.log(dim(`  ssh: ${r.effective.sshCommand}`));
    for (const rem of r.remotes) console.log(dim(`  ${rem.name}: ${rem.url}`));
  }
  if (process.env.MGIT_IDENTITY) info(`this shell runs as ${bold(process.env.MGIT_IDENTITY)} (mgit shell/exec)`);
  console.log(dim(`\ndaemon ${st.daemon.alive ? `running (pid ${st.daemon.pid})` : "off — timed switches revert on the next mgit command; `mgit daemon install` to run it"}`));
}

async function show(ref: string, asJson: boolean) {
  const i = resolve(ref);
  if (asJson) return console.log(JSON.stringify({ ...i, git_extra: extras(i), rules: listRules().filter((r) => r.identity_id === i.id) }, null, 2));
  const l = (k: string, v: string | null | undefined) => console.log(`  ${dim(k.padEnd(10))}${v ?? dim("—")}`);
  console.log(bold(i.id) + dim(`  ${describe(i)}`));
  l("site", i.host);
  l("account", i.username);
  l("git", `${i.git_name} <${i.git_email}>`);
  l("ssh", sshLabel(i));
  if (i.ssh_source !== "none") l("alias", `git@${aliasHost(i)}:owner/repo.git`);
  l("signing", signLabel(i));
  l("gh", ghUser(i));
  for (const [k, v] of Object.entries(extras(i))) l(k, v);
  for (const r of listRules().filter((r) => r.identity_id === i.id)) l(`rule #${r.id}`, `${r.kind}:${r.pattern}`);
  l("fragment", tilde(fragPath(i.id)));
  l("note", i.note);
  if (i.last_used_at) l("last used", fmtTime(i.last_used_at));
}

// ── commands ────────────────────────────────────────────────────────────────

async function cmdInit(id: string | undefined, yes: boolean) {
  const g = await globalUser();
  const existing = matchIdentity(g.email, g.name);
  if (existing) info(`your current global identity is already saved as ${bold(existing.id)}`);
  else if (g.email && g.name) {
    const site = "github.com";
    const key = await currentKeyFor(site);
    const input: IdentityInput = {
      id: id ?? (g.email.split("@")[0]!.toLowerCase().replace(/[^a-z0-9._-]/g, "") || "default"),
      host: site,
      git_name: g.name,
      git_email: g.email,
      ssh_source: key ? "file" : "none",
      ssh_key: key,
      sign_format: g.gpgsign && g.signingkey ? ((g.format as SignFormat) ?? "openpgp") : "none",
      sign_key: g.gpgsign ? g.signingkey : null,
    };
    let i = await createIdentity(input);
    if (key) {
      info(`asking ${site} which account ${key} belongs to…`);
      const t = await sshTest(i, () => null);
      if (t.ok && t.user) i = (await editIdentity(i.id, { ...toInput(i), username: t.user })).identity;
      else warn(`could not log in to ${site} with ${key}: ${t.output.split("\n").pop()}`);
    }
    ok(`saved your current identity as ${bold(i.id)}: ${describe(i)}  ${dim(sshLabel(i))}`);
    await useIdentity(i.id, { parts: ["git"] }); // records it as active without changing anything
  } else warn("no global user.name / user.email to import; add identities with `mgit add`");

  if (!hasSshInclude()) {
    if (ask(`Add "Include ${tilde(SSH_INCLUDE)}" to the top of ~/.ssh/config so mgit can switch ssh keys?`, yes)) {
      const r = ensureSshInclude();
      syncFiles();
      ok(`ssh switching enabled${r.backup ? dim(` (backup: ${tilde(r.backup)})`) : ""}`);
    }
  } else info("ssh switching already enabled");
  const sites = [...new Set(listIdentities().map((i) => i.host))];
  const conflicts = sites.flatMap((s) => conflictingBlocks(s));
  if (conflicts.length) {
    console.log(`\n${yellow("!")} ~/.ssh/config pins keys for sites mgit now manages:\n${conflicts.map((c) => `    ${c}`).join("\n")}`);
    console.log(dim("  ssh tries those after mgit's key, so if mgit's key is ever rejected you would silently push as that account."));
    if (ask("Comment those IdentityFile lines out (mgit uninit restores them)?", yes)) ok(`disabled ${toggleConflicts(sites)} line(s)`);
  }
  console.log(dim("\nnext: mgit add <id> …   then   mgit use <id>   ·   mgit daemon install (optional)"));
}

async function cmdAdd(id: string | undefined, flags: Flags, kv: [string, string][]) {
  if (!id) throw new UsageError("usage: mgit add <id> --name … --email … (see mgit --help)");
  const input: IdentityInput = { id, git_name: "", git_email: "" };
  applyChanges(input, flags, kv);
  if (!input.git_name) input.git_name = promptFor("git user.name");
  if (!input.git_email) input.git_email = promptFor("git user.email");
  const i = await createIdentity(input);
  ok(`added ${bold(i.id)}: ${describe(i)}`);
  info(`ssh ${sshLabel(i)} · signing ${signLabel(i)}${i.ssh_source !== "none" ? ` · alias git@${aliasHost(i)}:owner/repo.git` : ""}`);
  if (i.ssh_source !== "none" && !flags["no-test"]) {
    const checks = await testIdentity(i);
    printChecks(i.id, checks);
    const sshC = checks.find((c) => c.name === "ssh");
    if (sshC?.ok && !i.username) {
      const user = sshC.detail.match(/greets (\S+)/)?.[1];
      if (user) {
        await editIdentity(i.id, { ...toInput(i), username: user });
        ok(`account detected: ${user}`);
      }
    }
  }
  console.log(dim(`\nswitch: mgit use ${i.id}   ·   one command: mgit exec ${i.id} -- git push`));
}

async function cmdClone(ref: string | undefined, src: string | undefined, dir: string | undefined) {
  if (!ref || !src) throw new UsageError("usage: mgit clone <id> <owner/repo | url> [dir]");
  const i = resolve(ref);
  const url = /^[\w.-]+\/[\w.-]+$/.test(src) ? `git@${i.host}:${src}.git` : src;
  const env = await childEnv(i);
  const args = ["git", "clone", url, ...(dir ? [dir] : [])];
  const p = Bun.spawn(args, { env, stdio: ["inherit", "inherit", "inherit"] });
  const code = await p.exited;
  if (code !== 0) process.exit(code);
  const target = resolvePath(dir ?? url.replace(/\.git$/, "").split(/[/:]/).pop()!);
  const root = repoRoot(target);
  if (root) {
    await setLocalInclude(root, fragPath(i.id));
    ok(`cloned into ${tilde(root)} and pinned it to ${bold(i.id)}`);
  }
}

async function cmdDoctor() {
  const lines: [boolean | null, string][] = [];
  const add = (okv: boolean | null, msg: string) => lines.push([okv, msg]);
  const gitv = await run(["git", "--version"]);
  add(gitv.ok, gitv.ok ? gitv.out : "git not found");
  add(has("ssh"), has("ssh") ? "ssh available" : "ssh not found");
  add(has("gpg") ? true : null, has("gpg") ? "gpg available" : "gpg not installed (only needed for openpgp signing)");
  add(has("gh") ? true : null, has("gh") ? "gh available" : "gh not installed (optional: account switching for GitHub CLI)");
  if (passInstalled()) add((await passLoggedIn()) ? true : passVaults().length ? false : null, (await passLoggedIn()) ? "pass-cli logged in" : "pass-cli not logged in (run `pass-cli login`)");
  else add(passVaults().length ? false : null, "pass-cli not installed (optional: Proton Pass keys)");
  add(hasSshInclude(), hasSshInclude() ? `~/.ssh/config includes ${tilde(SSH_INCLUDE)} first` : "~/.ssh/config does not include mgit's file first — run `mgit init`");
  const ids = listIdentities();
  for (const site of new Set(ids.map((i) => i.host))) {
    const pinned = getActive(site);
    for (const c of conflictingBlocks(site)) add(pinned ? false : null, `~/.ssh/config ${c}: ssh tries it after the pinned key; if the pinned key is rejected you silently become that account`);
  }
  for (const i of ids) {
    if (i.ssh_source === "file" && i.ssh_key && !existsSync(i.ssh_key.replace(/^~/, process.env.HOME ?? "~"))) add(false, `${i.id}: key ${i.ssh_key} is missing`);
    if (i.sign_format === "ssh" && i.ssh_source === "pass") add(null, `${i.id}: ssh signing with a Pass key works in mgit exec/shell; for global use set SSH_AUTH_SOCK to ${tilde((await agentState(i.pass_vault ?? DEFAULT_VAULT)).sock)}`);
  }
  for (const v of passVaults()) {
    const st = await agentState(v);
    add(st.alive, st.alive ? `Proton Pass agent "${v}": ${st.keys} keys` : `Proton Pass agent "${v}" is down (mgit use/test or the daemon starts it)`);
  }
  const st = await status(process.cwd());
  for (const d of st.global.drift) add(false, `global git changed outside mgit: ${d}`);
  const ds = await daemonStatus();
  add(ds.alive ? true : null, ds.alive ? `daemon running (pid ${ds.pid})` : "daemon off (optional: timed switches, Pass agents, API)");
  for (const [o, msg] of lines) console.log(`${o === true ? green("✔") : o === false ? red("✖") : gray("·")} ${o === null ? dim(msg) : msg}`);
  if (lines.some(([o]) => o === false)) process.exitCode = 1;
}

async function main() {
  const argv = process.argv.slice(2);

  // exec/shell take the rest of the line verbatim
  if (argv[0] === "exec" || argv[0] === "shell" || argv[0] === "x") {
    const [cmd, ref, ...rest] = argv;
    if (!ref) throw new UsageError(`usage: mgit ${cmd} <id>${cmd === "shell" ? "" : " -- <command…>"}`);
    const i = resolve(ref);
    const command = cmd === "shell" ? [process.env.SHELL || "/bin/zsh"] : rest[0] === "--" ? rest.slice(1) : rest;
    if (!command.length) throw new UsageError("usage: mgit exec <id> -- <command…>");
    const env = await childEnv(i);
    if (cmd === "shell") {
      env.MGIT_PS1_HINT = `[${i.id}]`;
      console.error(`${green("●")} shell as ${bold(i.id)} — ${describe(i)}. ${dim("exit to leave")}`);
    }
    const p = Bun.spawn(command, { env, stdio: ["inherit", "inherit", "inherit"] });
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => p.kill(sig));
    process.exit(await p.exited);
  }

  const { values: flags, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      yes: { type: "boolean", short: "y" },
      json: { type: "boolean" },
      local: { type: "boolean", short: "l" },
      for: { type: "string" },
      only: { type: "string" },
      lines: { type: "string", short: "n" },
      shell: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
      host: { type: "string" },
      site: { type: "string" },
      user: { type: "string" },
      key: { type: "string" },
      pass: { type: "string" },
      vault: { type: "string" },
      agent: { type: "string" },
      pub: { type: "string" },
      sign: { type: "string" },
      gh: { type: "string" },
      note: { type: "string" },
      set: { type: "string", multiple: true },
      "no-test": { type: "boolean" },
    },
  });
  if (flags.site && !flags.host) flags.host = flags.site;
  const [cmd, ...args] = positionals;
  const yes = !!flags.yes;

  if (flags.version) return console.log(pkg.version);
  if (flags.help || cmd === "help") return console.log(HELP);

  // timed switches revert here too, so they work without the daemon
  if (cmd !== "daemon") for (const m of await expireDue()) info(m);

  switch (cmd) {
    case undefined:
      if (process.stdin.isTTY && process.stdout.isTTY) return (await import("./ui/tui")).runTui();
      return printStatus(false);

    case "init":
      return cmdInit(args[0], yes);

    case "ls":
    case "list":
      if (flags.json) return console.log(JSON.stringify(listIdentities().map((i) => ({ ...i, git_extra: extras(i), active: getActive(GLOBAL)?.identity_id === i.id, pinned: getActive(i.host)?.identity_id === i.id })), null, 2));
      return printTable();

    case "status":
    case "whoami":
    case "st":
      return printStatus(!!flags.json);

    case "show":
    case "info":
      if (!args[0]) throw new UsageError("usage: mgit show <id>");
      return show(args[0], !!flags.json);

    case "new":
    case "create":
      return (await import("./wizard")).runWizard({ id: args[0], host: flags.host, name: flags.name, email: flags.email, user: flags.user });

    case "add":
      if (!args[0] && process.stdin.isTTY && process.stdout.isTTY) return (await import("./wizard")).runWizard({ host: flags.host, name: flags.name, email: flags.email, user: flags.user });
      return cmdAdd(args[0], flags, parseKV(args.slice(1)));

    case "edit":
    case "set": {
      const [ref, ...kv] = args;
      if (!ref) throw new UsageError("usage: mgit edit <id> [--flags] [key=value ...]");
      const i = resolve(ref);
      const input = toInput(i);
      applyChanges(input, flags, parseKV(kv));
      const { identity, reapplied } = await editIdentity(i.id, input);
      ok(`updated ${bold(identity.id)}: ${describe(identity)}${reapplied ? dim("  (re-applied to global git config)") : ""}`);
      return;
    }

    case "rm":
    case "remove":
    case "delete": {
      if (!args.length) throw new UsageError("usage: mgit rm <id...>");
      for (const ref of args) {
        const i = resolve(ref);
        if (!ask(`Delete identity ${i.id} (${describe(i)})? Its rules and pins go too; git config already written stays.`, yes)) continue;
        removeIdentity(i.id);
        ok(`deleted ${i.id}`);
      }
      return;
    }

    case "use":
    case "switch": {
      if (!args[0]) throw new UsageError("usage: mgit use <id> [--local] [--for 2h] [--only git,ssh,gh]");
      const parts = flags.only ? (flags.only.split(",").map((s) => s.trim()) as Part[]) : undefined;
      if (parts?.some((p) => !ALL_PARTS.includes(p))) throw new UsageError("--only takes git, ssh, gh");
      const r = await useIdentity(args[0], { local: !!flags.local, parts, ttlMs: flags.for ? parseDuration(flags.for) : undefined });
      printResult(r);
      if (flags.for && !(await daemonStatus()).alive) warn("daemon is off: the switch reverts on the first mgit command after that time (`mgit daemon install`)");
      return;
    }

    case "off":
    case "unuse":
      return ok(await off({ local: !!flags.local, site: args[0] }));

    case "env": {
      if (!args[0]) throw new UsageError("usage: mgit env <id> [--shell sh|fish|json]");
      const kind = (flags.json ? "json" : (flags.shell ?? (process.env.SHELL?.endsWith("fish") ? "fish" : "sh"))) as ShellKind;
      if (!["sh", "fish", "json"].includes(kind)) throw new UsageError("--shell takes sh, fish or json");
      const i = resolve(args[0]);
      try {
        await (await import("./core")).prepareKey(i);
      } catch (e) {
        console.error(`${yellow("!")} ${(e as Error).message}`);
      }
      return console.log(envScript(i, kind));
    }

    case "clone":
      return cmdClone(args[0], args[1], args[2]);

    case "test":
    case "check": {
      const targets = !args[0] || args[0] === "all" ? listIdentities() : args.map(resolve);
      let failed = false;
      const all: Record<string, Check[]> = {};
      for (const i of targets) {
        const checks = await testIdentity(i);
        all[i.id] = checks;
        failed ||= checks.some((c) => c.ok === false);
        if (!flags.json) printChecks(i.id, checks);
      }
      if (flags.json) console.log(JSON.stringify(all, null, 2));
      if (failed) process.exitCode = 1;
      return;
    }

    case "rule":
    case "rules": {
      const [sub, ...rest] = args;
      if (sub === "add") {
        const [ref, spec] = rest;
        if (!ref || !spec) throw new UsageError("usage: mgit rule add <id> <~/dir/ | dir:path | github.com/org | remote:host/org>");
        const r = addRule(ref, spec);
        ok(`rule #${r.id}: ${r.kind === "dir" ? `repos under ${r.pattern}` : `repos with a remote on ${r.pattern}`} → ${bold(r.identity_id)}`);
        return;
      }
      if (sub === "rm" || sub === "remove") {
        if (!rest[0]) throw new UsageError("usage: mgit rule rm <n>");
        removeRule(Number(rest[0]));
        return ok(`removed rule #${rest[0]}`);
      }
      const rules = listRules();
      if (flags.json) return console.log(JSON.stringify(rules, null, 2));
      if (!rules.length) return console.log(dim("no rules — mgit rule add <id> ~/work/   or   mgit rule add <id> github.com/acme"));
      for (const r of rules) console.log(`  ${dim(`#${r.id}`.padEnd(5))}${fit(r.identity_id, 16)} ${fit(r.kind, 7)} ${r.pattern}`);
      console.log(dim("\nlater rules win when several match; mgit use --local and mgit exec beat all rules"));
      return;
    }

    case "pass": {
      const [sub] = args;
      if (sub === "keys" || !sub) {
        const keys = await listSshKeys(flags.vault);
        if (flags.json) return console.log(JSON.stringify(keys, null, 2));
        if (!keys.length) return console.log(dim("no SSH key items found"));
        for (const k of keys) console.log(`  ${dim(fit(k.vault, 12))} ${k.title}`);
        console.log(dim(`\nuse one: mgit add <id> --pass "${keys[0]!.vault}/${keys[0]!.title}" …`));
        return;
      }
      if (sub === "agents") {
        const vaults = passVaults();
        if (!vaults.length) return console.log(dim("no identity uses Proton Pass"));
        for (const v of vaults) {
          const st = await agentState(v);
          console.log(`  ${st.alive ? green("●") : red("○")} ${fit(v, 16)} ${dim(tilde(st.sock))}${st.alive ? dim(`  ${st.keys} keys${st.pid ? `, pid ${st.pid}` : ""}`) : ""}`);
        }
        return;
      }
      if (sub === "stop") {
        for (const v of passVaults()) if (await stopAgent(v)) ok(`stopped Proton Pass agent for ${v}`);
        return;
      }
      throw new UsageError("usage: mgit pass keys [--vault V] | agents | stop");
    }

    case "doctor":
      return cmdDoctor();

    case "sync": {
      const r = syncFiles();
      return r.changed.length ? r.changed.forEach((c) => ok(c)) : info("everything already up to date");
    }

    case "export": {
      const doc = JSON.stringify(exportAll(), null, 2) + "\n";
      if (!args[0] || args[0] === "-") return void process.stdout.write(doc);
      mkdirSync(dirname(resolvePath(args[0])), { recursive: true });
      writeFileSync(args[0], doc);
      return ok(`exported ${listIdentities().length} identities to ${args[0]}`);
    }

    case "import": {
      if (!args[0]) throw new UsageError("usage: mgit import <file.json | ->");
      const text = args[0] === "-" ? await Bun.stdin.text() : readFileSync(args[0], "utf8");
      const r = await importAll(JSON.parse(text));
      ok(`imported: ${r.added.length} added, ${r.updated.length} updated, ${r.rules} rules`);
      for (const e of r.errors) warn(e);
      return;
    }

    case "backup": {
      const dest = resolvePath(args[0] ?? join(MGIT_HOME, "mgit.backup.db"));
      if (existsSync(dest)) (await import("node:fs")).unlinkSync(dest);
      snapshotTo(dest);
      return ok(`database copied to ${tilde(dest)}`);
    }

    case "log":
    case "logs": {
      const id = args[0] ? resolve(args[0]).id : undefined;
      for (const e of listEvents(Number(flags.lines) || 30, id).reverse()) {
        console.log(`  ${dim(fmtTime(e.ts))}  ${fit(e.kind, 7)} ${e.identity_id ? cyan(fit(e.identity_id, 14)) + " " : ""}${e.msg}`);
      }
      return;
    }

    case "uninit": {
      if (!ask("Remove mgit's Include from ~/.ssh/config and restore IdentityFile lines it disabled? Identities and the database stay.", yes)) return;
      ok(removeSshInclude() ? "removed the mgit Include from ~/.ssh/config" : "no mgit Include in ~/.ssh/config");
      const n = toggleConflicts(listIdentities().map((i) => i.host), true);
      if (n) ok(`restored ${n} IdentityFile line(s)`);
      return;
    }

    case "daemon": {
      const sub = args[0] ?? "status";
      if (sub === "run") return runDaemon();
      if (sub === "install") {
        const path = await installDaemon();
        await Bun.sleep(1500);
        const st = await daemonStatus();
        return st.alive ? ok(`daemon running (pid ${st.pid}) — ${dim(tilde(path))}`) : warn(`installed ${tilde(path)} but no heartbeat yet; check ${tilde(st.log)}`);
      }
      if (sub === "uninstall") return ok((await uninstallDaemon()) ? "daemon removed" : "daemon was not installed");
      if (sub === "status") {
        const st = await daemonStatus();
        if (flags.json) return console.log(JSON.stringify(st, null, 2));
        console.log(`${st.alive ? green("● running") : red("○ not running")}${st.pid ? dim(`  pid ${st.pid}`) : ""}`);
        const s = st.service;
        console.log(dim(s ? `${s.manager}: ${s.installed ? (s.loaded ? "installed and loaded" : "installed, not loaded") : "not installed"}  (${tilde(s.file)})` : "no launchd or systemd here"));
        console.log(dim(`api: curl --unix-socket ${tilde(st.sock)} http://mgit/status`));
        console.log(dim(`log: ${tilde(st.log)}`));
        return;
      }
      throw new UsageError("usage: mgit daemon install|uninstall|status|run");
    }

    default:
      throw new UsageError(`unknown command "${cmd}" — see mgit --help`);
  }
}

try {
  await main();
} catch (e) {
  if (e instanceof Error && e.message === "cancelled" && e.constructor.name === "Cancelled") process.exit(130);
  bad(e instanceof Error ? e.message : String(e));
  process.exit(e instanceof UsageError ? 2 : 1);
}
