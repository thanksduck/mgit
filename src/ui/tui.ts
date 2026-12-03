import {
  addRule,
  childEnv,
  createIdentity,
  describe,
  editIdentity,
  extras,
  off,
  removeIdentity,
  removeRule,
  sshLabel,
  signLabel,
  status,
  testIdentity,
  toInput,
  useIdentity,
  type Check,
  type IdentityInput,
  type Status,
} from "../core";
import { listEvents, listIdentities, listRules, type Identity, type Rule, type SignFormat } from "../db";
import { ghUser } from "../gh";
import { listSshKeys } from "../pass";
import { tilde } from "../paths";
import { aliasHost } from "../ssh";
import { bgBar, bgSelect, bold, center, cyan, dim, fit, fmtTime, gray, green, inverse, layout, red, row, width, yellow } from "./ansi";
import { ID_COLS, identityCells, marks } from "./identities";
import { parseInput, type InputEvent } from "./input";

type Tab = "identities" | "rules" | "log";
const TABS: [Tab, string][] = [["identities", "Identities"], ["rules", "Rules"], ["log", "Log"]];

interface Field {
  key: string;
  label: string;
  value: string;
  hint: string;
}

type Modal =
  | { type: "confirm"; title: string; body: string[]; onYes: () => void }
  | { type: "form"; title: string; fields: Field[]; idx: number; error: string | null; submit: (v: Record<string, string>) => Promise<void> }
  | { type: "pick"; title: string; items: { label: string; value: string }[]; idx: number; back: Modal; onPick: (value: string) => void }
  | { type: "checks"; title: string; checks: Check[] | null };

interface Hit {
  y: number;
  x0: number;
  x1: number;
  fn: () => void;
}

const REFRESH_MS = 3000;
const DOUBLE_CLICK_MS = 450;

export async function runTui(): Promise<void> {
  const out = process.stdout;
  const inp = process.stdin;
  const cwd = process.cwd();

  let ids: Identity[] = listIdentities();
  let rules: Rule[] = listRules();
  let st: Status = await status(cwd);
  let tab: Tab = "identities";
  const sel: Record<Tab, number> = { identities: 0, rules: 0, log: 0 };
  const scroll: Record<Tab, number> = { identities: 0, rules: 0, log: 0 };
  let modal: Modal | null = null;
  let flash: { msg: string; kind: "ok" | "err" | "info"; until: number } | null = null;
  let busy = false;
  let hits: Hit[] = [];
  let lastClick = { key: "", at: 0 };
  let lastFrame = "";
  let refreshing = false;
  let suspended = false;

  const current = (): Identity | undefined => ids[sel.identities];

  async function refresh() {
    if (refreshing || suspended) return;
    refreshing = true;
    try {
      ids = listIdentities();
      rules = listRules();
      st = await status(cwd);
    } catch (e) {
      say(e instanceof Error ? e.message : String(e), "err");
    }
    refreshing = false;
    render();
  }

  function say(msg: string, kind: "ok" | "err" | "info" = "info", ms = 6000) {
    flash = { msg, kind, until: Date.now() + ms };
  }

  async function act(label: string, fn: () => Promise<string | void>) {
    if (busy) return;
    busy = true;
    say(`${label}…`, "info", 60_000);
    render();
    try {
      say((await fn()) ?? `${label}: done`, "ok");
    } catch (e) {
      say(e instanceof Error ? e.message : String(e), "err", 10_000);
    }
    busy = false;
    await refresh();
  }

  // ── actions ───────────────────────────────────────────────────────────────

  const resultMsg = (r: { done: string[]; warnings: string[] }) => [...r.done, ...r.warnings.map((w) => `! ${w}`)].join(" · ");

  function useGlobal() {
    const i = current();
    if (i) void act(`switching to ${i.id}`, async () => resultMsg(await useIdentity(i.id)));
  }

  function useLocal() {
    const i = current();
    if (!i) return;
    if (!st.repo) return say(`${tilde(cwd)} is not a git repository — start mgit inside one to pin an identity there`, "err");
    void act(`pinning ${i.id} in this repo`, async () => resultMsg(await useIdentity(i.id, { local: true, cwd })));
  }

  function unpinLocal() {
    if (!st.repo) return say("not inside a git repository", "err");
    void act("removing local override", () => off({ local: true, cwd }));
  }

  function runTest() {
    const i = current();
    if (!i) return;
    const m: Modal = { type: "checks", title: `Testing ${i.id}`, checks: null };
    modal = m;
    void testIdentity(i)
      .then((c) => (m.checks = c))
      .catch((e) => (m.checks = [{ name: "error", ok: false, detail: (e as Error).message }]))
      .finally(render);
  }

  function doDelete() {
    const i = current();
    if (!i) return;
    modal = {
      type: "confirm",
      title: `Delete ${i.id}?`,
      body: [describe(i), "", "Its rules and site pins are removed. Git config already written stays as it is."],
      onYes: () => void act(`deleting ${i.id}`, async () => (removeIdentity(i.id), `deleted ${i.id}`)),
    };
  }

  function deleteRuleSel() {
    const r = rules[sel.rules];
    if (!r) return;
    modal = {
      type: "confirm",
      title: `Remove rule #${r.id}?`,
      body: [`${r.kind}:${r.pattern} → ${r.identity_id}`],
      onYes: () => void act("removing rule", async () => (removeRule(r.id), `removed rule #${r.id}`)),
    };
  }

  function ruleForm() {
    const i = current();
    if (!i) return;
    const here = st.repo?.root ? `${tilde(st.repo.root).replace(/\/[^/]+$/, "")}/` : "~/work/";
    modal = {
      type: "form",
      title: `New rule for ${i.id}`,
      idx: 0,
      error: null,
      fields: [{ key: "spec", label: "Match", value: here, hint: "~/dir/ (repos below it) or github.com/org (remote)" }],
      submit: async (v) => {
        const r = addRule(i.id, v.spec!);
        say(`rule #${r.id}: ${r.kind}:${r.pattern} → ${i.id}`, "ok");
      },
    };
  }

  /** Leaves the alternate screen, runs a shell as the identity, comes back. */
  async function spawnShell() {
    const i = current();
    if (!i) return;
    let env: Record<string, string>;
    try {
      env = await childEnv(i);
    } catch (e) {
      return say((e as Error).message, "err");
    }
    suspended = true;
    detach();
    out.write(`${green("●")} shell as ${bold(i.id)} — ${describe(i)}. ${dim("exit to return to mgit")}\n`);
    const p = Bun.spawn([process.env.SHELL || "/bin/zsh"], { env, stdio: ["inherit", "inherit", "inherit"] });
    await p.exited;
    attach();
    suspended = false;
    lastFrame = "";
    say(`back from ${i.id}'s shell`, "info");
    await refresh();
  }

  // ── identity form ─────────────────────────────────────────────────────────

  function sshValue(i: Partial<Identity>): string {
    if (i.ssh_source === "file") return i.ssh_key ?? "";
    if (i.ssh_source === "pass") return `pass:${i.pass_vault}/${i.pass_item}`;
    if (i.ssh_source === "agent") return i.ssh_key ?? i.ssh_pub ?? "";
    return "";
  }

  function signValue(i: Partial<Identity>): string {
    if (!i.sign_format || i.sign_format === "none") return "none";
    return i.sign_key ? `${i.sign_format}:${i.sign_key}` : i.sign_format;
  }

  function identityForm(title: string, init: Partial<Identity>, editing?: Identity) {
    const f = (key: string, label: string, value: unknown, hint: string): Field => ({ key, label, value: value == null ? "" : String(value), hint });
    const ex = editing ? extras(editing) : {};
    modal = {
      type: "form",
      title,
      idx: 0,
      error: null,
      fields: [
        f("id", "Id", init.id, "short name: work, personal, acme"),
        f("host", "Site", init.host ?? "github.com", "github.com · gitlab.com · codeberg.org · git.company.com"),
        f("username", "Account", init.username, "login on that site (blank = detect on test)"),
        f("git_name", "Name", init.git_name, "git user.name"),
        f("git_email", "Email", init.git_email, "git user.email"),
        f("ssh", "SSH key", sshValue(init), "~/.ssh/key · pass:Vault/title (ctrl-p picks) · file.pub for an agent · blank"),
        f("agent", "Agent sock", init.ssh_source === "agent" ? (init.ssh_agent ?? "default") : "", "only for agent keys: socket path, or default"),
        f("sign", "Signing", signValue(init), "none · ssh · ssh:~/key.pub · openpgp:KEYID"),
        f("gh", "gh account", init.gh_user ?? "", "blank = Account on GitHub sites · - = never switch gh"),
        f("extra", "Git extra", Object.entries(ex).map(([k, v]) => `${k}=${v}`).join("; "), "key=value; key=value  e.g. core.editor=nvim"),
        f("note", "Note", init.note, "optional"),
      ],
      submit: async (v) => {
        const ssh = v.ssh!.trim();
        const agent = v.agent!.trim();
        const sign = v.sign!.trim();
        const input: IdentityInput = {
          id: v.id!,
          host: v.host,
          username: v.username,
          git_name: v.git_name!,
          git_email: v.git_email!,
          gh_user: v.gh,
          note: v.note,
          ssh_source: "none",
        };
        if (ssh.startsWith("pass:")) Object.assign(input, { ssh_source: "pass", pass_item: ssh.slice(5) });
        else if (agent || ssh.endsWith(".pub") || /^(ssh-|ecdsa-|sk-)/.test(ssh)) {
          Object.assign(input, { ssh_source: "agent", ssh_agent: agent === "default" ? null : agent || null });
          if (/^(ssh-|ecdsa-|sk-)/.test(ssh)) input.ssh_pub = ssh;
          else input.ssh_key = ssh;
          if (editing?.ssh_source === "agent" && ssh === (editing.ssh_key ?? editing.ssh_pub)) input.ssh_pub = editing.ssh_pub;
        } else if (ssh) Object.assign(input, { ssh_source: "file", ssh_key: ssh });
        if (editing?.ssh_source === "pass" && ssh === sshValue(editing)) input.ssh_pub = editing.ssh_pub; // no Pass round trip
        const m = sign.match(/^(none|ssh|openpgp|gpg|x509)(?::(.+))?$/);
        if (!m) throw new Error("signing: none, ssh, ssh:<file.pub> or openpgp:<KEYID>");
        input.sign_format = (m[1] === "gpg" ? "openpgp" : m[1]) as SignFormat;
        input.sign_key = m[2] ?? null;
        const extra: Record<string, string> = {};
        for (const part of v.extra!.split(";").map((s) => s.trim()).filter(Boolean)) {
          const k = part.indexOf("=");
          if (k < 1) throw new Error(`git extra "${part}" should be key=value`);
          extra[part.slice(0, k).trim()] = part.slice(k + 1).trim();
        }
        input.git_extra = extra;
        if (editing) {
          const { identity, reapplied } = await editIdentity(editing.id, input);
          say(`saved ${identity.id}${reapplied ? " and re-applied it globally" : ""}`, "ok");
        } else {
          const i = await createIdentity(input);
          ids = listIdentities();
          sel.identities = Math.max(0, ids.findIndex((x) => x.id === i.id));
          say(`added ${i.id} — t tests it, enter switches to it`, "ok");
        }
      },
    };
  }

  function pickPassKey(form: Extract<Modal, { type: "form" }>) {
    say("loading Proton Pass SSH keys…", "info", 30_000);
    render();
    listSshKeys()
      .then((keys) => {
        flash = null;
        if (!keys.length) return say("no SSH key items in Proton Pass", "err");
        modal = {
          type: "pick",
          title: "Proton Pass SSH keys",
          idx: 0,
          back: form,
          items: keys.map((k) => ({ label: `${dim(fit(k.vault, 12))} ${k.title}`, value: `pass:${k.vault}/${k.title}` })),
          onPick: (value) => {
            const fld = form.fields.find((x) => x.key === "ssh")!;
            fld.value = value;
            modal = form;
          },
        };
      })
      .catch((e) => say((e as Error).message, "err", 10_000))
      .finally(render);
  }

  // ── input ─────────────────────────────────────────────────────────────────

  const count = () => (tab === "identities" ? ids.length : tab === "rules" ? rules.length : 0);

  function move(d: number) {
    if (tab === "log") {
      scroll.log = Math.max(0, scroll.log + d);
      return;
    }
    const n = count();
    if (n) sel[tab] = Math.min(n - 1, Math.max(0, sel[tab] + d));
  }

  async function submitForm(m: Extract<Modal, { type: "form" }>) {
    try {
      busy = true;
      await m.submit(Object.fromEntries(m.fields.map((f) => [f.key, f.value])));
      modal = null;
      await refresh();
    } catch (e) {
      m.error = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
  }

  function modalKey(ev: InputEvent, k: string) {
    const m = modal!;
    if (m.type === "pick") {
      if (k === "escape" || k === "q") modal = m.back;
      else if (k === "up" || k === "k") m.idx = Math.max(0, m.idx - 1);
      else if (k === "down" || k === "j") m.idx = Math.min(m.items.length - 1, m.idx + 1);
      else if (k === "pageup") m.idx = Math.max(0, m.idx - 10);
      else if (k === "pagedown") m.idx = Math.min(m.items.length - 1, m.idx + 10);
      else if (k === "enter") m.onPick(m.items[m.idx]!.value);
      return;
    }
    if (k === "escape") return void (modal = null);
    if (m.type === "checks") {
      if (k === "q" || k === "enter" || k === "t") modal = null;
      return;
    }
    if (m.type === "confirm") {
      if (k === "y" || k === "enter") {
        modal = null;
        m.onYes();
      } else if (k === "n" || k === "q") modal = null;
      return;
    }
    if (busy) return;
    const field = m.fields[m.idx]!;
    if (ev.type === "char") field.value += ev.ch;
    else if (k === "backspace") field.value = [...field.value].slice(0, -1).join("");
    else if (k === "ctrl-u") field.value = "";
    else if (k === "ctrl-p" && field.key === "ssh") pickPassKey(m);
    else if (k === "tab" || k === "down") m.idx = (m.idx + 1) % m.fields.length;
    else if (k === "shift-tab" || k === "up") m.idx = (m.idx + m.fields.length - 1) % m.fields.length;
    else if (k === "enter") void submitForm(m).then(render);
  }

  function key(k: string) {
    if (k === "tab" || k === "right") return void (tab = TABS[(TABS.findIndex(([t]) => t === tab) + 1) % TABS.length]![0]);
    if (k === "shift-tab" || k === "left") return void (tab = TABS[(TABS.findIndex(([t]) => t === tab) + TABS.length - 1) % TABS.length]![0]);
    if (k === "1" || k === "2" || k === "3") return void (tab = TABS[Number(k) - 1]![0]);
    if (k === "q") return quit();
    if (k === "up" || k === "k") return move(-1);
    if (k === "down" || k === "j") return move(1);
    if (k === "pageup") return move(-10);
    if (k === "pagedown") return move(10);
    if (k === "home" || k === "g") return move(-1e9);
    if (k === "end" || k === "G") return move(1e9);
    if (k === "R") return void refresh();
    if (tab === "rules") {
      if (k === "d" || k === "delete") deleteRuleSel();
      return;
    }
    if (tab !== "identities") return;
    if (k === "enter" || k === " " || k === "u") return useGlobal();
    if (k === "l") return useLocal();
    if (k === "L") return unpinLocal();
    if (k === "t") return runTest();
    if (k === "s") return void spawnShell();
    if (k === "a") return identityForm("New identity", {});
    if (k === "r") return ruleForm();
    if (k === "d" || k === "delete") return doDelete();
    if (k === "e") {
      const i = current();
      if (i) identityForm(`Edit ${i.id}`, i, i);
    } else if (k === "c") {
      const i = current();
      if (i) identityForm(`Copy of ${i.id}`, { ...i, id: `${i.id}-copy`, username: null });
    }
  }

  function onEvent(ev: InputEvent) {
    if (ev.type === "mouse") {
      if (ev.kind === "wheelup" || ev.kind === "wheeldown") {
        if (!modal) move(ev.kind === "wheelup" ? -1 : 1);
        else if (modal.type === "pick") modalKey({ type: "key", name: ev.kind === "wheelup" ? "up" : "down" }, ev.kind === "wheelup" ? "up" : "down");
      } else if (ev.kind === "press") hits.find((h) => h.y === ev.y && ev.x >= h.x0 && ev.x < h.x1)?.fn();
      return;
    }
    const k = ev.type === "key" ? ev.name : ev.ch;
    if (k === "ctrl-c") return quit();
    if (modal) return modalKey(ev, k);
    key(k);
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  function header(W: number): string {
    let left = ` ${bold(cyan("mgit"))}  `;
    for (const [id, label] of TABS) {
      const x0 = width(left);
      left += tab === id ? inverse(bold(` ${label} `)) : dim(` ${label} `);
      hits.push({ y: 0, x0, x1: width(left), fn: () => void ((tab = id), (modal = null)) });
      left += " ";
    }
    const g = st.global;
    const who = g.identity ? `${dim("global")} ${green(g.identity)}` : `${dim("global")} ${yellow(g.email ?? "unset")}`;
    const d = `${dim("daemon")} ${st.daemon.alive ? green("● on") : gray("○ off")}`;
    let right = `${who}   ${d} `;
    if (width(left) + width(right) > W) right = `${who} `;
    if (width(left) + width(right) > W) right = "";
    return left + " ".repeat(Math.max(0, W - width(left) - width(right))) + right;
  }

  function footer(W: number, y: number): string {
    const keys: [string, string, string?][] =
      modal?.type === "form"
        ? [["tab", "next field"], ["enter", "save"], ["esc", "cancel", "escape"], ...(modal.fields[modal.idx]?.key === "ssh" ? [["^p", "pick from Pass", "ctrl-p"] as [string, string, string]] : [])]
        : modal?.type === "confirm"
          ? [["y", "yes"], ["n", "no"]]
          : modal?.type === "pick"
            ? [["↑↓", "select"], ["enter", "choose"], ["esc", "back", "escape"]]
            : modal?.type === "checks"
              ? [["esc", "close", "escape"]]
              : tab === "identities"
                ? [["↑↓", "select"], ["enter", "use globally"], ["l", "use in repo"], ["L", "unpin repo"], ["s", "shell as"], ["t", "test"], ["a", "add"], ["e", "edit"], ["c", "copy"], ["r", "rule"], ["d", "delete"], ["q", "quit"]]
                : tab === "rules"
                  ? [["↑↓", "select"], ["d", "delete rule"], ["tab", "next tab"], ["q", "quit"]]
                  : [["↑↓", "scroll"], ["tab", "next tab"], ["q", "quit"]];
    let line = " ";
    for (const [k, label, send] of keys) {
      const x0 = width(line);
      line += `${bold(k)} ${dim(label)}`;
      if (k !== "↑↓") hits.push({ y, x0, x1: width(line), fn: () => onEvent(send?.startsWith("ctrl") || send === "escape" ? { type: "key", name: send } : k.length === 1 ? { type: "char", ch: k } : { type: "key", name: send ?? k }) });
      line += "   ";
    }
    return bgBar(fit(line, W));
  }

  function statusLine(W: number): string {
    if (flash && Date.now() > flash.until) flash = null;
    if (flash) {
      const color = flash.kind === "err" ? red : flash.kind === "ok" ? green : yellow;
      return fit(` ${color(flash.kind === "err" ? "✖" : flash.kind === "ok" ? "✔" : "…")} ${flash.msg}`, W);
    }
    const parts: string[] = [];
    if (st.global.drift.length) parts.push(red(`global changed outside mgit: ${st.global.drift[0]}`));
    if (st.sites.length) parts.push(`ssh ${st.sites.map((s) => `${s.scope}→${cyan(s.identity_id)}`).join(" ")}`);
    if (st.repo) parts.push(`repo ${tilde(st.repo.root).split("/").pop()}: ${st.repo.identity ? green(st.repo.identity) : yellow(st.repo.effective.email ?? "?")} ${dim(`(${st.repo.via})`)}`);
    if (!st.sshInclude) parts.push(yellow("ssh switching off: run mgit init"));
    return fit(` ${parts.join(dim("  ·  ")) || dim(`${ids.length} identities`)}`, W);
  }

  function windowStart(t: Tab, selRow: number, h: number, total: number): number {
    if (selRow < scroll[t]) scroll[t] = selRow;
    if (selRow >= scroll[t] + h) scroll[t] = selRow - h + 1;
    scroll[t] = Math.max(0, Math.min(scroll[t], Math.max(0, total - h)));
    return scroll[t];
  }

  function rowHit(y: number, W: number, t: Tab, i: number, activate: () => void) {
    hits.push({
      y, x0: 0, x1: W,
      fn: () => {
        const id = `${t}:${i}`;
        const dbl = lastClick.key === id && Date.now() - lastClick.at < DOUBLE_CLICK_MS;
        lastClick = { key: id, at: Date.now() };
        sel[t] = i;
        if (dbl) activate();
      },
    });
  }

  const selectable = (line: string, selected: boolean, W: number) => (selected ? bgSelect(fit(cyan("▌") + line, W)) : fit(" " + line, W));

  function detail(i: Identity, W: number, h: number): string[] {
    const label = (s: string) => dim(s.padEnd(10));
    const ex = Object.entries(extras(i)).map(([k, v]) => `${k}=${v}`).join("  ");
    const lines = [
      dim(`── ${i.id} ${"─".repeat(Math.max(0, W - width(i.id) - 4))}`),
      ` ${label("commits")}${i.git_name} <${i.git_email}>   ${dim(`signing ${signLabel(i)}`)}`,
      ` ${label("ssh")}${sshLabel(i)}${i.ssh_source !== "none" ? dim(`   alias git@${aliasHost(i)}:owner/repo.git`) : ""}`,
      ` ${label("account")}${i.username ?? dim("unknown — t detects it")} on ${i.host}${ghUser(i) ? dim(`   gh ${ghUser(i)}`) : ""}`,
      ...(ex ? [` ${label("git")}${ex}`] : []),
      ...(i.note ? [` ${label("note")}${i.note}`] : []),
      ...listEvents(Math.max(0, h - 6), i.id).map((e) => ` ${label(e.kind)}${dim(fmtTime(e.ts))}  ${e.msg}`),
    ];
    return lines.slice(0, h).map((l) => fit(l, W));
  }

  function identitiesBody(W: number, y0: number, h: number): string[] {
    if (!ids.length) {
      const msg = ["No identities yet.", "", `${bold("a")} adds one   ·   ${bold("mgit init")} in a terminal imports your current git identity`];
      return [...Array(Math.max(0, Math.floor((h - msg.length) / 2))).fill(""), ...msg.map((m) => center(m, W))];
    }
    sel.identities = Math.min(sel.identities, ids.length - 1);
    const m = marks();
    const cells = ids.map((i) => identityCells(i, m, st.global.identity));
    const widths = layout(ID_COLS, cells, W - 2);
    const detailH = h >= 14 ? Math.min(10, Math.floor(h / 2.5)) : 0;
    const listH = Math.max(1, h - 1 - detailH);
    const first = windowStart("identities", sel.identities, listH, ids.length);
    const lines = [fit(" " + dim(row(ID_COLS.map((c) => c.title), ID_COLS, widths)), W)];
    for (let n = first; n < Math.min(ids.length, first + listH); n++) {
      rowHit(y0 + lines.length, W, "identities", n, useGlobal);
      lines.push(selectable(row(cells[n]!, ID_COLS, widths), n === sel.identities, W));
    }
    while (lines.length < 1 + listH) lines.push("");
    if (detailH) lines.push(...detail(ids[sel.identities]!, W, detailH));
    return lines;
  }

  function rulesBody(W: number, y0: number, h: number): string[] {
    if (!rules.length) {
      const msg = ["No rules.", "", "A rule picks an identity automatically by folder or remote, via git includeIf.", `On the Identities tab, ${bold("r")} adds one for the selected identity.`];
      return [...Array(Math.max(0, Math.floor((h - msg.length) / 2))).fill(""), ...msg.map((m) => center(m, W))];
    }
    sel.rules = Math.min(sel.rules, rules.length - 1);
    const lines = [fit(dim(`   ${"#".padEnd(5)}${"IDENTITY".padEnd(17)}${"KIND".padEnd(8)}MATCHES`), W)];
    const listH = h - 3;
    const first = windowStart("rules", sel.rules, listH, rules.length);
    for (let n = first; n < Math.min(rules.length, first + listH); n++) {
      const r = rules[n]!;
      rowHit(y0 + lines.length, W, "rules", n, deleteRuleSel);
      const what = r.kind === "dir" ? `repos under ${r.pattern}` : `remotes on ${r.pattern} (ssh and https)`;
      lines.push(selectable(` ${dim(`#${r.id}`.padEnd(5))}${fit(r.identity_id, 16)} ${fit(r.kind, 7)} ${what}`, n === sel.rules, W));
    }
    while (lines.length < h - 1) lines.push("");
    lines.push(fit(dim(" later rules win when several match · mgit use --local and mgit exec beat all rules"), W));
    return lines;
  }

  function logBody(W: number, h: number): string[] {
    const events = listEvents(200);
    scroll.log = Math.min(scroll.log, Math.max(0, events.length - h));
    return events.slice(scroll.log, scroll.log + h).map((e) => fit(`  ${dim(fmtTime(e.ts))}  ${fit(e.kind, 7)} ${e.identity_id ? cyan(fit(e.identity_id, 14)) + " " : ""}${e.msg}`, W));
  }

  function box(title: string, content: string[], w: number): string[] {
    const inner = w - 4;
    return [
      dim("╭─ ") + bold(title) + dim(` ${"─".repeat(Math.max(0, w - width(title) - 5))}╮`),
      ...content.map((c) => dim("│ ") + fit(c, inner) + dim(" │")),
      dim(`╰${"─".repeat(w - 2)}╯`),
    ];
  }

  function overlay(body: string[], W: number, y0: number): void {
    const m = modal;
    if (!m) return;
    const w = Math.max(20, Math.min(W - 2, m.type === "form" ? 96 : 80));
    let content: string[];
    const buttons: { label: string; ch: string }[] = [];
    if (m.type === "confirm") {
      buttons.push({ label: `${inverse(" y ")} Yes`, ch: "y" }, { label: `${inverse(" n ")} No`, ch: "n" });
      content = [...m.body, "", buttons.map((b) => b.label).join("     ")];
    } else if (m.type === "checks") {
      content = m.checks
        ? m.checks.map((c) => `${c.ok === true ? green("✔") : c.ok === false ? red("✖") : gray("·")} ${fit(c.name, 5)} ${c.ok === false ? c.detail : dim(c.detail)}`)
        : [dim("talking to the site, gpg and gh…")];
      content.push("", dim("esc to close"));
    } else if (m.type === "pick") {
      const h = Math.max(3, body.length - 6);
      const from = Math.max(0, Math.min(m.idx - Math.floor(h / 2), m.items.length - h));
      content = m.items.slice(from, from + h).map((it, n) => (from + n === m.idx ? bgSelect(fit(cyan("▌") + it.label, w - 4)) : ` ${it.label}`));
      content.push(dim(`${m.idx + 1}/${m.items.length}`));
    } else {
      content = m.fields.map((f, n) => {
        const active = n === m.idx;
        const value = active ? `${f.value}${inverse(" ")}` : f.value;
        const hint = active || !f.value ? dim(`  ${f.hint}`) : "";
        return `${active ? cyan("›") : " "} ${(active ? bold : dim)(f.label.padEnd(11))} ${value}${hint}`;
      });
      content.push("", m.error ? red(`✖ ${m.error}`) : busy ? yellow("saving…") : dim("↑↓ or tab to move · enter to save · esc to cancel"));
    }
    const lines = box(m.title, content, w);
    const top = Math.max(0, Math.floor((body.length - lines.length) / 2));
    const left = Math.max(0, Math.floor((W - w) / 2));
    lines.forEach((l, n) => {
      if (top + n < body.length) body[top + n] = fit(" ".repeat(left) + l, W);
    });
    let x = left + 2;
    for (const b of buttons) {
      hits.push({ y: y0 + top + lines.length - 2, x0: x, x1: x + width(b.label), fn: () => { onEvent({ type: "char", ch: b.ch }); render(); } });
      x += width(b.label) + 5;
    }
    if (m.type === "form") m.fields.forEach((_, n) => hits.push({ y: y0 + top + 1 + n, x0: left, x1: left + w, fn: () => void (m.idx = n) }));
  }

  function render() {
    if (suspended) return;
    const W = Math.max(20, out.columns || 80);
    const H = Math.max(6, out.rows || 24);
    hits = [];
    const bodyH = H - 4;
    const y0 = 2;
    let body = tab === "identities" ? identitiesBody(W, y0, bodyH) : tab === "rules" ? rulesBody(W, y0, bodyH) : logBody(W, bodyH);
    body = body.slice(0, bodyH);
    while (body.length < bodyH) body.push("");
    if (modal) hits = hits.filter((h) => h.y < y0);
    overlay(body, W, y0);
    const lines = [header(W), dim("─".repeat(W)), ...body, statusLine(W), footer(W, H - 1)];
    const frame = lines.map((l) => `${l}\x1b[0m\x1b[K`).join("\r\n");
    if (frame === lastFrame) return;
    lastFrame = frame;
    out.write(`\x1b[?2026h\x1b[H${frame}\x1b[?2026l`);
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  let finish!: () => void;
  const finished = new Promise<void>((r) => (finish = r));
  let closed = false;

  const onResize = () => {
    lastFrame = "";
    render();
  };
  const onData = (chunk: Buffer) => {
    try {
      for (const ev of parseInput(chunk.toString("utf8"))) {
        onEvent(ev);
        if (closed || suspended) return;
      }
      render();
    } catch (e) {
      restore();
      throw e;
    }
  };

  function attach() {
    out.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h");
    inp.setRawMode(true);
    inp.resume();
    inp.on("data", onData);
    out.on("resize", onResize);
  }

  function detach() {
    out.off("resize", onResize);
    inp.off("data", onData);
    inp.setRawMode(false);
    inp.pause();
    out.write("\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l");
  }

  function restore() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (!suspended) detach();
  }

  function quit() {
    restore();
    finish();
  }

  attach();
  process.once("SIGTERM", quit);
  process.once("exit", restore);
  const timer = setInterval(() => void refresh(), REFRESH_MS);
  render();
  await finished;
}
