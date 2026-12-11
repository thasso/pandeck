# Shared by the NixOS module and focused checks.
{ lib, pkgs }:
{
  gitConfig = { home, relayBin, socket, port, pushOwners, fetchThroughRoute }: ''
    [include]
        path = ${home}/.config/git/config
        path = ${home}/.gitconfig
    [credential "https://github.com"]
        helper =
        helper = "!${relayBin} git-credential --socket ${socket}"
        useHttpPath = true
  '' + lib.optionalString (pushOwners != [ ] || fetchThroughRoute) ''
    [credential "http://127.0.0.1:${toString port}"]
        helper =
        helper = "!${relayBin} git-credential --socket ${socket}"
        useHttpPath = true
  '' + lib.concatMapStrings (owner: ''
    [url "http://127.0.0.1:${toString port}/github-git/${owner}/"]
        pushInsteadOf = https://github.com/${owner}/
        pushInsteadOf = git@github.com:${owner}/
        pushInsteadOf = ssh://git@github.com/${owner}/
  '') pushOwners + lib.optionalString fetchThroughRoute ''
    [url "http://127.0.0.1:${toString port}/github-git/"]
        insteadOf = https://github.com/
    [url "https://github.com/"]
        pushInsteadOf = https://github.com/
  '';
  runAs = pkgs.writeShellScript "pandeck-relay-run-as" ''
    set -euo pipefail
    exec ${pkgs.util-linux}/bin/setpriv --reuid="$1" --regid="$2" --init-groups -- "''${@:3}"
  '';
  enroll = pkgs.writeShellScript "pandeck-relay-enroll" ''
    set -euo pipefail
    export PATH=${lib.makeBinPath [ pkgs.coreutils pkgs.gawk ]}
    umask 077
    runas="$1"; admin="$2"; relay="$3"
    gwUser="$4"; gwGroup="$5"; paUser="$6"; paGroup="$7"
    edge="$8"; state="$9"; port="''${10}"; email="''${11}"
    label="''${12}"; ca="''${13}"; waitSeconds="''${14}"
    if [ -f "$state/edge.json" ]; then
      echo 'already enrolled'
      exit 0
    fi
    ready=false
    for ((i=0; i<waitSeconds; i++)); do
      if [ -f "$edge/edge-tls.json" ] && (echo > /dev/tcp/127.0.0.1/"$port") 2>/dev/null; then
        ready=true
        break
      fi
      sleep 1
    done
    if [ "$ready" != true ]; then
      echo 'the gateway edge is not ready' >&2
      exit 1
    fi
    listing=$("$runas" "$gwUser" "$gwGroup" "$admin" --state-dir "$edge" user list)
    ids=$(printf '%s\n' "$listing" | awk -F '\t' -v email="$email" '$3 == tolower(email) && $4 == "oidc=yes" { print $1 }')
    if [ -z "$ids" ]; then
      echo 'sign in to the gateway page with the configured email first, then systemctl restart pandeck-relay-enroll' >&2
      exit 1
    fi
    if [[ "$ids" == *$'\n'* ]]; then
      echo 'more than one gateway user has that email' >&2
      exit 1
    fi
    "$runas" "$gwUser" "$gwGroup" "$admin" --state-dir "$edge" ca > "$ca"
    chmod 0644 "$ca"
    "$runas" "$gwUser" "$gwGroup" "$admin" --state-dir "$edge" enroll-code --user "$ids" --label "$label" |
      "$runas" "$paUser" "$paGroup" "$relay" enroll --state-dir "$state" --gateway "127.0.0.1:$port" --ca "$ca"
  '';
}
