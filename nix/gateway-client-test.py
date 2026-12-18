"""Exercise the shared enrollment helper without privileges or real credentials."""
import os
import pathlib
import socket
import subprocess
import sys
import threading

script, git_config, empty_config, fetch_config, push_fetch_config, bash = sys.argv[1:]
root = pathlib.Path.cwd()
sentinel = b"CODE-SENTINEL-t1613"
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen()
port = listener.getsockname()[1]
closed_listener = socket.socket()
closed_listener.bind(("127.0.0.1", 0))
closed_port = closed_listener.getsockname()[1]
closed_listener.close()


def accept():
    while True:
        connection, _ = listener.accept()
        connection.close()


threading.Thread(target=accept, daemon=True).start()


def executable(path, text):
    path.write_text(f"#!{bash}\nset -euo pipefail\n" + text)
    path.chmod(0o755)


for case in ["one", "zero", "unbound", "two", "enrolled", "unready"]:
    work = root / case
    work.mkdir()
    (work / "edge").mkdir()
    (work / "state").mkdir()
    (work / "tmp").mkdir()
    (work / "edge/edge-tls.json").touch()
    if case == "enrolled":
        (work / "state/edge.json").touch()
    rows = "u1\tLabel\tuser@example.invalid\toidc=yes\n"
    if case == "zero":
        rows = ""
    elif case == "unbound":
        rows = rows.replace("oidc=yes", "oidc=no")
    elif case == "two":
        rows += rows.replace("u1", "u2")
    (work / "rows").write_text(rows)
    executable(work / "admin", 'printf "%s\\n" "$@" >> admin-argv\n'
               'case "$3" in\nuser) cat rows;;\nca) echo PUBLIC-CA;;\n'
               'enroll-code) echo CODE-SENTINEL-t1613;;\nesac\n')
    executable(work / "run-as", 'capture=$(mktemp run-as-argv-XXXXXX)\n'
               'printf "%s\\n" "$@" > "$capture"\n'
               'shift 2\nexec "$@"\n')
    executable(work / "relay", 'printf "%s\\n" "$@" > relay-argv\ncat > relay-stdin\ntouch state/edge.json\n')
    env = os.environ | {"TMPDIR": str(work / "tmp")}
    result = subprocess.run([script, str(work / "run-as"), str(work / "admin"),
                             str(work / "relay"), "gateway user", "gateway group",
                             "pa user", "pa group", str(work / "edge"),
                             str(work / "state"), str(closed_port if case == "unready" else port), "User@Example.Invalid",
                             "label with spaces", str(work / "ca"), "1"],
                            cwd=work, env=env, capture_output=True)
    (work / "stdout").write_bytes(result.stdout)
    (work / "stderr").write_bytes(result.stderr)
    assert (result.returncode == 0) == (case in ["one", "enrolled"]), (case, result.stderr)
    if case == "one":
        assert (work / "relay-stdin").read_bytes() == sentinel + b"\n"
        args = (work / "relay-argv").read_text().splitlines()
        assert args == ["enroll", "--state-dir", str(work / "state"), "--gateway",
                        f"127.0.0.1:{port}", "--ca", str(work / "ca")]
        run_as_records = [
            tuple(path.read_text().splitlines()) for path in work.glob("run-as-argv-*")
        ]
        admin = str(work / "admin")
        edge = str(work / "edge")
        state = str(work / "state")
        relay = str(work / "relay")
        expected_run_as_records = {
            ("gateway user", "gateway group", admin, "--state-dir", edge, "user", "list"),
            ("gateway user", "gateway group", admin, "--state-dir", edge, "ca"),
            ("gateway user", "gateway group", admin, "--state-dir", edge,
             "enroll-code", "--user", "u1", "--label", "label with spaces"),
            ("pa user", "pa group", relay, "enroll", "--state-dir", state,
             "--gateway", f"127.0.0.1:{port}", "--ca", str(work / "ca")),
        }
        assert len(run_as_records) == len(expected_run_as_records)
        assert set(run_as_records) == expected_run_as_records
    elif case == "enrolled":
        assert not (work / "admin-argv").exists()
    elif (work / "admin-argv").exists():
        assert "enroll-code" not in (work / "admin-argv").read_text()
    if case != "one":
        assert not (work / "relay-stdin").exists()
    allowed = ["admin", "relay-stdin"] if case == "one" else ["admin"]
    for path in work.rglob("*"):
        if path.is_file() and path.name not in allowed:
            assert sentinel not in path.read_bytes(), str(path)

home = root / "home"
home.mkdir()
(home / "identity").write_text('[user]\nname = Included\nemail = included@example.invalid\n')
(home / ".gitconfig").write_text(f'[include]\npath = {home}/identity\n[credential]\nhelper = !echo native-helper >> {root}/helper-operations\n')
# Recording-only helpers never answer Git with credential protocol output.
executable(root / "relay-helper", 'echo "relay ${@: -1}" >> /build/helper-operations\ncat > /dev/null\n')
env = os.environ | {"HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": git_config,
                    "GIT_TERMINAL_PROMPT": "0", "GIT_ASKPASS": "", "SSH_ASKPASS": ""}


def git(*args, check=True):
    return subprocess.run(["git", *args], env=env, text=True, capture_output=True, check=check)


assert git("config", "user.name").stdout.strip() == "Included"
# Bare --global deliberately does not follow includes. The app must opt in.
for key, value in [("user.name", "Included"), ("user.email", "included@example.invalid")]:
    assert git("config", "--global", "--get", key, check=False).returncode == 1
    assert git("config", "--global", "--includes", "--get", key).stdout.strip() == value
    assert git("config", "--global", key, "Blocked", check=False).returncode != 0
# Operators write the native global file, never the read-only generated overlay.
for key, value in [("user.name", "Native Updated"), ("user.email", "updated@example.invalid")]:
    env["GIT_CONFIG_GLOBAL"] = str(home / ".gitconfig")
    git("config", "--global", key, value)
    assert git("config", "--global", "--get", key).stdout.strip() == value
    env["GIT_CONFIG_GLOBAL"] = git_config
    assert git("config", "--global", "--includes", "--get", key).stdout.strip() == value
    assert git("config", key).stdout.strip() == value
operations = root / "helper-operations"
for protocol, host, path in [("https", "github.com", "castlabs/x.git"), ("http", "127.0.0.1:8795", "github-git/castlabs/x.git")]:
    request = f"protocol={protocol}\nhost={host}\npath={path}\n\n"
    # Control: the native helper would run without the overlay's reset.
    env["GIT_CONFIG_GLOBAL"] = str(home / ".gitconfig")
    result = subprocess.run(["git", "credential", "fill"], input=request, env=env, text=True, capture_output=True)
    assert result.returncode != 0 and result.stdout == ""
    subprocess.run(["git", "credential", "reject"], input=request, env=env, text=True, capture_output=True, check=True)
    assert operations.read_text().splitlines() == ["native-helper get", "native-helper erase"]
    operations.unlink()
    env["GIT_CONFIG_GLOBAL"] = git_config
    result = subprocess.run(["git", "credential", "fill"], input=request, env=env, text=True, capture_output=True)
    assert result.returncode != 0 and result.stdout == "", "recording-only get must fail noninteractively"
    subprocess.run(["git", "credential", "reject"], input=request, env=env, text=True, capture_output=True, check=True)
    assert operations.read_text().splitlines() == ["relay get", "relay erase"], "reset must remove native helpers entirely"
    # Git skips approve without a complete credential. Do not claim a store dispatch.
    subprocess.run(["git", "credential", "approve"], input=request, env=env, text=True, capture_output=True, check=True)
    assert operations.read_text().splitlines() == ["relay get", "relay erase"]
    operations.unlink()


def check_helper_placement(config):
    helpers = git("config", "--show-origin", "--get-regexp", r"^credential\..*helper$").stdout.splitlines()
    assert len(helpers) == 5, helpers
    assert "credential.helper !echo native-helper" in helpers[0]
    helpers = helpers[1:]
    assert all(config in line for line in helpers)
    for i, url in enumerate(["https://github.com", "http://127.0.0.1:8795"]):
        key = f"credential.{url}.helper"
        assert helpers[2 * i].endswith(f"{key} ")
        assert f"{key} !/build/relay-helper git-credential --socket /run/pandeck-relay/client.sock" in helpers[2 * i + 1]


check_helper_placement(git_config)
git("init", "repo")
os.chdir(root / "repo")
git("remote", "add", "origin", "https://github.com/castlabs/x.git")
for url in ["https://github.com/castlabs/x.git", "git@github.com:castlabs/x.git", "ssh://git@github.com/castlabs/x.git", "https://github.com/other/x.git", "https://github.com/Castlabs/x.git"]:
    git("remote", "set-url", "origin", url)
    expected = "http://127.0.0.1:8795/github-git/castlabs/x.git" if "/castlabs/" in url or ":castlabs/" in url else url
    assert git("remote", "get-url", "--push", "origin").stdout.strip() == expected
    assert git("remote", "get-url", "origin").stdout.strip() == url
env["GIT_CONFIG_GLOBAL"] = empty_config
assert git("config", "--get-regexp", r"^url\.", check=False).returncode == 1
assert git("config", "--get-regexp", r"^credential\.http://127\.0\.0\.1:", check=False).returncode == 1


def check_urls(url, fetch, push):
    git("remote", "set-url", "origin", url)
    assert git("remote", "get-url", "origin").stdout.strip() == fetch, (url, fetch)
    assert git("remote", "get-url", "--push", "origin").stdout.strip() == push, (url, push)


route = "http://127.0.0.1:8795/github-git/"
https_other = "https://github.com/other/x.git"
scp_other = "git@github.com:other/x.git"
env["GIT_CONFIG_GLOBAL"] = fetch_config
check_urls(https_other, route + "other/x.git", https_other)
check_urls(scp_other, scp_other, scp_other)
check_helper_placement(fetch_config)
request = "protocol=http\nhost=127.0.0.1:8795\npath=github-git/other/x.git\n\n"
result = subprocess.run(["git", "credential", "fill"], input=request, env=env, text=True, capture_output=True)
assert result.returncode != 0 and result.stdout == ""
subprocess.run(["git", "credential", "reject"], input=request, env=env, text=True, capture_output=True, check=True)
assert operations.read_text().splitlines() == ["relay get", "relay erase"], "even with no push owners, use only the relay helper"
operations.unlink()

env["GIT_CONFIG_GLOBAL"] = push_fetch_config
authorized = route + "castlabs/x.git"
for url, fetch, push in [
    ("https://github.com/castlabs/x.git", authorized, authorized),
    ("git@github.com:castlabs/x.git", "git@github.com:castlabs/x.git", authorized),
    ("ssh://git@github.com/castlabs/x.git", "ssh://git@github.com/castlabs/x.git", authorized),
    (https_other, route + "other/x.git", https_other),
    ("https://github.com/Castlabs/x.git", route + "Castlabs/x.git", "https://github.com/Castlabs/x.git"),
    (scp_other, scp_other, scp_other),
]:
    check_urls(url, fetch, push)
# An explicit pushurl runs through insteadOf, not pushInsteadOf (D7).
git("remote", "set-url", "origin", https_other)
git("remote", "set-url", "--push", "origin", https_other)
assert git("remote", "get-url", "--push", "origin").stdout.strip() == route + "other/x.git"
