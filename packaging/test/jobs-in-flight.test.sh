#!/usr/bin/env bash
#
# Tests for the inst.jobs refusal: the installer and the uninstaller refuse
# while the ANAS daemon has jobs running or waiting (operator ruling
# 2026-11-29: "Refuse is the right path"). Jobs live in the daemon's memory;
# stopping it ends a running job where it is and drops a waiting one, and
# nobody used to be told.
#
# jobs_in_flight answers three ways, like port_listening: none (0), some (1),
# could not check (2) — a check that could not run never says "none". The
# function is carried word for word by install.sh and uninstall.sh (the two
# scripts ship as separate files; the precedent is prefix_kind), and scenario
# 12 pins that the two copies are identical.
#
# The canned job replies are typed from the schema (packages/shared/src/
# schemas/jobs.ts; the {"data":[...]} envelope of GET /v1/jobs), so each case
# can hold exactly the statuses it needs. Scenario 13 reads a reply CAPTURED
# from a running daemon (fixtures/jobs-running.captured.json: a PVE 9.3 test
# node, 2026-11-29, `curl --unix-socket /run/anas/anasd.sock
# http://localhost/v1/jobs` while one cloud sync run was copying: a completed
# create, and the run as its TWO running jobs, the Run-now job and the
# runner's own, the second carrying a live `detail`).
#
# The workstation is never a target: nothing here installs or uninstalls
# anything. install.sh is sourced in ANAS_INSTALL_LIB_ONLY mode so only the
# read-only phase0_preflight (and, for the second ask, phase1_install up to
# its own refusal) runs; uninstall.sh is sourced in ANAS_UNINSTALL_LIB_ONLY
# mode and only the gate is called — the flow's root check stops any
# non-root run anyway. systemctl and curl are ALWAYS fakes recording into the
# scratch dir; the real node runs the parser (a pure function of stdin) or is
# pointed away to prove the third answer. A real (bound, listener-less) unix
# socket file stands in for the daemon's at the path ANASD_SOCKET names.
#
# Covers:
#   1. daemon not active -> none; curl was NOT called. No refusal. The
#      is-active exit status decides: 0 active, 3/4 none, anything else (1:
#      systemctl cannot reach the manager) could not check — never none.
#   2. daemon active, {"data":[]} -> none.
#   3. only completed/failed/cancelled jobs -> none.
#   4. one running + one queued + one completed -> some, count 2, both named
#      with operation and status, running first; the preflight FATAL carries
#      the sentence word for word, the tail indented six spaces like the job
#      lines; err (phase 1) and the uninstall gate keep it at column 0.
#   5. curl exits 7 -> could not check, naming the exit status; the socket
#      file missing -> could not check (curl not reached).
#   6. {"error":{...}}, an empty body, a non-JSON body, a data that is not
#      an array -> could not check, never none. Same for no node to parse.
#   6b. the S-cannot sentence splits on the daemon state: an unknown daemon
#      is never claimed to be running (both scripts); a reader that itself
#      fails names itself with its exit status instead of blaming the reply.
#   6c. classification is fail-closed: an entry that is not an object with a
#      string status -> could not check; a status the installer does not know
#      (Running, cancelling) -> in flight; list order running first, then the
#      others in reply order.
#   7. --interrupt-jobs: the some and the could-not-check answers warn
#      instead of refusing (both scripts).
#   8. --yes and --force alone do NOT skip the refusal.
#   9. the phase 1 second ask: none first, some second -> exit 1 before
#      save_prior_state: nothing written to the scratch PREFIX, no raw
#      systemctl call at all — save_prior_state's first one is is-enabled,
#      and phase 1 stops services with raw systemctl, never the
#      SYSTEMCTL_BIN fake — so the stub on PATH must stay untouched.
#   9b. the same window with --interrupt-jobs: the late job is a warning,
#      not silence, and the install proceeds.
#  10. uninstall: the refusal happens before any systemctl disable call (the
#      fake records its calls), and the gate sits above every act in the
#      flow.
#  11. the uninstall refusal sentence (its own wording of the same facts).
#  12. jobs_in_flight is identical in the two scripts, and both extracts are
#      proved non-empty first (an empty extract diffs clean).
#  13. a reply captured from a running daemon (fixtures, see the header).
#  14. the help text: the uninstall synopsis lists the flag, and both
#      scripts' description lines sit in the existing column.
#
#   bash packaging/test/jobs-in-flight.test.sh
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "${HERE}/.." && pwd)"

PASS=0
FAIL=0
ok()   { printf '  ok   %s\n' "$1"; PASS=$((PASS + 1)); }
bad()  { printf '  FAIL %s\n' "$1"; FAIL=$((FAIL + 1)); }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }
# The S-cannot sentence carries `systemctl status anasd` in backticks, and
# backticks still expand inside double quotes — so the sentences are matched
# WITHOUT eval: fin = grep a file, fin_not = its negation, sin = grep a
# captured string.
fin()     { if grep -qF -- "$3" "$2"; then ok "$1"; else bad "$1"; fi; }
fin_not() { if grep -qF -- "$3" "$2"; then bad "$1"; else ok "$1"; fi; }
sin()     { if printf '%s' "$2" | grep -qF -- "$3"; then ok "$1"; else bad "$1"; fi; }

WORK="$(mktemp -d -p "${ANAS_TEST_TMPDIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}" .scratch.XXXXXX)"
trap 'rm -rf "${WORK}"' EXIT

NODE_REAL="$(command -v node || true)"
[ -n "${NODE_REAL}" ] || { echo "jobs-in-flight.test: node not found on PATH" >&2; exit 1; }

# --- Fakes ------------------------------------------------------------------
# systemctl: records every call, answers with FAKE_SYSTEMCTL_RC
# (0 = anasd active, 3 = not active).
cat > "${WORK}/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "${FAKE_DIR}/systemctl.calls"
exit "${FAKE_SYSTEMCTL_RC:-0}"
EOF
# curl: records every call, replays FAKE_CURL_BODY, exits FAKE_CURL_RC.
cat > "${WORK}/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "${FAKE_DIR}/curl.calls"
[ -n "${FAKE_CURL_BODY:-}" ] && cat "${FAKE_CURL_BODY}"
exit "${FAKE_CURL_RC:-0}"
EOF
# curl for scenario 9: answers none the first time, the mixed set after.
cat > "${WORK}/curl-once" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "${FAKE_DIR}/curl.calls"
n=0
[ -f "${FAKE_DIR}/curl.n" ] && n="$(cat "${FAKE_DIR}/curl.n")"
n=$((n + 1)); echo "${n}" > "${FAKE_DIR}/curl.n"
if [ "${n}" -eq 1 ]; then cat "${FAKE_CURL_BODY1}"; else cat "${FAKE_CURL_BODY2}"; fi
EOF
# ss: nothing is listening (keeps the preflight port logic quiet).
cat > "${WORK}/ss" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "${WORK}/systemctl" "${WORK}/curl" "${WORK}/curl-once" "${WORK}/ss"

# A real socket FILE (bound, no listener — the fakes never connect), so the
# "socket exists" branch is exercised against a real -S test.
make_sock() {
  rm -f "$1"
  python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "$1"
}
SOCK="${WORK}/anasd.sock"
make_sock "${SOCK}"

# --- Canned replies (typed from the schema, see the header) ------------------
printf '{"data":[]}\n' > "${WORK}/body-none.json"
cat > "${WORK}/body-done.json" <<'EOF'
{"data":[
 {"id":"11111111-1111-4111-8111-111111111111","status":"completed","operation":"pool.list","progress":null,"createdAt":"2026-11-29T09:00:00.000Z","createdBy":"root@pam","startedAt":"2026-11-29T09:00:01.000Z","completedAt":"2026-11-29T09:00:02.000Z","result":null,"error":null},
 {"id":"22222222-2222-4222-8222-222222222222","status":"failed","operation":"scrub.start","progress":null,"createdAt":"2026-11-29T09:01:00.000Z","createdBy":"root@pam","startedAt":"2026-11-29T09:01:01.000Z","completedAt":"2026-11-29T09:01:02.000Z","result":null,"error":{"code":"EXEC_FAILED","message":"scrub refused"}},
 {"id":"33333333-3333-4333-8333-333333333333","status":"cancelled","operation":"replication.run","progress":null,"createdAt":"2026-11-29T09:02:00.000Z","createdBy":"root@pam","startedAt":"2026-11-29T09:02:01.000Z","completedAt":"2026-11-29T09:02:09.000Z","result":null,"error":null}
]}
EOF
# one running + one queued + one completed (running listed last on purpose:
# the answer must reorder it first).
cat > "${WORK}/body-mixed.json" <<'EOF'
{"data":[
 {"id":"11111111-1111-4111-8111-111111111111","status":"completed","operation":"pool.list","progress":null,"createdAt":"2026-11-29T09:00:00.000Z","createdBy":"root@pam","startedAt":"2026-11-29T09:00:01.000Z","completedAt":"2026-11-29T09:00:02.000Z","result":null,"error":null},
 {"id":"22222222-2222-4222-8222-222222222222","status":"queued","operation":"snapshot.create","progress":null,"createdAt":"2026-11-29T09:05:00.000Z","createdBy":"root@pam","startedAt":null,"completedAt":null,"result":null,"error":null},
 {"id":"33333333-3333-4333-8333-333333333333","status":"running","operation":"replication.run","progress":"42%","createdAt":"2026-11-29T09:04:00.000Z","createdBy":"root@pam","startedAt":"2026-11-29T09:04:05.000Z","completedAt":null,"result":null,"error":null}
]}
EOF
printf '{"error":{"code":"INTERNAL","message":"queue unavailable"}}\n' > "${WORK}/body-error.json"
: > "${WORK}/body-empty.json"
printf 'not json at all\n' > "${WORK}/body-notjson.json"
printf '{"data":{"a":1}}\n' > "${WORK}/body-dataobject.json"

# --- Harness ------------------------------------------------------------------
# ask_fn <script> : call jobs_in_flight directly; prints
#   RC=<rc> COUNT=<n> LIST=<list> WHY=<why> (list on its own lines).
ask_fn() {
  : > "${WORK}/curl.calls"
  ANAS_INSTALL_LIB_ONLY=1 ANAS_UNINSTALL_LIB_ONLY=1 \
  SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${ANASD_SOCKET:-${SOCK}}" \
  FAKE_DIR="${WORK}" FAKE_CURL_BODY="${FAKE_CURL_BODY:-}" FAKE_CURL_RC="${FAKE_CURL_RC:-0}" \
  FAKE_SYSTEMCTL_RC="${FAKE_SYSTEMCTL_RC:-0}" \
    bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?
      printf "RC=%s COUNT=%s WHY=%s DAEMON=%s LIST=%s\n" "${rc}" "${JOBS_IN_FLIGHT_COUNT}" "${JOBS_IN_FLIGHT_WHY}" "${JOBS_IN_FLIGHT_DAEMON}" "${JOBS_IN_FLIGHT_LIST}"' \
    "$1" 2>&1
}

# preflight <install.sh> [extra args]: run ONLY the read-only preflight.
LOG="${WORK}/preflight.log"
preflight() {
  local script="$1"; shift
  LOG="${WORK}/preflight.log"
  : > "${WORK}/curl.calls"; : > "${WORK}/systemctl.calls"
  ANAS_INSTALL_LIB_ONLY=1 \
  PREFIX="${WORK}/opt-anas" ANAS_ENV_FILE="${WORK}/etc-default-anas" TMPDIR="${WORK}" \
  SS_BIN="${WORK}/ss" SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${ANASD_SOCKET:-${SOCK}}" \
  FAKE_DIR="${WORK}" FAKE_CURL_BODY="${FAKE_CURL_BODY:-}" FAKE_CURL_RC="${FAKE_CURL_RC:-0}" \
  FAKE_SYSTEMCTL_RC="${FAKE_SYSTEMCTL_RC:-0}" \
    bash -c "source \"\$0\" $*; phase0_preflight" "${script}" >"${LOG}" 2>&1
}

# The S-some sentence (install wording), as the brief gives it verbatim.
S_SOME_HEAD='ANAS has 2 job(s) running or waiting:'
S_SOME_RUN='      replication.run (running)'
S_SOME_QUEUE='      snapshot.create (queued)'
S_SOME_TAIL_UP='Upgrading restarts the ANAS daemon, which ends a running job where it is and drops a waiting one. Wait for them to finish or cancel them, then run this again; or pass --interrupt-jobs to go ahead.'
S_SOME_TAIL_RM='Uninstalling stops the ANAS daemon, which ends a running job where it is and drops a waiting one. Wait for them to finish or cancel them, then run this again; or pass --interrupt-jobs to go ahead.'
S_CANNOT_UP='so it is not known what a restart would interrupt. Check `systemctl status anasd`, then run this again; or pass --interrupt-jobs to go ahead.'
S_CANNOT_RM='so it is not known what stopping it would interrupt. Check `systemctl status anasd`, then run this again; or pass --interrupt-jobs to go ahead.'

INSTALL="${PKG}/install.sh"
UNINSTALL="${PKG}/uninstall.sh"

# =============================================================================
echo "== 1. daemon not active: none, and curl was NOT called =="
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=3 ask_fn "${INSTALL}" > "${WORK}/a1.out"
check "install: rc 0 (none)"                   "grep -q 'RC=0' '${WORK}/a1.out'"
check "install: curl was NOT called"           "[ ! -s '${WORK}/curl.calls' ]"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=3 ask_fn "${UNINSTALL}" > "${WORK}/a2.out"
check "uninstall: rc 0 (none)"                 "grep -q 'RC=0' '${WORK}/a2.out'"
# And at the preflight level: no refusal at all with an inactive daemon.
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=3 preflight "${INSTALL}"
check "preflight: no 'ANAS has' entry"         "! grep -qF '${S_SOME_HEAD}' '${LOG}'"
check "preflight: no could-not-read entry"     "! grep -qF 'could not be read' '${LOG}'"

echo "== 1b. the is-active exit status decides (the rc-1 'Failed to connect to bus' answer) =="
check "rc 3: daemon state empty (seen not active)" "grep -qF 'DAEMON= LIST=' '${WORK}/a1.out'"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 ask_fn "${INSTALL}" > "${WORK}/a3.out"
check "rc 0 pins the daemon as running"        "grep -qF 'DAEMON=running' '${WORK}/a3.out'"
# rc 1 is what a real systemctl answers when it cannot reach the manager at
# all; treating any non-zero as "not active" let that say "no jobs" with the
# daemon up (review D1). Could not check, and curl is not reached.
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=1 ask_fn "${INSTALL}" > "${WORK}/a4.out"
check "rc 1: install says could not check"     "grep -q 'RC=2' '${WORK}/a4.out'"
check "rc 1: daemon state unknown"             "grep -qF 'DAEMON=unknown' '${WORK}/a4.out'"
check "rc 1: names the command and its status" "grep -qF '${WORK}/systemctl is-active exited 1' '${WORK}/a4.out'"
check "rc 1: curl was NOT called"              "[ ! -s '${WORK}/curl.calls' ]"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=1 ask_fn "${UNINSTALL}" > "${WORK}/a5.out"
check "rc 1: uninstall could not check too"    "grep -q 'RC=2' '${WORK}/a5.out'"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=4 ask_fn "${INSTALL}" > "${WORK}/a6.out"
check "rc 4 (no such unit): none"              "grep -q 'RC=0' '${WORK}/a6.out'"
check "rc 4: curl was NOT called"              "[ ! -s '${WORK}/curl.calls' ]"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=4 ask_fn "${UNINSTALL}" > "${WORK}/a7.out"
check "rc 4: uninstall none too"               "grep -q 'RC=0' '${WORK}/a7.out'"

echo "== 2. daemon active, {\"data\":[]}: none =="
FAKE_CURL_BODY="${WORK}/body-none.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}"
check "preflight: no 'ANAS has' entry"         "! grep -qF '${S_SOME_HEAD}' '${LOG}'"
check "preflight: no could-not-read entry"     "! grep -qF 'could not be read' '${LOG}'"
FAKE_CURL_BODY="${WORK}/body-none.json" ask_fn "${INSTALL}" > "${WORK}/b.out"
check "install: rc 0, count 0"                 "grep -q 'RC=0 COUNT=0' '${WORK}/b.out'"

echo "== 3. only completed/failed/cancelled jobs: none =="
FAKE_CURL_BODY="${WORK}/body-done.json" ask_fn "${INSTALL}" > "${WORK}/c1.out"
check "install: rc 0 (none)"                   "grep -q 'RC=0' '${WORK}/c1.out'"
FAKE_CURL_BODY="${WORK}/body-done.json" ask_fn "${UNINSTALL}" > "${WORK}/c2.out"
check "uninstall: rc 0 (none)"                 "grep -q 'RC=0' '${WORK}/c2.out'"
FAKE_CURL_BODY="${WORK}/body-done.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}"
check "preflight: no 'ANAS has' entry"         "! grep -qF '${S_SOME_HEAD}' '${LOG}'"

echo "== 4. running + queued + completed: some, count 2, running first =="
FAKE_CURL_BODY="${WORK}/body-mixed.json" ask_fn "${INSTALL}" > "${WORK}/d1.out"
check "install: rc 1 (some), count 2"          "grep -q 'RC=1 COUNT=2' '${WORK}/d1.out'"
check "both named with operation and status"   "grep -qF 'replication.run (running)' '${WORK}/d1.out' && grep -qF 'snapshot.create (queued)' '${WORK}/d1.out'"
check "completed not listed"                   "! grep -qF 'pool.list' '${WORK}/d1.out'"
check "running first"                          "[ \"\$(sed -n 's/.*LIST=//p' '${WORK}/d1.out' | head -n1)\" = 'replication.run (running)' ]"
check "queued second"                          "[ \"\$(awk '/LIST=/{sub(/.*LIST=/,\"\");print;while((getline l)>0)print l}' '${WORK}/d1.out' | tail -n1)\" = 'snapshot.create (queued)' ]"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}"
rc=$?
check "preflight refuses (non-zero exit)"      "[ ${rc} -ne 0 ]"
check "says the node was NOT modified"         "grep -qF 'preflight failed — the node was NOT modified' '${LOG}'"
check "S-some head word for word"              "grep -qF '${S_SOME_HEAD}' '${LOG}'"
check "running job line, six-space indent"     "grep -qF \"${S_SOME_RUN}\" '${LOG}'"
check "queued job line, six-space indent"      "grep -qF \"${S_SOME_QUEUE}\" '${LOG}'"
check "tail sentence word for word"            "grep -qF \"${S_SOME_TAIL_UP}\" '${LOG}'"
check "tail indented six spaces inside the list" "grep -qE '^      Upgrading restarts' '${LOG}'"
check "nothing written: no PREFIX"             "[ ! -e '${WORK}/opt-anas' ]"

echo "== 5. curl exits 7 / socket missing: could not check, never none =="
FAKE_CURL_RC=7 ask_fn "${INSTALL}" > "${WORK}/e1.out"
check "curl exit 7: rc 2 (could not check)"    "grep -q 'RC=2' '${WORK}/e1.out'"
check "names the exit status"                  "grep -qF '${WORK}/curl exited 7' '${WORK}/e1.out'"
FAKE_CURL_RC=7 FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}"
check "preflight refuses on could-not-check"   "grep -qF 'could not be read' '${LOG}'"
fin "S-cannot word for word (install)" "${LOG}" "${S_CANNOT_UP}"
check "preflight names the exit status"        "grep -qF '${WORK}/curl exited 7' '${LOG}'"
ANASD_SOCKET="${WORK}/no-such.sock" FAKE_SYSTEMCTL_RC=0 ask_fn "${INSTALL}" > "${WORK}/e2.out"
check "socket missing: rc 2"                   "grep -q 'RC=2' '${WORK}/e2.out'"
check "socket missing: names the socket"       "grep -qF 'the socket file ${WORK}/no-such.sock is missing' '${WORK}/e2.out'"
check "socket missing: curl was NOT called"    "[ ! -s '${WORK}/curl.calls' ]"
ANASD_SOCKET="${WORK}/no-such.sock" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}"
check "preflight refuses on a missing socket"  "grep -qF 'the socket file ${WORK}/no-such.sock is missing' '${LOG}'"
# A variable assignment preceding a FUNCTION call can persist in bash: clear
# the override so the scenarios below talk to the real scratch socket again.
unset ANASD_SOCKET FAKE_CURL_RC

echo "== 6. malformed replies: could not check, never none =="
for body in body-error.json body-empty.json body-notjson.json body-dataobject.json; do
  FAKE_CURL_BODY="${WORK}/${body}" ask_fn "${INSTALL}" > "${WORK}/f.out"
  check "${body}: rc 2 (could not check)"      "grep -q 'RC=2' '${WORK}/f.out'"
  check "${body}: says not the expected JSON"  "grep -qF 'the reply was not the expected JSON' '${WORK}/f.out'"
done
( ANAS_INSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${WORK}/no-node" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
  FAKE_CURL_BODY="${WORK}/body-mixed.json" \
  bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?; printf "RC=%s WHY=%s\n" "${rc}" "${JOBS_IN_FLIGHT_WHY}"' "${INSTALL}" > "${WORK}/f-node.out" 2>&1 )
check "no node to read it with: rc 2"          "grep -q 'RC=2' '${WORK}/f-node.out'"
check "names node as the reason"               "grep -qF 'to read the reply with' '${WORK}/f-node.out'"

echo "== 6b. the S-cannot sentence speaks to the daemon state it knows, and a failing reader names itself =="
S_CANNOT_UNKNOWN_UP='Whether the ANAS daemon is running could not be checked (%s), so it is not known what a restart would interrupt. Run this again once systemctl answers; or pass --interrupt-jobs to go ahead.'
S_CANNOT_UNKNOWN_RM='Whether the ANAS daemon is running could not be checked (%s), so it is not known what stopping it would interrupt. Run this again once systemctl answers; or pass --interrupt-jobs to go ahead.'
# systemctl missing: the check never learned whether the daemon runs, so the
# sentence may not claim it does.
why_missing="${WORK}/no-such-systemctl not found"
SYSTEMCTL_BIN="${WORK}/no-such-systemctl" ANAS_INSTALL_LIB_ONLY=1 CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
    bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?; jobs_refusal_message "${rc}"; echo' "${INSTALL}" > "${WORK}/u1.out" 2>&1
fin "install, unknown daemon: its own sentence, word for word" "${WORK}/u1.out" "$(printf "${S_CANNOT_UNKNOWN_UP}" "${why_missing}")"
fin_not "install, unknown daemon: no claim that it runs" "${WORK}/u1.out" 'The ANAS daemon is running'
# systemctl present but confused (the D1 exit status): same sentence.
ANAS_INSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
  FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=1 \
    bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?; jobs_refusal_message "${rc}"; echo' "${INSTALL}" > "${WORK}/u2.out" 2>&1
fin "install, systemctl exit 1: the unknown sentence too" "${WORK}/u2.out" \
  "$(printf "${S_CANNOT_UNKNOWN_UP}" "${WORK}/systemctl is-active exited 1")"
# The same through the uninstall gate, with its own wording.
SYSTEMCTL_BIN="${WORK}/no-such-systemctl" ANAS_UNINSTALL_LIB_ONLY=1 CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
    bash -c 'source "$0"; check_jobs_before_changes' "${UNINSTALL}" > "${WORK}/u3.out" 2>&1
fin "uninstall, unknown daemon: its own sentence, word for word" "${WORK}/u3.out" "$(printf "${S_CANNOT_UNKNOWN_RM}" "${why_missing}")"
fin_not "uninstall, unknown daemon: no claim that it runs" "${WORK}/u3.out" 'The ANAS daemon is running'
# The preflight entry itself, with the confused systemctl from 1b.
ANAS_INSTALL_LIB_ONLY=1 PREFIX="${WORK}/opt-anas" ANAS_ENV_FILE="${WORK}/etc-default-anas" \
  SS_BIN=true SYSTEMCTL_BIN=false NODE_BIN="${NODE_REAL}" CURL_BIN="${WORK}/curl" \
    bash -c 'source "$0"; phase0_preflight' "${INSTALL}" > "${WORK}/u4.out" 2>&1
fin "preflight entry uses the unknown sentence" "${WORK}/u4.out" \
  "$(printf "${S_CANNOT_UNKNOWN_UP}" 'false is-active exited 1')"
# A reader that itself fails names itself with its exit status (crashes and
# bad exits), never blames the reply; a reader that answers nonsense with rc 0
# keeps blaming the reply — that really is the reply's fault.
printf '#!/usr/bin/env bash\ncat >/dev/null; kill -SEGV $$\n' > "${WORK}/node-segv"
printf '#!/usr/bin/env bash\ncat >/dev/null; exit 1\n'       > "${WORK}/node-exit1"
printf '#!/usr/bin/env bash\ncat >/dev/null; echo junk; exit 0\n' > "${WORK}/node-junk"
chmod +x "${WORK}/node-segv" "${WORK}/node-exit1" "${WORK}/node-junk"
reader_out() {
  ANAS_INSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="$1" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" FAKE_SYSTEMCTL_RC=0 \
  FAKE_CURL_BODY="${WORK}/body-mixed.json" \
    bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?; printf "RC=%s WHY=%s\n" "${rc}" "${JOBS_IN_FLIGHT_WHY}"' "${INSTALL}" 2>&1
}
reader_out "${WORK}/node-segv"   > "${WORK}/r1.out"
reader_out "${WORK}/node-exit1"  > "${WORK}/r2.out"
reader_out "${WORK}/node-junk"   > "${WORK}/r3.out"
check "crashing reader: rc 2 (could not check)" "grep -q 'RC=2' '${WORK}/r1.out'"
check "crashing reader names itself, exit 139" "grep -qF '${WORK}/node-segv failed reading the reply (exit 139)' '${WORK}/r1.out'"
check "signalled answer does not blame the reply" "! grep -qF 'not the expected JSON' '${WORK}/r1.out'"
check "exiting reader names itself, exit 1"    "grep -qF '${WORK}/node-exit1 failed reading the reply (exit 1)' '${WORK}/r2.out'"
check "rc-0 junk reader still blames the reply" "grep -qF 'the reply was not the expected JSON' '${WORK}/r3.out'"

echo "== 6c. classification is fail-closed: only the three endings finish a job =="
printf '{"data":[null]}\n'                                             > "${WORK}/body-null-entry.json"
printf '{"data":[{"operation":"cloud.task.run"}]}\n'                    > "${WORK}/body-nostatus.json"
printf '{"data":[{"status":null,"operation":"cloud.task.run"}]}\n'      > "${WORK}/body-nullstatus.json"
printf '{"data":["running"]}\n'                                         > "${WORK}/body-stringentry.json"
printf '{"data":[{"status":"Running","operation":"replication.run"}]}\n' > "${WORK}/body-case.json"
printf '{"data":[{"status":"cancelling","operation":"cloud.task.run"}]}\n' > "${WORK}/body-cancelling.json"
cat > "${WORK}/body-order.json" <<'EOF'
{"data":[
 {"status":"queued","operation":"snapshot.create"},
 {"status":"cancelling","operation":"cloud.task.run"},
 {"status":"running","operation":"replication.run"},
 {"status":"completed","operation":"pool.list"},
 {"status":"failed","operation":"scrub.start"},
 {"status":"cancelled","operation":"replication.run"}
]}
EOF
# An entry the installer cannot classify (null, no status, a status that is
# not a string, an entry that is not an object) is COULD NOT CHECK — counting
# it as not-in-flight would call a job it cannot see finished (review D4).
for body in body-null-entry.json body-nostatus.json body-nullstatus.json body-stringentry.json; do
  FAKE_CURL_BODY="${WORK}/${body}" ask_fn "${INSTALL}" > "${WORK}/g1.out"
  check "${body}: rc 2 (could not check), never none" "grep -q 'RC=2' '${WORK}/g1.out'"
done
FAKE_CURL_BODY="${WORK}/body-null-entry.json" ask_fn "${UNINSTALL}" > "${WORK}/g2.out"
check "null entry: uninstall could not check too" "grep -q 'RC=2' '${WORK}/g2.out'"
# A status the installer does not know is IN FLIGHT (fail closed): only
# completed, failed and cancelled are trusted as endings. Case matters.
FAKE_CURL_BODY="${WORK}/body-case.json" ask_fn "${INSTALL}" > "${WORK}/g3.out"
check "status Running: in flight, count 1"     "grep -q 'RC=1 COUNT=1' '${WORK}/g3.out'"
check "its line keeps the reply's status word" "grep -qF 'replication.run (Running)' '${WORK}/g3.out'"
FAKE_CURL_BODY="${WORK}/body-cancelling.json" ask_fn "${INSTALL}" > "${WORK}/g4.out"
check "status cancelling: in flight, count 1"  "grep -q 'RC=1 COUNT=1' '${WORK}/g4.out'"
# List order: running first, the others in reply order.
FAKE_CURL_BODY="${WORK}/body-order.json" ask_fn "${INSTALL}" > "${WORK}/g5.out"
check "mixed body: rc 1, count 3 (three endings finish)" "grep -q 'RC=1 COUNT=3' '${WORK}/g5.out'"
got_list="$(awk '/LIST=/{sub(/.*LIST=/,"");print;while((getline l)>0)print l;exit}' "${WORK}/g5.out")"
want_list=$'replication.run (running)\nsnapshot.create (queued)\ncloud.task.run (cancelling)'
if [ "${got_list}" = "${want_list}" ]; then
  ok "running first, the others in reply order"
else
  bad "running first, the others in reply order"
  printf '   want: %s\n   got:  %s\n' "${want_list}" "${got_list}"
fi

echo "== 7. --interrupt-jobs: warn, no refusal =="
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}" --interrupt-jobs
check "some+flag: warning names the count"     "grep -qF -- '--interrupt-jobs: 2 job(s) will be ended by the daemon restart.' '${LOG}'"
check "some+flag: no S-some refusal"           "! grep -qF '${S_SOME_HEAD}' '${LOG}'"
FAKE_CURL_RC=7 FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}" --interrupt-jobs
check "cannot+flag: warning says going ahead"  "grep -qF -- \"--interrupt-jobs: the daemon's jobs could not be read (${WORK}/curl exited 7); going ahead.\" '${LOG}'"
check "cannot+flag: no S-cannot refusal"       "! grep -qF 'so it is not known what a restart would interrupt' '${LOG}'"
# The same through the uninstall gate (the flow's root check stops a
# non-root run of the whole script, so the gate is driven directly).
gate_out="$(ANAS_UNINSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
  FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 \
    bash -c 'source "$0" --interrupt-jobs; check_jobs_before_changes; echo PASSED' "${UNINSTALL}" 2>&1)"
sin "uninstall some+flag: warning" "${gate_out}" "--interrupt-jobs: 2 job(s) will be ended by stopping the daemon."
sin "uninstall some+flag: gate passes" "${gate_out}" "PASSED"
gate_out="$(ANAS_UNINSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
  FAKE_CURL_RC=7 FAKE_SYSTEMCTL_RC=0 \
    bash -c 'source "$0" --interrupt-jobs; check_jobs_before_changes; echo PASSED' "${UNINSTALL}" 2>&1)"
sin "uninstall cannot+flag: warning" "${gate_out}" "--interrupt-jobs: the daemon's jobs could not be read (${WORK}/curl exited 7); going ahead."
sin "uninstall cannot+flag: gate passes" "${gate_out}" "PASSED"

echo "== 8. --yes and --force alone do not skip the refusal =="
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}" --yes
check "--yes still refuses"                    "grep -qF '${S_SOME_HEAD}' '${LOG}' && ! grep -qF -- '--interrupt-jobs: 2 job(s)' '${LOG}'"
FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 preflight "${INSTALL}" --force
check "--force still refuses"                  "grep -qF '${S_SOME_HEAD}' '${LOG}' && ! grep -qF -- '--interrupt-jobs: 2 job(s)' '${LOG}'"

echo "== 9. the phase 1 second ask: a late job stops it before the first change =="
# Recording stubs FIRST on PATH (the install-rollback.test.sh pattern): this
# scenario pins the ORDER of the check, and a run that reached
# save_prior_state must be a FAILING test, not a test that pokes the real
# system — phase 1 stops services with RAW systemctl, never ${SYSTEMCTL_BIN},
# so checking the fake's log alone proves nothing. Every scratch-redirectable
# destination of phase 1 points into WORK. The pin: the refusal exits 1 with
# no `is-enabled` recorded (save_prior_state's first raw systemctl call) and
# no stop.
phase1_stub_bin() {
  local d="$1" _tool
  mkdir -p "${d}"
  for _tool in systemctl apt apt-get dpkg update-initramfs pveproxy service udevadm journalctl; do
    printf '#!/bin/sh\necho "%s $*" >> "${PHASE1_CALLS}"\nexit 0\n' "${_tool}" > "${d}/${_tool}"
    chmod +x "${d}/${_tool}"
  done
}
phase1_stub_bin "${WORK}/bin9"
[ "$(PATH="${WORK}/bin9:${PATH}" bash -c 'command -v systemctl')" = "${WORK}/bin9/systemctl" ] \
  || { echo "FATAL: systemctl stub not first on PATH" >&2; exit 1; }
rm -f "${WORK}/curl.n" "${WORK}/curl.calls" "${WORK}/systemctl.calls" "${WORK}/phase1.calls"
rm -rf "${WORK}/opt-anas"
PATH="${WORK}/bin9:${PATH}" ANAS_INSTALL_LIB_ONLY=1 \
PREFIX="${WORK}/opt-anas" ANAS_ENV_FILE="${WORK}/etc-default-anas" TMPDIR="${WORK}" \
SYSTEMD_DIR="${WORK}/sd" HOOK_DEST="${WORK}/md-hook" CACHE_HOOK_DEST="${WORK}/cache-hook" \
UDEV_RULES_DIR="${WORK}/udev" PVE_TEMPLATE_DIR="${WORK}/tpl/default" PVE_JS_DIR="${WORK}/js" \
PVE_TPL="${WORK}/index.tpl" \
SS_BIN="${WORK}/ss" PHASE1_CALLS="${WORK}/phase1.calls" \
SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl-once" \
NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
FAKE_CURL_BODY1="${WORK}/body-none.json" FAKE_CURL_BODY2="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 \
  bash -c 'source "$0"; rc=0; jobs_in_flight || rc=$?   # the preflight asked: none
    phase1_install' "${INSTALL}" >"${WORK}/i.log" 2>&1
rc=$?
check "phase 1 refuses (exit 1)"               "[ ${rc} -eq 1 ]"
check "heading names the late job"             "grep -qF 'stopped before changing ANAS — a job started since the first check:' '${WORK}/i.log'"
check "S-some sentence printed"                "grep -qF '${S_SOME_HEAD}' '${WORK}/i.log' && grep -qF \"${S_SOME_TAIL_UP}\" '${WORK}/i.log'"
check "err prints the tail at column 0 (not a list)" "grep -qE '^Upgrading restarts' '${WORK}/i.log'"
check "nothing written: no PREFIX"             "[ ! -e '${WORK}/opt-anas' ]"
check "no prior-state dir in the scratch TMPDIR" "[ -z \"\$(ls -d '${WORK}'/.anas-prior-state.* 2>/dev/null || true)\" ]"
check "save_prior_state's is-enabled NEVER called" "! grep -qF 'is-enabled' '${WORK}/phase1.calls'"
check "systemctl stop NEVER called (raw log)"  "! grep -qE ' stop' '${WORK}/phase1.calls'"

echo "== 9b. with --interrupt-jobs the late job WARNS at phase 1 (preflight saw none) =="
# Same stubbed PATH. save_prior_state is overridden with a tripwire so the
# run proves it PROCEEDED and stops there.
rm -f "${WORK}/curl.n" "${WORK}/phase1.calls"
PATH="${WORK}/bin9:${PATH}" ANAS_INSTALL_LIB_ONLY=1 \
PREFIX="${WORK}/opt-anas" ANAS_ENV_FILE="${WORK}/etc-default-anas" TMPDIR="${WORK}" \
SYSTEMD_DIR="${WORK}/sd" HOOK_DEST="${WORK}/md-hook" CACHE_HOOK_DEST="${WORK}/cache-hook" \
UDEV_RULES_DIR="${WORK}/udev" PVE_TEMPLATE_DIR="${WORK}/tpl/default" PVE_JS_DIR="${WORK}/js" \
PVE_TPL="${WORK}/index.tpl" \
SS_BIN="${WORK}/ss" PHASE1_CALLS="${WORK}/phase1.calls" \
SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl-once" \
NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
FAKE_CURL_BODY1="${WORK}/body-none.json" FAKE_CURL_BODY2="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 \
  bash -c 'source "$0" --interrupt-jobs; rc=0; jobs_in_flight || rc=$?   # the preflight asked: none
    save_prior_state() { echo REACHED-save_prior_state; exit 43; }
    phase1_install' "${INSTALL}" >"${WORK}/i2.log" 2>&1
rc=$?
check "phase 1 proceeds to its first act (tripwire exit)" "[ ${rc} -eq 43 ]"
check "S-warn line printed with the count"     "grep -qF -- '--interrupt-jobs: 2 job(s) will be ended by the daemon restart.' '${WORK}/i2.log'"
check "no refusal heading"                     "! grep -qF 'stopped before changing ANAS' '${WORK}/i2.log'"
check "no S-some refusal"                      "! grep -qF '${S_SOME_HEAD}' '${WORK}/i2.log'"

echo "== 10. uninstall: the refusal happens before any systemctl disable =="
rm -f "${WORK}/systemctl.calls"
out="$(ANAS_UNINSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${SOCK}" FAKE_DIR="${WORK}" \
  FAKE_CURL_BODY="${WORK}/body-mixed.json" FAKE_SYSTEMCTL_RC=0 \
    bash -c 'source "$0"; check_jobs_before_changes; echo SHOULD-NOT-REACH' "${UNINSTALL}" 2>&1)"
rc=$?
check "the gate refuses (exit 1)"              "[ ${rc} -eq 1 ]"
check "no systemctl disable was called"        "! grep -qF 'disable' '${WORK}/systemctl.calls'"
check "SHOULD-NOT-REACH not printed"           "! printf '%s' \"${out}\" | grep -q 'SHOULD-NOT-REACH'"
# And in the flow itself: the gate call sits above the first act.
gate_line="$(grep -n '^check_jobs_before_changes$' "${UNINSTALL}" | head -n1 | cut -d: -f1)"
disable_line="$(grep -n 'systemctl disable --now anasd anas' "${UNINSTALL}" | head -n1 | cut -d: -f1)"
check "the gate is called in the flow"         "[ -n \"${gate_line}\" ]"
check "the gate is above the first disable"    "[ -n \"${gate_line}\" ] && [ -n \"${disable_line}\" ] && [ \"${gate_line}\" -lt \"${disable_line}\" ]"
check "the gate is above the Uninstalling log line" \
  "[ \"${gate_line}\" -lt \"\$(grep -n 'log \"Uninstalling ANAS' '${UNINSTALL}' | head -n1 | cut -d: -f1)\" ]"

echo "== 11. the uninstall refusal sentence (its own wording) =="
sin "S-some head identical to install" "${out}" "${S_SOME_HEAD}"
sin "the list is indented six spaces" "${out}" "${S_SOME_RUN}"
sin "tail names the daemon stop" "${out}" "${S_SOME_TAIL_RM}"
printf '%s\n' "${out}" > "${WORK}/s11.out"
check "uninstall tail at column 0 (the gate is not a list)" "grep -qE '^Uninstalling stops' '${WORK}/s11.out'"
out2="$(ANAS_UNINSTALL_LIB_ONLY=1 SYSTEMCTL_BIN="${WORK}/systemctl" CURL_BIN="${WORK}/curl" \
  NODE_BIN="${NODE_REAL}" ANASD_SOCKET="${WORK}/no-such.sock" FAKE_DIR="${WORK}" \
  FAKE_SYSTEMCTL_RC=0 \
    bash -c 'source "$0"; check_jobs_before_changes; echo SHOULD-NOT-REACH' "${UNINSTALL}" 2>&1)"
sin "S-cannot: 'what stopping it would interrupt'" "${out2}" "${S_CANNOT_RM}"

echo "== 12. the function is identical in the two scripts =="
extract() { awk '/^# jobs_in_flight /{f=1} f{print} f&&/^\}$/{exit}' "$1"; }
ins_extract="$(extract "${INSTALL}")"
un_extract="$(extract "${UNINSTALL}")"
# An EMPTY extract diffs clean — the worst possible pass. Pin that both
# extracts actually hold the function before comparing them.
if printf '%s\n' "${ins_extract}" | grep -q '^jobs_in_flight() {$'; then
  ok "install extract holds jobs_in_flight"
else
  bad "install extract holds jobs_in_flight"
fi
if printf '%s\n' "${un_extract}" | grep -q '^jobs_in_flight() {$'; then
  ok "uninstall extract holds jobs_in_flight"
else
  bad "uninstall extract holds jobs_in_flight"
fi
if diff -u <(printf '%s\n' "${ins_extract}") <(printf '%s\n' "${un_extract}") > "${WORK}/func.diff" 2>&1; then
  check "jobs_in_flight is word-for-word identical in install.sh and uninstall.sh" "true"
else
  bad "jobs_in_flight is word-for-word identical in install.sh and uninstall.sh"
  cat "${WORK}/func.diff"
fi
# jobs_in_flight reads the socket through daemon_get (cr5.hc), so that helper
# is carried word for word by the same two scripts and pinned the same way.
extract_dg() { awk '/^# daemon_get /{f=1} f{print} f&&/^\}$/{exit}' "$1"; }
ins_dg="$(extract_dg "${INSTALL}")"
un_dg="$(extract_dg "${UNINSTALL}")"
if printf '%s\n' "${ins_dg}" | grep -q '^daemon_get() {$'; then
  ok "install extract holds daemon_get"
else
  bad "install extract holds daemon_get"
fi
if printf '%s\n' "${un_dg}" | grep -q '^daemon_get() {$'; then
  ok "uninstall extract holds daemon_get"
else
  bad "uninstall extract holds daemon_get"
fi
if diff -u <(printf '%s\n' "${ins_dg}") <(printf '%s\n' "${un_dg}") > "${WORK}/dg.diff" 2>&1; then
  check "daemon_get is word-for-word identical in install.sh and uninstall.sh" "true"
else
  bad "daemon_get is word-for-word identical in install.sh and uninstall.sh"
  cat "${WORK}/dg.diff"
fi

echo "== 13. a reply captured from a running daemon =="
FAKE_CURL_BODY="${HERE}/fixtures/jobs-running.captured.json" ask_fn "${INSTALL}" > "${WORK}/cap.out"
check "captured: rc 1 (some), count 2 (one run is two jobs)" "grep -q 'RC=1 COUNT=2' '${WORK}/cap.out'"
check "captured: both lines are the run"       "[ \"\$(grep -cF 'cloud.task.run (running)' '${WORK}/cap.out')\" -eq 2 ]"
check "captured: the completed create is not listed" "! grep -qF 'cloud.task.create' '${WORK}/cap.out'"

echo "== 14. the flag is in the help: uninstall synopsis, aligned descriptions =="
check "install: flag line's description in every other line's column" \
  "grep -qE '^  --interrupt-jobs Restart the ANAS daemon' '${INSTALL}'"
check "uninstall synopsis lists [--interrupt-jobs]" \
  "grep -qE '^Usage: sudo ./uninstall.sh \[--prefix DIR\] \[--interrupt-jobs\]$' '${UNINSTALL}'"
check "uninstall: description in every other line's column" \
  "grep -qE '^                 Remove ANAS even while jobs are running' '${UNINSTALL}'"

echo
echo "jobs-in-flight tests: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
