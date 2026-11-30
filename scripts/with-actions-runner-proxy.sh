#!/usr/bin/env bash
set +x
set -euo pipefail

fail() {
  printf 'YouTube live proxy: %s\n' "$*" >&2
  exit 1
}

if (( $# == 0 )); then
  fail 'Usage: bash scripts/with-actions-runner-proxy.sh COMMAND [ARG ...]'
fi
for setting in VPS_PROXY_HOST VPS_PROXY_KNOWN_HOSTS VPS_PROXY_SSH_KEY RUNNER_TEMP; do
  [[ -n ${!setting:-} ]] || fail "Required setting $setting is missing."
done

umask 077
temp_dir=''
socket=''
command_pid=''
cleanup() {
  trap '' INT TERM
  if [[ -S $socket ]]; then
    timeout 5s ssh "${ssh_options[@]}" -O exit -- "$VPS_PROXY_HOST" \
      >/dev/null 2>&1 || printf 'Could not close the SSH control master.\n' >&2
  fi
  if [[ -n $temp_dir ]]; then
    rm -rf -- "$temp_dir" || printf 'Could not remove SSH temporary files.\n' >&2
  fi
}
interrupt() {
  local signal=$1 status=$2
  trap '' INT TERM
  if [[ -n $command_pid ]]; then
    kill -s "$signal" -- "-$command_pid" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'interrupt INT 130' INT
trap 'interrupt TERM 143' TERM

# Wait on a separate process group so traps can run promptly and cancellation
# can reach npm and its test subprocesses, not just the immediate child.
set -m
run_interruptibly() {
  local status=0
  "$@" &
  command_pid=$!
  wait -f "$command_pid" || status=$?
  command_pid=''
  return "$status"
}

temp_dir=$(mktemp -d "$RUNNER_TEMP/yt-proxy.XXXXXXXX")
socket="$temp_dir/ctl"
printf '%s\n' "$VPS_PROXY_SSH_KEY" > "$temp_dir/key"
unset VPS_PROXY_SSH_KEY
chmod 600 "$temp_dir/key"
printf '%s\n' "$VPS_PROXY_KNOWN_HOSTS" > "$temp_dir/known_hosts"

ssh_options=(-F /dev/null -S "$socket" -p 22 -l github-actions-proxy)
if ! run_interruptibly ssh "${ssh_options[@]}" -M -fNT -i "$temp_dir/key" \
    -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$temp_dir/known_hosts" \
    -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no \
    -o ExitOnForwardFailure=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
    -L 127.0.0.1:3128:127.0.0.1:3128 -- "$VPS_PROXY_HOST"; then
  fail 'Could not start the SSH tunnel on 127.0.0.1:3128.'
fi
rm -- "$temp_dir/key"

export YT_LIVE_PROXY_URL=http://127.0.0.1:3128
# Check CONNECT and the origin response separately. Ignore curlrc and NO_PROXY,
# and don't follow redirects beyond the allowlisted YouTube URL.
curl_status=0
run_interruptibly curl --disable --silent --proxy "$YT_LIVE_PROXY_URL" --noproxy '' \
  --connect-timeout 10 --max-time 20 --output /dev/null \
  --write-out '%{http_connect} %{http_code}\n' https://www.youtube.com/robots.txt \
  > "$temp_dir/probe" \
  || curl_status=$?
read -r connect_code youtube_code < "$temp_dir/probe" || true
if [[ $connect_code != 200 ]]; then
  if [[ -z $connect_code || $connect_code == 000 ]]; then
    fail "No CONNECT response from Squid through the SSH tunnel (curl exit $curl_status)."
  fi
  fail "Squid rejected YouTube CONNECT (HTTP $connect_code)."
fi
if (( curl_status != 0 )); then
  fail "YouTube TLS or transfer failed after CONNECT (curl exit $curl_status)."
fi
[[ $youtube_code == 2[0-9][0-9] ]] || fail "YouTube probe returned HTTP $youtube_code."

run_interruptibly "$@"
