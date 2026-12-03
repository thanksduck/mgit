import { GLOBAL, sshLabel, signLabel } from "../core";
import { listActive, listRules, type Identity } from "../db";
import { cyan, dim, green, type Col } from "./ansi";

export const ID_COLS: Col[] = [
  { title: " ", min: 1, max: 1 },
  { title: "ID", min: 6, max: 18 },
  { title: "SITE", min: 6, max: 22, drop: 3 },
  { title: "ACCOUNT", min: 6, max: 20 },
  { title: "NAME", min: 6, max: 22, drop: 4 },
  { title: "EMAIL", min: 10, max: 36 },
  { title: "SSH KEY", min: 6, max: 32, drop: 2 },
  { title: "SIGNING", min: 4, max: 24, drop: 1 },
  { title: "RULES", min: 3, max: 30, grow: true, drop: 5 },
];

export interface Marks {
  global: string | null;
  sites: Map<string, string>; // site → identity
  rules: Map<string, string[]>; // identity → patterns
}

export function marks(): Marks {
  const sites = new Map<string, string>();
  let global: string | null = null;
  for (const a of listActive()) {
    if (a.scope === GLOBAL) global = a.identity_id;
    else sites.set(a.scope, a.identity_id);
  }
  const rules = new Map<string, string[]>();
  for (const r of listRules()) rules.set(r.identity_id, [...(rules.get(r.identity_id) ?? []), r.pattern]);
  return { global, sites, rules };
}

export function identityCells(i: Identity, m: Marks, matchedGlobal: string | null): string[] {
  const isGlobal = (m.global ?? matchedGlobal) === i.id;
  const pinned = m.sites.get(i.host) === i.id;
  const mark = isGlobal ? green("●") : pinned ? cyan("◐") : dim("○");
  return [
    mark,
    isGlobal ? green(i.id) : i.id,
    i.host,
    i.username ?? dim("—"),
    i.git_name,
    i.git_email,
    pinned ? cyan(sshLabel(i)) : sshLabel(i),
    signLabel(i),
    (m.rules.get(i.id) ?? []).join(", ") || dim("—"),
  ];
}
