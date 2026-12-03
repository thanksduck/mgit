import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../package.json";
import {
  clearHeartbeat,
  daemonInfo,
  envFor,
  exportAll,
  expireDue,
  GLOBAL,
  heartbeat,
  passVaults,
  resolve,
  status,
  syncFiles,
  testIdentity,
  useIdentity,
  type Part,
} from "./core";
import { addEvent, db, getActive, getIdentity, listActive, listEvents, listIdentities, listRules } from "./db";
import { globalUser } from "./git";
import { agentState, ensureAgent } from "./pass";
import { LOG_DIR, MGIT_HOME, SOCK_PATH } from "./paths";
import { parseDuration, run } from "./proc";

const TICK_MS = 5000;
const CHECKPOINT_MS = 10 * 60_000;
const LOG_FILE = join(LOG_DIR, "daemon.log");

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

// ── HTTP API on a unix socket (0600: only this user) ───────────────────────

const json = (data: unknown, status = 200) => Response.json(data, { status });
const fail = (e: unknown, status = 400) => json({ error: e instanceof Error ? e.message : String(e) }, status);

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

function startApi() {
  if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
  const server = Bun.serve({
    unix: SOCK_PATH,
    routes: {
      "/health": () => json({ ok: true, pid: process.pid, version: pkg.version, home: MGIT_HOME }),
      "/identities": () => json(listIdentities()),
      "/identities/:id": (req) => {
        try {
          return json(resolve(req.params.id));
        } catch (e) {
          return fail(e, 404);
        }
      },
      "/identities/:id/env": (req) => {
        try {
          return json(envFor(resolve(req.params.id)));
        } catch (e) {
          return fail(e, 404);
        }
      },
      "/identities/:id/test": {
        POST: async (req) => {
          try {
            return json(await testIdentity(resolve(req.params.id)));
          } catch (e) {
            return fail(e, 404);
          }
        },
      },
      "/status": async (req) => json(await status(new URL(req.url).searchParams.get("cwd") ?? undefined)),
      "/active": () => json(listActive()),
      "/rules": () => json(listRules()),
      "/events": (req) => json(listEvents(Number(new URL(req.url).searchParams.get("n")) || 50)),
      "/export": () => json(exportAll()),
      "/use": {
        POST: async (req) => {
          const b = await body<{ id?: string; local?: boolean; cwd?: string; only?: Part[]; for?: string }>(req);
          if (!b.id) return fail("body needs {\"id\": \"<identity>\"}");
          try {
            return json(await useIdentity(b.id, { local: b.local, cwd: b.cwd, parts: b.only, ttlMs: b.for ? parseDuration(b.for) : undefined }));
          } catch (e) {
            return fail(e);
          }
        },
      },
      "/sync": { POST: () => json(syncFiles()) },
    },
    fetch: () => fail("not found — try /health, /identities, /status, /use", 404),
    error: (e) => fail(e, 500),
  });
  chmodSync(SOCK_PATH, 0o600);
  return server;
}

// ── supervisor loop ─────────────────────────────────────────────────────────

/** Runs in the foreground. Everything it does is also safe to skip: the CLI works without it. */
export async function runDaemon() {
  const other = daemonInfo();
  if (other.alive && other.pid !== process.pid) {
    console.error(`mgit daemon already running (pid ${other.pid})`);
    process.exit(0);
  }
  heartbeat();
  const server = startApi();
  const quit = () => {
    clearHeartbeat();
    server.stop(true);
    if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
    log("daemon stopped");
    process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  log(`daemon started, pid ${process.pid}, api unix:${SOCK_PATH}`);
  syncFiles();

  let lastDrift = "";
  let lastCheckpoint = Date.now();
  const agentDown = new Set<string>();
  for (;;) {
    try {
      heartbeat();
      for (const m of await expireDue()) log(m);

      // keep the Proton Pass agents up for identities that use them
      for (const vault of passVaults()) {
        if ((await agentState(vault)).alive) {
          agentDown.delete(vault);
          continue;
        }
        try {
          await ensureAgent(vault);
          log(`started Proton Pass agent for vault "${vault}"`);
          agentDown.delete(vault);
        } catch (e) {
          if (!agentDown.has(vault)) log(`Proton Pass agent for "${vault}": ${(e as Error).message}`);
          agentDown.add(vault);
        }
      }

      // notice when something else rewrote the global identity
      const want = getActive(GLOBAL);
      const exp = want ? getIdentity(want.identity_id) : null;
      if (exp) {
        const g = await globalUser();
        const drift = g.email !== exp.git_email || g.name !== exp.git_name ? `${g.name} <${g.email}>` : "";
        if (drift !== lastDrift) {
          if (drift) {
            log(`global git identity changed outside mgit: now ${drift}, expected ${exp.id}`);
            addEvent(exp.id, "drift", `global git is now ${drift}`);
          }
          lastDrift = drift;
        }
      }

      if (Date.now() - lastCheckpoint > CHECKPOINT_MS) {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); // keeps mgit.db self-contained for backups
        lastCheckpoint = Date.now();
      }
    } catch (e) {
      log(`tick failed: ${e instanceof Error ? e.message : e}`);
    }
    await Bun.sleep(TICK_MS);
  }
}

/** Calls the running daemon's API, or null when it is not up. */
export async function api<T>(path: string, init?: RequestInit): Promise<T | null> {
  if (!existsSync(SOCK_PATH)) return null;
  try {
    const res = await fetch(`http://mgit${path}`, { ...init, unix: SOCK_PATH } as RequestInit);
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

// ── service managers (same approach as tnl) ────────────────────────────────

async function sh(...cmd: string[]) {
  return run(cmd);
}

function selfCommand(): string[] {
  if (!Bun.main.startsWith("/$bunfs/")) return [process.execPath, Bun.main];
  const linked = process.execPath.replace(/\/Cellar\/mgit\/[^/]+\/bin\/mgit$/, "/bin/mgit");
  return [existsSync(linked) ? linked : process.execPath];
}

function serviceEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: [...new Set([dirname(selfCommand()[0]!), join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":"),
  };
  if (process.env.MGIT_HOME) env.MGIT_HOME = process.env.MGIT_HOME;
  return env;
}

interface Manager {
  name: string;
  file: string;
  install(): Promise<void>;
  uninstall(): Promise<void>;
  loaded(): Promise<boolean>;
}

const LABEL = "dev.mgit.daemon";
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const launchd: Manager = (() => {
  const file = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  const target = () => `gui/${process.getuid?.() ?? 501}/${LABEL}`;
  const plist = () => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${[...selfCommand(), "daemon", "run"].map((x) => `    <string>${xml(x)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(serviceEnv()).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>StandardOutPath</key><string>${xml(LOG_FILE)}</string>
  <key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict>
</plist>
`;
  const bootout = async () => {
    await sh("launchctl", "bootout", target());
    for (let i = 0; i < 50 && (await sh("launchctl", "print", target())).ok; i++) await Bun.sleep(100);
  };
  return {
    name: "launchd",
    file,
    async install() {
      writeFileSync(file, plist());
      await bootout();
      const res = await sh("launchctl", "bootstrap", target().slice(0, target().lastIndexOf("/")), file);
      if (!res.ok) throw new Error(`launchctl bootstrap failed: ${res.err}`);
    },
    uninstall: bootout,
    loaded: async () => (await sh("launchctl", "print", target())).ok,
  };
})();

const UNIT = "mgit-daemon.service";
const quote = (s: string) => (/[\s"\\]/.test(s) ? `"${s.replace(/(["\\])/g, "\\$1")}"` : s);

const systemd: Manager = (() => {
  const file = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "systemd", "user", UNIT);
  const unit = () => `[Unit]
Description=mgit identity daemon

[Service]
ExecStart=${[...selfCommand(), "daemon", "run"].map(quote).join(" ")}
${Object.entries(serviceEnv()).map(([k, v]) => `Environment=${quote(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=3
KillMode=process
StandardOutput=append:${LOG_FILE}
StandardError=append:${LOG_FILE}

[Install]
WantedBy=default.target
`;
  const ctl = (...args: string[]) => sh("systemctl", "--user", ...args);
  return {
    name: "systemd",
    file,
    async install() {
      writeFileSync(file, unit());
      await ctl("daemon-reload");
      const enable = await ctl("enable", UNIT);
      const start = await ctl("restart", UNIT);
      const failed = [enable, start].find((r) => !r.ok);
      if (failed) throw new Error(`systemctl --user failed: ${failed.err || "is a systemd user session available?"}`);
    },
    async uninstall() {
      await ctl("disable", "--now", UNIT);
      await ctl("daemon-reload");
    },
    loaded: async () => (await ctl("is-active", UNIT)).ok,
  };
})();

function manager(): Manager {
  if (process.platform === "darwin") return launchd;
  if (process.platform === "linux" && Bun.which("systemctl")) return systemd;
  throw new Error("no supported service manager here (launchd or systemd); run `mgit daemon run` under your own");
}

export async function installDaemon(): Promise<string> {
  const m = manager();
  mkdirSync(dirname(m.file), { recursive: true });
  await m.install();
  return m.file;
}

export async function uninstallDaemon(): Promise<boolean> {
  const m = manager();
  await m.uninstall();
  if (!existsSync(m.file)) return false;
  unlinkSync(m.file);
  return true;
}

export async function daemonStatus() {
  let service: { manager: string; file: string; installed: boolean; loaded: boolean } | null = null;
  try {
    const m = manager();
    service = { manager: m.name, file: m.file, installed: existsSync(m.file), loaded: await m.loaded() };
  } catch {}
  return { service, log: LOG_FILE, sock: SOCK_PATH, ...daemonInfo() };
}
