export interface RunResult {
  ok: boolean;
  code: number;
  out: string;
  err: string;
}

export interface RunOpts {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
}

/** Runs a command without a shell; never throws (a missing binary is `ok: false`). */
export async function run(cmd: string[], opts: RunOpts = {}): Promise<RunResult> {
  try {
    const proc = Bun.spawn(cmd, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : undefined,
      stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: opts.timeoutMs,
    });
    const [out, err, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    return { ok: code === 0, code, out: out.trim(), err: err.trim() };
  } catch (e) {
    return { ok: false, code: -1, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}

export function runSync(cmd: string[], opts: Omit<RunOpts, "stdin" | "timeoutMs"> = {}): RunResult {
  try {
    const r = Bun.spawnSync(cmd, { cwd: opts.cwd, env: opts.env ? { ...process.env, ...opts.env } : undefined, stdin: "ignore" });
    return { ok: r.exitCode === 0, code: r.exitCode ?? -1, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
  } catch (e) {
    return { ok: false, code: -1, out: "", err: e instanceof Error ? e.message : String(e) };
  }
}

export const has = (bin: string) => !!Bun.which(bin);

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `30m`, `2h`, `1d`, `90s`, `1h30m` → ms */
export function parseDuration(s: string): number {
  const re = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)/gy;
  let total = 0;
  let m: RegExpExecArray | null;
  let end = 0;
  while ((m = re.exec(s.trim()))) {
    total += Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as "ms"];
    end = re.lastIndex;
  }
  if (!total || end !== s.trim().length) throw new Error(`cannot read duration "${s}" — use e.g. 30m, 2h, 1d`);
  return total;
}
