/**
 * Small step-by-step prompts (text, password, confirm, select, spinner) in the style of
 * create-vite: one question at a time, answered questions collapse to a single line.
 * Raw-mode stdin, no dependencies. Ctrl-C or Esc throws `Cancelled`.
 */
import { bold, cyan, dim, fit, green, red, width, yellow } from "./ansi";
import { parseInput, type InputEvent } from "./input";

export class Cancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

interface Frame {
  lines: string[];
  /** where to leave the cursor (row inside `lines`, column); hidden when absent */
  cursor?: { row: number; col: number };
}

type Step<T> = { done: T } | void;
type Ev = Exclude<InputEvent, { type: "mouse" }>;

const out = process.stdout;

export const interactive = () => !!process.stdin.isTTY && !!out.isTTY;

function session<T>(draw: () => Frame, onEvent: (ev: Ev) => Step<T>, summary: (v: T | null) => string): Promise<T> {
  if (!interactive()) return Promise.reject(new Error("this needs an interactive terminal"));
  const inp = process.stdin;
  let row = 0; // cursor row inside the drawn block
  let drawn = 0;

  const paint = (f: Frame) => {
    const cols = Math.max(20, (out.columns || 80) - 1);
    const lines = f.lines.map((l) => (width(l) > cols ? fit(l, cols) : l));
    let s = drawn ? `${row ? `\x1b[${row}A` : ""}\r\x1b[J` : "";
    s += lines.join("\r\n");
    drawn = lines.length;
    row = drawn - 1;
    if (f.cursor) {
      const up = row - f.cursor.row;
      s += `${up > 0 ? `\x1b[${up}A` : ""}\r${f.cursor.col ? `\x1b[${f.cursor.col}C` : ""}\x1b[?25h`;
      row = f.cursor.row;
    } else s += "\x1b[?25l";
    out.write(s);
  };

  return new Promise<T>((resolve, reject) => {
    const finish = (text: string) => {
      inp.off("data", onData);
      inp.setRawMode(false);
      inp.pause();
      paint({ lines: [text] });
      out.write("\r\n\x1b[?25h");
    };
    const onData = (chunk: Buffer) => {
      for (const ev of parseInput(chunk.toString("utf8"))) {
        if (ev.type === "mouse") continue;
        if (ev.type === "key" && (ev.name === "ctrl-c" || ev.name === "escape" || ev.name === "ctrl-d")) {
          finish(summary(null));
          return reject(new Cancelled());
        }
        const r = onEvent(ev);
        if (r) {
          finish(summary(r.done));
          return resolve(r.done);
        }
      }
      paint(draw());
    };
    inp.setRawMode(true);
    inp.resume();
    inp.on("data", onData);
    paint(draw());
  });
}

const Q = cyan("?");
const DONE = green("✔");
const X = red("✖");
const answered = (message: string, value: string) => `${DONE} ${bold(message)} ${dim("·")} ${value}`;
const cancelled = (message: string) => `${X} ${bold(message)} ${dim("· cancelled")}`;

export interface TextOpts {
  message: string;
  /** prefilled, editable */
  initial?: string;
  /** shown dim when empty; Enter on empty input takes it as the answer */
  placeholder?: string;
  /** dim line under the input */
  hint?: string;
  /** return an error message to refuse the answer */
  validate?: (v: string) => string | undefined | null;
  mask?: boolean;
}

export function text(o: TextOpts): Promise<string> {
  let value = o.initial ?? "";
  let error: string | null = null;
  const shown = () => (o.mask ? "•".repeat([...value].length) : value);
  const prefix = () => `${Q} ${bold(o.message)} ${dim("›")} `;
  return session<string>(
    () => {
      const lines = [prefix() + (value ? shown() : o.placeholder ? dim(o.placeholder) : "")];
      if (error) lines.push(`  ${red(error)}`);
      else if (o.hint) lines.push(`  ${dim(o.hint)}`);
      return { lines, cursor: { row: 0, col: width(prefix() + shown()) } };
    },
    (ev) => {
      if (ev.type === "char") value += ev.ch;
      else if (ev.name === "backspace") value = [...value].slice(0, -1).join("");
      else if (ev.name === "ctrl-u") value = "";
      else if (ev.name === "ctrl-w") value = value.replace(/\S+\s*$/, "");
      else if (ev.name === "enter") {
        const v = (value.trim() || (o.mask ? "" : (o.placeholder ?? ""))).trim();
        const e = o.validate?.(o.mask ? value : v);
        if (e) {
          error = e;
          return;
        }
        return { done: o.mask ? value : v };
      }
      error = null;
    },
    (v) => (v === null ? cancelled(o.message) : answered(o.message, o.mask ? (v ? "•".repeat(Math.min(8, [...v].length)) : dim("none")) : v || dim("—"))),
  );
}

export const password = (o: Omit<TextOpts, "mask" | "initial" | "placeholder">) => text({ ...o, mask: true });

export function confirm(o: { message: string; initial?: boolean; hint?: string }): Promise<boolean> {
  let yes = o.initial ?? true;
  return session<boolean>(
    () => {
      const lines = [`${Q} ${bold(o.message)} ${dim("›")} ${yes ? cyan(bold("Yes")) : dim("Yes")} ${dim("/")} ${yes ? dim("No") : cyan(bold("No"))}`];
      if (o.hint) lines.push(`  ${dim(o.hint)}`);
      return { lines };
    },
    (ev) => {
      if (ev.type === "char") {
        const c = ev.ch.toLowerCase();
        if (c === "y") return { done: true };
        if (c === "n") return { done: false };
        if (c === "h" || c === "l") yes = !yes;
      } else if (["left", "right", "tab", "shift-tab", "up", "down"].includes(ev.name)) yes = !yes;
      else if (ev.name === "enter") return { done: yes };
    },
    (v) => (v === null ? cancelled(o.message) : answered(o.message, v ? "yes" : "no")),
  );
}

export interface Option<T> {
  value: T;
  label: string;
  hint?: string;
}

export function select<T>(o: { message: string; options: Option<T>[]; initial?: number; hint?: string }): Promise<T> {
  if (!o.options.length) return Promise.reject(new Error(`nothing to choose for "${o.message}"`));
  let idx = Math.min(Math.max(0, o.initial ?? 0), o.options.length - 1);
  const max = Math.max(3, (out.rows || 24) - 4);
  let top = 0;
  return session<T>(
    () => {
      if (idx < top) top = idx;
      if (idx >= top + max) top = idx - max + 1;
      const lines = [`${Q} ${bold(o.message)}${o.hint ? `  ${dim(o.hint)}` : ""}`];
      o.options.slice(top, top + max).forEach((opt, n) => {
        const on = top + n === idx;
        lines.push(`${on ? cyan("❯") : " "} ${on ? cyan(opt.label) : opt.label}${opt.hint ? `  ${dim(opt.hint)}` : ""}`);
      });
      if (o.options.length > max) lines.push(dim(`  ${idx + 1}/${o.options.length} · ↑↓ to scroll`));
      return { lines };
    },
    (ev) => {
      if (ev.type === "key") {
        if (ev.name === "up" || ev.name === "shift-tab") idx = (idx - 1 + o.options.length) % o.options.length;
        else if (ev.name === "down" || ev.name === "tab") idx = (idx + 1) % o.options.length;
        else if (ev.name === "home" || ev.name === "pageup") idx = 0;
        else if (ev.name === "end" || ev.name === "pagedown") idx = o.options.length - 1;
        else if (ev.name === "enter") return { done: o.options[idx]!.value };
      } else if (ev.ch === "k") idx = (idx - 1 + o.options.length) % o.options.length;
      else if (ev.ch === "j") idx = (idx + 1) % o.options.length;
      else if (/^[1-9]$/.test(ev.ch) && Number(ev.ch) <= o.options.length) idx = Number(ev.ch) - 1;
    },
    (v) => (v === null ? cancelled(o.message) : answered(o.message, o.options.find((x) => x.value === v)?.label ?? String(v))),
  );
}

/** Runs `work` behind a spinner line; leaves a ✔/✖ line. */
export async function spin<T>(message: string, work: () => Promise<T>, doneMsg?: (v: T) => string): Promise<T> {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let n = 0;
  const tty = out.isTTY;
  const draw = () => out.write(`\r\x1b[K${cyan(frames[n++ % frames.length]!)} ${message}`);
  if (tty) {
    out.write("\x1b[?25l");
    draw();
  }
  const timer = tty ? setInterval(draw, 80) : null;
  try {
    const v = await work();
    if (timer) clearInterval(timer);
    out.write(`${tty ? "\r\x1b[K" : ""}${DONE} ${doneMsg ? doneMsg(v) : message}\n`);
    return v;
  } catch (e) {
    if (timer) clearInterval(timer);
    out.write(`${tty ? "\r\x1b[K" : ""}${X} ${message}\n`);
    throw e;
  } finally {
    if (tty) out.write("\x1b[?25h");
  }
}

/** A titled block of lines, framed on the left. */
export function note(title: string, lines: string[]) {
  out.write(`\n${yellow("┌")} ${bold(title)}\n${lines.map((l) => `${yellow("│")} ${l}`).join("\n")}\n${yellow("└")}\n`);
}

/** Waits for Enter (Esc/ctrl-c cancels). */
export const pause = (message: string) =>
  session<true>(
    () => ({ lines: [`${Q} ${bold(message)} ${dim("(enter)")}`] }),
    (ev) => (ev.type === "key" && ev.name === "enter" ? { done: true } : undefined),
    (v) => (v === null ? cancelled(message) : `${DONE} ${bold(message)}`),
  );
