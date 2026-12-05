#!/usr/bin/env bash
# End-to-end check in a throwaway HOME: identities, global switch, ssh include, rules,
# local pin, exec, timed switch, export/import. No network.
# Usage: scripts/e2e.sh <path-to-mgit>
set -euo pipefail

MGIT=$(realpath "${1:?path to the mgit binary}")
export HOME=$(mktemp -d)
unset GIT_CONFIG_GLOBAL MGIT_HOME MGIT_SSH_CONFIG
cd "$HOME"

step() { printf '\n== %s\n' "$*"; }
fail() { echo "FAIL: $*"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3: got '$1', expected '$2'"; }

mkdir -p .ssh/keys && chmod 700 .ssh
ssh-keygen -q -t ed25519 -N '' -f .ssh/keys/work -C work
ssh-keygen -q -t ed25519 -N '' -f .ssh/keys/oss -C oss
printf '[user]\n\tname = Old\n\temail = old@x.y\n' > .gitconfig
printf 'Host github.com\n  IdentityFile ~/.ssh/keys/oss\n' > .ssh/config

step "init"
"$MGIT" init old -y
head -2 .ssh/config | grep -q 'Include ~/.mgit/ssh_config' || fail "Include not first in ssh config"
grep -q 'mgit-disabled: IdentityFile' .ssh/config || fail "conflicting IdentityFile not disabled"

step "add"
"$MGIT" add work --name "W Work" --email w@acme.test --user w-acme --key ~/.ssh/keys/work --sign ssh --set core.editor=vi --no-test
"$MGIT" add oss --name "O Oss" --email o@oss.test --key ~/.ssh/keys/oss --sign none --gh - --no-test
"$MGIT" ls

step "use (global)"
"$MGIT" use work --only git,ssh
eq "$(git config --global user.email)" w@acme.test "global email"
eq "$(git config --global gpg.format)" ssh "gpg.format"
eq "$(git config --global core.editor)" vi "extra key"
# -F: ssh expands ~ from the passwd entry, not the sandboxed $HOME
ssh -F "$HOME/.mgit/ssh_config" -G github.com | grep '^identityfile' | head -1 | grep -q 'keys/work' || {
  ssh -V; cat .mgit/ssh_config; ssh -F "$HOME/.mgit/ssh_config" -G github.com 2>&1 | grep -iE 'identit|error|bad' || true
  fail "github.com not pinned to work"
}
# an mgit-tagged ssh (core.sshCommand, exec) brings its own key; the pinned one must step aside
if ssh -G -o Tag=x localhost >/dev/null 2>&1; then
  ssh -F "$HOME/.mgit/ssh_config" -G -o Tag=mgit -i ~/.ssh/keys/oss github.com | grep -q 'keys/work' && fail "pinned key joins an mgit-tagged ssh"
fi
"$MGIT" use oss --only git
[ -z "$(git config --global core.editor || true)" ] || fail "extra key of previous identity not removed"
"$MGIT" use work --only git

step "rules"
mkdir -p src/oss/lib src/org/app
git -C src/oss/lib init -q
git -C src/org/app init -q && git -C src/org/app remote add origin git@github.com:someorg/app.git
"$MGIT" rule add oss ~/src/oss/
"$MGIT" rule add oss github.com/someorg
eq "$(git -C src/oss/lib config user.email)" o@oss.test "dir rule"
eq "$(git -C src/org/app config user.email)" o@oss.test "remote rule"
tail -3 .gitconfig | grep -q 'rules.gitconfig' || fail "rules include not last in ~/.gitconfig"

step "local pin"
(cd src/org/app && "$MGIT" use work --local)
eq "$(git -C src/org/app config user.email)" w@acme.test "local pin beats rule"
(cd src/org/app && "$MGIT" off --local)
eq "$(git -C src/org/app config user.email)" o@oss.test "unpinned"

step "exec"
out=$(cd src/oss/lib && "$MGIT" exec work -- git config user.email)
eq "$out" w@acme.test "exec beats rule"
(cd src/oss/lib && "$MGIT" exec work -- sh -c 'git -c commit.gpgsign=false commit -q --allow-empty -m t')
eq "$(git -C src/oss/lib log -1 --format=%ae)" w@acme.test "commit author under exec"

step "timed switch"
"$MGIT" use oss --only git --for 1s
eq "$(git config --global user.email)" o@oss.test "timed switch applied"
sleep 2
"$MGIT" status >/dev/null
eq "$(git config --global user.email)" w@acme.test "timed switch reverted"

step "export / import / backup"
"$MGIT" export "$HOME/exp.json"
"$MGIT" rm oss -y
"$MGIT" import "$HOME/exp.json"
"$MGIT" show oss >/dev/null
"$MGIT" backup
[ -s .mgit/mgit.backup.db ] || fail "no backup db"

step "uninit"
"$MGIT" uninit -y
grep -q 'Include ~/.mgit' .ssh/config && fail "Include still there"
grep -q '^  IdentityFile ~/.ssh/keys/oss' .ssh/config || fail "IdentityFile not restored"

echo; echo "e2e OK"
