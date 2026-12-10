"""Exercise the shared enrollment helper without privileges or real credentials."""
import os
import pathlib
import socket
import subprocess
import sys
import threading

script, git_config, empty_config, bash = sys.argv[1:]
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
    executable(work / "run-as", 'printf "%s\\n" "$@" >> run-as-argv\nshift 2\nexec "$@"\n')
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
        run_args = (work / "run-as-argv").read_text()
        assert "gateway user\ngateway group\n" in run_args
        assert "pa user\npa group\n" in run_args
        assert "label with spaces\n" in run_args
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
(home / ".gitconfig").write_text('[user]\nname = Included\n[credential]\nhelper = store\n')
env = os.environ | {"HOME": str(home), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": git_config}


def git(*args, check=True):
    return subprocess.run(["git", *args], env=env, text=True, capture_output=True, check=check)


assert git("config", "user.name").stdout.strip() == "Included"
helpers = git("config", "--show-origin", "--get-regexp", r"^credential\..*helper$").stdout.splitlines()
assert len(helpers) == 5, helpers
assert helpers[0].endswith("credential.helper store")
helpers = helpers[1:]
assert all(git_config in line for line in helpers)
assert helpers[0].endswith("credential.https://github.com.helper ")
assert "git-credential --socket /run/pandeck-relay/client.sock" in helpers[1]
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
