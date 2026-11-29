#!/usr/bin/env python3
"""Boundary proof for the pilot's real Bash host loops; no SSH/cloud execution."""
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tempfile

repo = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/workspace/scratch/e7ef5860e49e/lagrange-oltp-continuation")
path = ".github/scripts/clock-gcp-pilot.sh"
before_commit = "d17e37afa8e452fc580cd5372fe97a94a1c2a457"
before = subprocess.check_output(["git", "show", before_commit + ":" + path], cwd=repo, text=True)
after = (repo / path).read_text()


def loops(source):
    fn = source.split("prepare_hosts() {\n", 1)[1]
    prep = fn.split("  prefix=", 1)[0]
    stage = fn.split("  local arm image layers\n", 1)[1].split('    mkdir -p "$EVIDENCE/$arm"', 1)[0] + "  done\n"
    return "prepare_host_loop() {\n" + prep + "}\n" + "stage_image_loops() {\n  local arm image layers name external\n" + stage + "}\n"


with tempfile.TemporaryDirectory(prefix="clock-pilot-stdin-") as td:
    root = pathlib.Path(td)
    bindir = root / "bin"
    bindir.mkdir()
    ssh = bindir / "ssh"
    ssh.write_text('''#!/usr/bin/env python3
import hashlib,json,os,subprocess,sys
args=sys.argv[1:]
host=next(a for a in args if a.startswith('bench@'))
index=args.index(host)
command=' '.join(args[index+1:])
data=b'' if '-n' in args else sys.stdin.buffer.read()
with open(os.environ['WITNESS_LOG'],'a') as f:
 f.write(json.dumps({'host':host,'command':command,'bytes':len(data),'sha256':hashlib.sha256(data).hexdigest(),'null_stdin':'-n' in args})+'\\n')
if command.startswith('docker image inspect'):
 print('["sha256:layer"]')
elif 'git --version' in command and 'usermod' not in command:
 code=77 if os.environ.get('FAIL_DOCKER_HOST')==host else 0
 shell='docker() { return '+str(code)+'; }; git() { printf "git version witness\\\\n"; }; '+command
 sys.exit(subprocess.run(['/bin/bash','-c',shell]).returncode)
''')
    ssh.chmod(0o755)
    selected = [
        {"name": "vm" + str(i), "id": str(i), "internalIp": "10.0.0." + str(i),
         "externalIp": "192.0.2." + str(i), "role": "data" if i < 4 else "client"}
        for i in (1, 2, 3, 6)
    ]

    def run(label, source, fail_host=None):
        dest = root / label
        dest.mkdir()
        state = dest / "state"
        state.mkdir()
        ev = dest / "evidence"
        ev.mkdir()
        (ev / "selected-hosts.json").write_text(json.dumps(selected))
        expected = {}
        for arm in ("control", "treatment"):
            payload = (arm + " archive exact bytes\n").encode() * 17
            (state / (arm + "-image.tar.gz")).write_bytes(payload)
            (ev / (arm + "-image-content.txt")).write_text("sha256:expected\n")
            expected[arm] = hashlib.sha256(payload).hexdigest()
        log = dest / "calls.ndjson"
        log.touch()
        script = dest / "case.sh"
        script.write_text("set -euo pipefail\n" + loops(source) + '''
image_ref() { printf 'image:%s' "$1"; }
content_id() { printf 'sha256:expected'; }
prepare_host_loop
stage_image_loops
''')
        env = {**os.environ, "PATH": str(bindir) + ":" + os.environ["PATH"],
               "EVIDENCE": str(ev), "STATE": str(state), "SSH_KEY": "witness-key",
               "SSH_USER": "bench", "WITNESS_LOG": str(log)}
        if fail_host:
            env["FAIL_DOCKER_HOST"] = fail_host
        p = subprocess.run(["/bin/bash", str(script)], env=env, text=True,
                           capture_output=True, timeout=10)
        records = [json.loads(x) for x in log.read_text().splitlines()]
        prep = [x for x in records if "usermod" in x["command"]]
        loads = [x for x in records if x["command"] == "docker load"]
        inspect = [x for x in records if x["command"].startswith("docker image inspect")]
        return p, records, prep, loads, inspect, expected

    red = run("before", before)
    assert red[0].returncode == 0, red[0].stderr
    assert len(red[2]) == 1 and len(red[3]) == 2 and len(red[4]) == 2
    print("BEFORE: exited 0 while only 1/4 hosts were prepared and only 1/3 image hosts per arm were visited; first SSH consumed the remaining host-list bytes.")

    green = run("after", after)
    assert green[0].returncode == 0, green[0].stderr
    assert [x["host"] for x in green[2]] == ["bench@192.0.2." + str(i) for i in (1, 2, 3, 6)]
    assert len(green[3]) == 6 and len(green[4]) == 6
    for idx, rec in enumerate(green[3]):
        arm = "control" if idx < 3 else "treatment"
        assert rec["bytes"] > 0 and rec["sha256"] == green[5][arm] and not rec["null_stdin"]
    assert all(x["null_stdin"] for x in green[2] + green[4])
    print("AFTER: exited 0; prepared all 4/4 hosts; loaded and inspected all 3/3 data hosts in both arms; all 6 image transfers consumed the full, exact archive byte streams.")

    negative = run("docker-failure", after, "bench@192.0.2.2")
    assert negative[0].returncode == 77, negative[0]
    assert [x["host"] for x in negative[2]] == ["bench@192.0.2.1", "bench@192.0.2.2"]
    assert not negative[3] and not negative[4]
    print("FAILURE CONTROL: actual remote probe command with Docker exit 77 stops prepare at host 2; git success cannot mask failure; no later host or image stage executed.")
    print("Proof boundary: real Bash executes the exact extracted production loop bodies; a consuming SSH boundary executable models OpenSSH stdin forwarding. No network, sshd, cloud, Docker or product execution claimed.")

print("BEFORE_COMMIT=" + before_commit)
print("BEFORE_SCRIPT_SHA256=" + hashlib.sha256(before.encode()).hexdigest())
print("AFTER_SCRIPT_SHA256=" + hashlib.sha256(after.encode()).hexdigest())
