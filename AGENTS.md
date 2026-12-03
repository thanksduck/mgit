# Using mgit as an agent

mgit holds the user's git identities (name, email, signing key, ssh key per site, gh account).
Use it to act as the right account. Don't hand-edit `~/.gitconfig` or `~/.ssh/config`.

## Pick the least invasive tool

1. **One command as someone**: `mgit exec <id> -- <cmd>` (e.g. `mgit exec work -- git push`,
   `mgit exec oss -- gh pr create …`). Nothing on disk changes, so parallel agents can't
   step on each other. Prefer this.
2. **A session as someone**: `eval "$(mgit env <id>)"` in your shell. It exports
   `GIT_CONFIG_*`, `GIT_SSH_COMMAND`, author/committer vars and `GH_TOKEN` (via
   `$(gh auth token …)`, so the token is never printed).
3. **A new clone**: `mgit clone <id> owner/repo [dir]` clones with that key and pins the
   identity in the clone.
4. **This repo from now on**: `mgit use <id> --local`.
5. **Global switch** (`mgit use <id>`, `--for 2h` to auto-revert) changes the user's machine
   for every terminal. Only do this when the user asks for it.

## Adding identities

`mgit new` (and `mgit add` with no arguments) is an interactive wizard for people: it needs a
terminal and asks for passphrases. Agents use the flags instead, with keys that already exist:
`mgit add <id> --name … --email … --key ~/.ssh/keys/<id> --sign ssh`. Don't generate keys
or passphrases for the user unless they ask; suggest they run `mgit new` themselves.

## Read state (all support `--json`)

```bash
mgit status --json        # global identity, drift, pinned sites, and the identity in $PWD and why
mgit ls --json
mgit show <id> --json
mgit test <id> --json     # does the key log in as the expected account? signing key present? gh login?
mgit rule ls --json
```

When the daemon runs, the same data is on `~/.mgit/mgit.sock`
(`curl --unix-socket ~/.mgit/mgit.sock http://mgit/status?cwd=$PWD`).

## Rules

- Identity refs accept the id, a unique id prefix, the account name or the email.
- Before pushing, check `mgit status --json` → `.repo.identity`, or use `mgit exec`.
- `mgit test` failing on `ssh` means that key isn't on that account. Don't fall back to
  another identity; tell the user.
- Never print secrets: no `pass-cli item view` of private keys, no `gh auth token` to stdout.
  mgit reads only public keys from Proton Pass.
- If Proton Pass isn't logged in, the user runs `pass-cli login` themselves.
- Don't delete identities or rules unless the user asks.
