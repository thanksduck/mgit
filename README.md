# mgit — many git identities, one switch

Keep any number of git accounts (GitHub, GitLab, Codeberg, self-hosted) as named
identities in SQLite, and switch everything that makes up "who you are" in one command:
`user.name` / `user.email`, the signing key (GPG or SSH), the SSH key used for each site,
and the `gh` CLI account. Or don't switch at all: spawn one shell, command or agent *as*
an identity while everything else stays put. Built on Bun, no runtime dependencies.
Proton Pass support is optional.

## Install

Prebuilt for macOS (Apple silicon) and Linux (x86-64 and arm64, glibc).

```bash
brew install thanksduck/tap/mgit
```

Or download a binary from [Releases](https://github.com/thanksduck/mgit/releases):

```bash
curl -fsSL "https://github.com/thanksduck/mgit/releases/latest/download/mgit-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/').tar.gz" | tar -xz
mv mgit ~/.local/bin/
```

It needs `git` and `ssh`; `gpg`, `gh` and Proton Pass `pass-cli` are optional.

## Use

```bash
mgit init                       # save your current global identity, enable ssh switching
mgit new                        # add an account step by step (see below)
mgit add work --name "Jane Doe" --email jane@acme.com --user jane-acme --key ~/.ssh/keys/acme --sign ssh
mgit add oss  --name Jane --email jane@hey.com --pass "SSH Keys/ssh: keys:janedoe" --sign openpgp:ABCD1234
mgit use work                   # global switch
mgit use oss --for 2h           # …and back to work in two hours
mgit use oss --local            # just this repository
mgit rule add work ~/Developer/acme/        # every repo under that folder
mgit rule add work github.com/acme          # every repo with an acme remote
mgit exec oss -- git push       # one command as oss, nothing else changes
mgit shell oss                  # a subshell as oss (for an agent, a terminal tab, …)
mgit                            # dashboard
```

## Adding an account step by step

`mgit new` (or `mgit add` with no arguments) asks one question at a time, like a project
scaffolder:

1. a new account (fresh keys) or one you already use (your keys)
2. the site: github.com, gitlab.com, codeberg.org, bitbucket.org or a self-hosted host
3. your name, email, username on the site and the identity id
4. the ssh key: **generate a new ed25519 key** in `~/.ssh/keys/<id>` with an optional
   passphrase (asked twice, and on macOS optionally saved in the Keychain), or pick a key file,
   a Proton Pass item or an agent key
5. signing: the same ssh key, **a new GPG ed25519 key** for that name and email, an existing
   GPG key, or none
6. a summary. Nothing is written until you confirm.

Then it saves the identity and gets the keys onto the account: the public key is copied to the
clipboard and the site's key page opened (GitHub, GitLab, Codeberg/Gitea), or, on GitHub, uploaded
with `gh` as that account (it offers to log `gh` in first). It logs in over ssh until the site
greets the right account, checks the signing key, and offers to switch to the identity.
Override where keys go with `MGIT_SSH_KEYS_DIR`.

## What an identity is

| Field | Example | Used for |
| --- | --- | --- |
| `id` | `work` | the name you switch by |
| site | `github.com` | which ssh host gets pinned; `gh` hostname |
| account | `jane-acme` | checked by `mgit test` (the site's ssh greeting), used for `gh` |
| name, email | `Jane Doe`, `jane@acme.com` | `user.name`, `user.email` |
| ssh key | `~/.ssh/keys/acme` · `pass:SSH Keys/ssh: keys:acme` · agent + `.pub` | which key ssh offers |
| signing | `none` · `ssh` (same key) · `ssh:~/k.pub` · `openpgp:KEYID` | `user.signingkey`, `gpg.format`, `commit/tag.gpgsign` |
| gh account | blank = account on GitHub sites · `-` = never | `gh auth switch` / `GH_TOKEN` |
| git extra | `core.editor=nvim` | any other git config the identity should carry |

SSH key sources:

- **file**: a private key on disk.
- **pass**: an SSH-key item in Proton Pass. The private key never touches disk. mgit runs
  `pass-cli ssh-agent` per vault on its own socket (`~/.mgit/agents/`) and points ssh at it,
  picking the key by its public half. `mgit pass keys` lists the items; in the TUI, `ctrl-p`
  in the SSH key field picks one.
- **agent**: any other agent (1Password, Secretive, the system agent). Give the `.pub` and,
  if it is not `$SSH_AUTH_SOCK`, the agent socket.

## Three ways to be someone

| | Changes | Scope | Best for |
| --- | --- | --- | --- |
| `mgit use <id>` | `~/.gitconfig`, `~/.mgit/ssh_config`, `gh` | every new git command | "I'm working as X today" |
| `mgit use <id> --local` / `mgit rule add` | `.git/config` include / `includeIf` | one repo / matching repos | client folders, orgs |
| `mgit exec` / `shell` / `env` / `clone` | nothing on disk | that process tree | agents, parallel work, one-offs |

Priority, highest first: `exec`/`shell`/`env` (`GIT_CONFIG_*` env beats every file) → `--local`
→ rules (later rules win) → global.

## How it works

- **Global git**: `git config --global` for the identity's keys. Keys only the previous
  identity set (its "git extra") are removed. `~/.gitconfig` may be a symlink (dotfiles); the
  target is edited.
- **SSH per site**: `mgit init` puts `Include ~/.mgit/ssh_config` at the very top of
  `~/.ssh/config` (a backup goes to `~/.ssh/config.mgit-backup`). That file pins the active
  identity's key for its site with `IdentitiesOnly yes`, and defines an alias for every
  identity: `git@github.com-work:acme/api.git` always uses work's key, whatever is active.
- **Fallback keys**: ssh adds `IdentityFile`s from *every* matching `Host` block, so a
  `Host github.com` block in your own config would be tried after mgit's key. If mgit's key
  were rejected, you'd silently push as that other account. `mgit init` offers to comment
  those lines out (`mgit uninit` restores them), and `mgit doctor` flags them. `mgit test`
  runs ssh with `-F /dev/null`, so it reports the key's real account and nothing else.
- **Per repo**: `use --local` adds `[include] path = ~/.mgit/git/<id>.gitconfig` to
  `.git/config`. The fragment holds user, signing and `core.sshCommand`, so later edits to the
  identity follow automatically. `mgit off --local` removes it.
- **Rules** are git's own `includeIf` (`gitdir:` and `hasconfig:remote.*.url:`), written to
  `~/.mgit/git/rules.gitconfig`. One include block at the end of `~/.gitconfig` points at it.
  mgit keeps the block last, so rules beat the global identity. Remote rules match ssh,
  `ssh://` and https URLs.
- **Spawning**: `GIT_AUTHOR_*`/`GIT_COMMITTER_*`, `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` (same
  precedence as `git -c`), `GIT_SSH_COMMAND` pinning the key, `GH_TOKEN` for the identity's
  `gh` account (fetched with `gh auth token --user`, never printed: `mgit env` emits
  `$(gh auth token …)`), and `SSH_AUTH_SOCK` for ssh signing with an agent key.
- **Daemon** (optional, `mgit daemon install`, launchd/systemd): reverts timed switches,
  keeps Proton Pass agents up, logs when something else rewrites the global identity,
  checkpoints the SQLite WAL, and serves a JSON API on `~/.mgit/mgit.sock` (mode 0600):

  ```bash
  curl --unix-socket ~/.mgit/mgit.sock http://mgit/status?cwd=$PWD
  curl --unix-socket ~/.mgit/mgit.sock http://mgit/identities
  curl --unix-socket ~/.mgit/mgit.sock http://mgit/identities/work/env
  curl --unix-socket ~/.mgit/mgit.sock -X POST http://mgit/use -d '{"id":"oss","for":"1h"}'
  curl --unix-socket ~/.mgit/mgit.sock -X POST http://mgit/identities/work/test
  ```

  Without the daemon everything still works. Timed switches revert on the next `mgit` command
  after their time, and Pass agents start on `use`/`test`/`exec`.

## Dashboard keys

| Key | Action |
| --- | --- |
| `↑↓` `j` `k` / wheel / click | select |
| `enter` / double-click | use globally |
| `l` / `L` | pin to the repository mgit was started in / unpin |
| `s` | open a shell as the identity, come back on `exit` |
| `t` | test: key, site greeting, signing key, gh login |
| `a` `e` `c` `d` | add, edit, copy, delete |
| `r` | add a rule (folder or remote) for the identity |
| `tab` | Identities · Rules · Log |

## Files

| Path | Contents |
| --- | --- |
| `~/.mgit/mgit.db` | identities, active pins, rules, history (SQLite, WAL) |
| `~/.mgit/mgit.backup.db` | consistent copy from `mgit backup` |
| `~/.mgit/ssh_config` | generated; included from `~/.ssh/config` |
| `~/.mgit/git/<id>.gitconfig` | generated per-identity fragment (local pins, rules) |
| `~/.mgit/git/rules.gitconfig` | generated `includeIf` rules |
| `~/.mgit/keys/<id>.pub` | public keys of Pass/agent identities |
| `~/.mgit/agents/` | Proton Pass agent sockets, pids, logs |
| `~/.mgit/logs/daemon.log` | daemon log |

`MGIT_HOME` moves all of it. `MGIT_SSH_CONFIG` and `GIT_CONFIG_GLOBAL` point mgit at other
ssh/git configs (used by the tests). `MGIT_PASS_VAULT` changes the default vault (`SSH Keys`).

**Backups**: `mgit export` prints identities and rules as JSON (names, emails, key paths,
public keys; no secrets). `mgit import` restores them. To back up the database itself, run
`mgit backup` first (a consistent single-file copy) and archive `~/.mgit` without
`~/.mgit/agents` and `mgit.sock`.

## Limits

- SSH signing with a Proton Pass key needs `SSH_AUTH_SOCK` pointing at mgit's Pass agent.
  `exec`/`shell`/`env` set it. For global use, point your shell's `SSH_AUTH_SOCK` there, or
  sign with GPG.
- `gh` keeps one active account per host; `use` switches it globally. `exec` gives the child
  its own `GH_TOKEN` instead.
- Credentials for HTTPS remotes (`credential.helper`) aren't switched; use SSH remotes, e.g.
  `git config --global url.git@github.com:.insteadOf https://github.com/`.

## Development

```bash
bun install
bun src/cli.ts --help
bun test && bun run typecheck
bun run install-bin            # compile to ~/.local/bin/mgit
bash scripts/e2e.sh dist/mgit  # end-to-end test in a throwaway HOME
MGIT_HOME=/tmp/m GIT_CONFIG_GLOBAL=/tmp/gc MGIT_SSH_CONFIG=/tmp/sc bun src/cli.ts ls   # scratch setup
```

## Releasing

1. Bump `version` in `package.json` and commit.
2. Tag and push: `git tag v0.2.0 && git push origin main v0.2.0`.

The release workflow builds and tests all three targets, publishes a GitHub release with
checksums, and updates `Formula/mgit.rb` in
[thanksduck/homebrew-tap](https://github.com/thanksduck/homebrew-tap) (needs the
`HOMEBREW_TAP_DEPLOY_KEY` secret: a write deploy key of the tap).
