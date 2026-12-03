import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// paths.ts reads these at import time
const tmp = mkdtempSync(join(tmpdir(), "mgit-test-"));
process.env.MGIT_HOME = join(tmp, "m");
process.env.GIT_CONFIG_GLOBAL = join(tmp, "gitconfig");
process.env.MGIT_SSH_CONFIG = join(tmp, "ssh_config");

const { remoteGlobs, renderConfig, normalizeDir } = await import("../src/git");
const { parseDuration } = await import("../src/proc");
const core = await import("../src/core");

describe("rules", () => {
  test("remote patterns expand to ssh, ssh:// and https globs", () => {
    expect(remoteGlobs("github.com/acme")).toEqual(["git@github.com:acme/**", "ssh://git@github.com/acme/**", "https://github.com/acme/**"]);
    expect(remoteGlobs("git@gitlab.com:group/sub/*")).toEqual(["git@gitlab.com:group/sub/**", "ssh://git@gitlab.com/group/sub/**", "https://gitlab.com/group/sub/**"]);
    expect(() => remoteGlobs("acme")).toThrow();
  });

  test("dir rules get a trailing slash", () => {
    expect(normalizeDir("~/work")).toBe("~/work/");
  });

  test("parseRule tells dirs from remotes", () => {
    expect(core.parseRule("~/work")).toEqual({ kind: "dir", pattern: "~/work/" });
    expect(core.parseRule("github.com/acme")).toEqual({ kind: "remote", pattern: "github.com/acme" });
    expect(core.parseRule("dir:/srv/x")).toEqual({ kind: "dir", pattern: "/srv/x/" });
  });
});

test("renderConfig groups sections and quotes values", () => {
  const text = renderConfig(
    [["user.name", 'Jane "J" Doe'], ["user.email", "j@x.y"], ["url.git@github.com-work:.insteadOf", "https://github.com/acme/"]],
    "# h",
  );
  expect(text).toBe(
    '# h\n[user]\n\tname = "Jane \\"J\\" Doe"\n\temail = "j@x.y"\n[url "git@github.com-work:"]\n\tinsteadOf = "https://github.com/acme/"\n',
  );
});

test("parseDuration", () => {
  expect(parseDuration("30m")).toBe(1_800_000);
  expect(parseDuration("1h30m")).toBe(5_400_000);
  expect(() => parseDuration("soon")).toThrow();
});

describe("identities", () => {
  test("validation", async () => {
    await expect(core.normalize({ id: "Bad Id", git_name: "a", git_email: "a@b" })).rejects.toThrow();
    await expect(core.normalize({ id: "ok", git_name: "a", git_email: "nope" })).rejects.toThrow();
    const f = await core.normalize({ id: "ok", git_name: "A", git_email: "a@b.c", host: "https://GitLab.com/x" });
    expect(f.host).toBe("gitlab.com");
    expect(f.ssh_source).toBe("none");
  });

  test("env for a spawned process outranks config files", async () => {
    const i = await core.createIdentity({ id: "t1", git_name: "T One", git_email: "t1@x.y", sign_format: "openpgp", sign_key: "ABCD1234", git_extra: { "core.editor": "nvim" } });
    const env = core.envFor(i);
    expect(env.GIT_AUTHOR_EMAIL).toBe("t1@x.y");
    const keys = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, n) => env[`GIT_CONFIG_KEY_${n}`]);
    expect(keys).toContain("user.signingkey");
    expect(keys).toContain("core.editor");
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
  });
});
