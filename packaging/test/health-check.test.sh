#!/usr/bin/env bash
#
# cr5.hc — install.sh's health_check. It used to license finish_success's
# `rm -rf` of the previous install's only backup on two facts: both units
# active and "anything HTTP" on the gateway port. The gateway's /api/health
# sits behind its auth hook (only GET /installed is exempt), so an
# unauthenticated probe gets 401 whatever the daemon does: a listening gateway
# in front of a dead daemon passed. The rule now has three parts:
#   (a) both units are active;
#   (b) the gateway answers HTTP on its port (any code proves the listener);
#   (c) anasd answers GET /v1/health on its own socket with HTTP 200 and a
#       JSON body whose status is "ok".
# A check that could not run is NOT healthy: it fails (the caller's ERR trap
# rolls back and the backup is kept). Each failure names its part.
#
# install.sh is sourced in ANAS_INSTALL_LIB_ONLY mode and only health_check is
# called. systemctl, curl, sleep and journalctl are ALWAYS fakes under the
# scratch dir; the real node reads the replies. A real (bound, listener-less)
# unix socket file stands in for the daemon's at the path ANASD_SOCKET names.
# SLEEP_BIN is the fake sleep, so no case waits.
#
# Covers:
#  1. all three hold -> 0.
#  2. the real unauthenticated case: gateway 401, daemon 200 ok -> 0.
#  3. the gateway answers but the socket file is missing -> 1, naming (c).
#  4. the daemon answers HTTP 500 -> 1.
#  5. the daemon answers 200 with a body that is not the JSON -> 1.
#  6. the daemon answers 200 {"status":"degraded"} -> 1, naming the status.
#  7. the gateway never answers -> 1, naming (b); curl never reaches the
#     daemon.
#  8. the daemon answers only on the third try -> 0 (two waits, then healthy).
#  9. anasd is not active -> 1, naming (a), before any probe.
# 10. curl on the daemon socket fails -> 1, naming its exit status.
#
#   bash packaging/test/health-check.test.sh
#
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "${HERE}/.." && pwd)"
INSTALL="${PKG}/install.sh"

PASS=0
FAIL=0
ok()   { printf '  ok   %s\n' "$1"; PASS=$((PASS + 1)); }
bad()  { printf '  FAIL %s\n' "$1"; FAIL=$((FAIL + 1)); }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }
fin()     { if grep -qF -- "$3" "$2"; then ok "$1"; else bad "$1"; fi; }
fin_not() { if grep -qF -- "$3" "$2"; then bad "$1"; else ok "$1"; fi; }

WORK="$(mktemp -d -p "${ANAS_TEST_TMPDIR:-${HERE}}" .scratch.XXXXXX)"
trap 'rm -rf "${WORK}"' EXIT

NODE_REAL="$(command -v node || true)"
[ -n "${NODE_REAL}" ] || { echo "health-check.test: node not found on PATH" >&2; exit 1; }

# --- Fakes ------------------------------------------------------------------
mkdir -p "${WORK}/bin"
# systemctl: records every call, answers with FAKE_SYSTEMCTL_RC
# (0 = both units active, 3 = neither).
cat > "${WORK}/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "${FAKE_DIR}/systemctl.calls"
exit "${FAKE_SYSTEMCTL_RC:-0}"
EOF
# sleep: records the waits and returns at once.
cat > "${WORK}/bin/sleep" <<'EOF'
#!/usr/bin/env bash
echo "sleep $*" >> "${FAKE_DIR}/sleep.calls"
exit 0
EOF
# journalctl: the failing branches print the unit's journal; record and pass.
cat > "${WORK}/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
echo "journalctl $*" >> "${FAKE_DIR}/journalctl.calls"
exit 0
EOF
# curl: the gateway probe prints FAKE_GW_CODE; the daemon socket answers
# FAKE_DAEMON_CODE with FAKE_DAEMON_BODY (exit FAKE_DAEMON_RC). curl's -w
# appends the code on its own last line, exactly as the real one does.
cat > "${WORK}/bin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "${FAKE_DIR}/curl.calls"
case "$*" in
  *--unix-socket*)
    printf '%s\nANAS_HTTP_CODE=%s\n' "${FAKE_DAEMON_BODY:-}" "${FAKE_DAEMON_CODE:-000}"
    exit "${FAKE_DAEMON_RC:-0}" ;;
  *)
    printf '%s' "${FAKE_GW_CODE:-}"
    exit 0 ;;
esac
EOF
# curl-nomark: a curl that ignores -w, in front of a body whose own last line
# is three digits. Nothing here is an HTTP status (review of cr5.hc).
cat > "${WORK}/bin/curl-nomark" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "${FAKE_DIR}/curl.calls"
case "$*" in
  *--unix-socket*) printf '{"status":"ok"}\n200\n'; exit 0 ;;
  *) printf '200'; exit 0 ;;
esac
EOF
chmod +x "${WORK}/bin/curl-nomark"
# curl-third: the daemon answers 000 twice, then ok — the patience case.
cat > "${WORK}/bin/curl-third" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "${FAKE_DIR}/curl.calls"
case "$*" in
  *--unix-socket*)
    n=0
    [ -f "${FAKE_DIR}/third.n" ] && n="$(cat "${FAKE_DIR}/third.n")"
    n=$((n + 1))
    echo "${n}" > "${FAKE_DIR}/third.n"
    if [ "${n}" -ge 3 ]; then printf '{"status":"ok"}\nANAS_HTTP_CODE=200\n'; else printf '\nANAS_HTTP_CODE=000\n'; fi
    exit 0 ;;
  *)
    printf '200'
    exit 0 ;;
esac
EOF
chmod +x "${WORK}/bin/systemctl" "${WORK}/bin/sleep" "${WORK}/bin/journalctl" \
  "${WORK}/bin/curl" "${WORK}/bin/curl-third"

# A real socket FILE (bound, no listener — the fakes never connect), so the
# "socket exists" branch is exercised against a real -S test.
SOCK="${WORK}/anasd.sock"
python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])' "${SOCK}" \
  || { echo "health-check.test: could not create the fake daemon socket" >&2; exit 1; }

# --- Harness ----------------------------------------------------------------
# run_hc: call health_check once; sets OUT (its output) and RC (its answer).
OUT="${WORK}/hc.out"
RC=""
run_hc() {
  : > "${WORK}/curl.calls"; : > "${WORK}/sleep.calls"; : > "${WORK}/systemctl.calls"
  rm -f "${WORK}/third.n"
  ANAS_INSTALL_LIB_ONLY=1 \
  PATH="${WORK}/bin:${PATH}" \
  SYSTEMCTL_BIN="${WORK}/bin/systemctl" CURL_BIN="${HC_CURL:-${WORK}/bin/curl}" \
  NODE_BIN="${NODE_REAL}" SLEEP_BIN="${WORK}/bin/sleep" \
  ANASD_SOCKET="${HC_SOCKET:-${SOCK}}" HEALTH_PORT=3000 \
  FAKE_DIR="${WORK}" \
  FAKE_GW_CODE="${FAKE_GW_CODE:-200}" \
  FAKE_DAEMON_CODE="${FAKE_DAEMON_CODE:-200}" \
  FAKE_DAEMON_BODY="${FAKE_DAEMON_BODY:-}" \
  FAKE_DAEMON_RC="${FAKE_DAEMON_RC:-0}" \
  FAKE_SYSTEMCTL_RC="${FAKE_SYSTEMCTL_RC:-0}" \
    bash -c 'source "$0"; rc=0; health_check || rc=$?; printf "HC-RC=%s\n" "${rc}"' \
    "${INSTALL}" > "${OUT}" 2>&1
  RC="$(sed -n 's/^HC-RC=//p' "${OUT}")"
}

# =============================================================================
echo "== 1. all three hold -> 0 =="
FAKE_DAEMON_BODY='{"status":"ok","version":"9.9.9","abandonedCommands":[]}' run_hc
check "the check answers 0"                     "[ \"${RC}\" = 0 ]"
fin   "it names the gateway and its code"       "${OUT}" "gateway responded on :3000 (HTTP 200)"
fin   "it names the daemon, the socket and ok"  "${OUT}" "anasd answered GET /v1/health on ${SOCK} (status ok)"
fin   "the daemon read went to the socket"      "${WORK}/curl.calls" "--unix-socket ${SOCK}"

echo "== 2. the real unauthenticated probe: gateway 401 + daemon ok -> 0 =="
FAKE_GW_CODE=401 FAKE_DAEMON_BODY='{"status":"ok"}' run_hc
check "a 401 gateway still proves the listener" "[ \"${RC}\" = 0 ]"
fin   "and the code is reported as 401"         "${OUT}" "(HTTP 401)"

echo "== 3. the gateway answers but the socket file is missing -> 1 =="
HC_SOCKET="${WORK}/no-such.sock" FAKE_DAEMON_BODY='{"status":"ok"}' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names part (c)"                       "${OUT}" "health check, daemon:"
fin   "and the missing socket file"             "${OUT}" "the socket file ${WORK}/no-such.sock is missing"
fin   "and prints anasd's journal"              "${WORK}/journalctl.calls" "journalctl -u anasd"

echo "== 4. the daemon answers HTTP 500 -> 1 =="
FAKE_DAEMON_CODE=500 FAKE_DAEMON_BODY='{"status":"ok"}' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names the code the daemon gave"       "${OUT}" "GET /v1/health answered HTTP 500"

echo "== 5. HTTP 200 with a body that is not the JSON -> 1 =="
FAKE_DAEMON_BODY='not json at all' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it says the reply was not the health JSON" "${OUT}" "the reply was not the health JSON"

echo "== 6. HTTP 200 {\"status\":\"degraded\"} -> 1 =="
FAKE_DAEMON_BODY='{"status":"degraded"}' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names the status the daemon gave"     "${OUT}" "its status is degraded"

echo "== 7. the gateway never answers -> 1 =="
FAKE_GW_CODE=000 FAKE_DAEMON_BODY='{"status":"ok"}' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names part (b) and the port"          "${OUT}" "health check, gateway: the gateway did not answer on :3000"
fin   "and prints anas's journal"               "${WORK}/journalctl.calls" "journalctl -u anas"
check "it waited between tries, never after the last" "[ \"\$(grep -c '^sleep 1\$' '${WORK}/sleep.calls')\" = 9 ]"
check "it never asked the daemon"               "! grep -q -- '--unix-socket' '${WORK}/curl.calls'"

echo "== 8. the daemon answers only on the third try -> 0 =="
HC_CURL="${WORK}/bin/curl-third" run_hc
check "the check answers 0"                     "[ \"${RC}\" = 0 ]"
fin   "the healthy answer is reported"          "${OUT}" "anasd answered GET /v1/health on ${SOCK} (status ok)"
check "it waited twice, then stopped"           "[ \"\$(grep -c '^sleep 1\$' '${WORK}/sleep.calls')\" = 2 ]"
check "the daemon was asked exactly three times" "[ \"\$(cat '${WORK}/third.n')\" = 3 ]"

echo "== 9. anasd is not active -> 1, naming (a), before any probe =="
FAKE_SYSTEMCTL_RC=3 FAKE_DAEMON_BODY='{"status":"ok"}' run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names part (a) and the unit"          "${OUT}" "health check, units: anasd is not active"
fin   "and prints anasd's journal"              "${WORK}/journalctl.calls" "journalctl -u anasd"
check "no probe was made"                       "[ ! -s '${WORK}/curl.calls' ]"

echo "== 10. curl on the daemon socket fails -> 1 =="
FAKE_DAEMON_RC=7 FAKE_DAEMON_CODE=000 run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it names the exit status"                "${OUT}" "exited 7"

echo "== 11. a reply with no status marker whose body ends in 200 -> 1 =="
HC_CURL="${WORK}/bin/curl-nomark" run_hc
check "the check answers 1"                     "[ \"${RC}\" = 1 ]"
fin   "it says no HTTP status came back"        "${OUT}" "GET /v1/health answered HTTP nothing"

echo
echo "health-check tests: ${PASS} passed, ${FAIL} failed"
[ "${FAIL}" -eq 0 ]
