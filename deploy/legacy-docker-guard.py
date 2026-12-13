#!/usr/bin/env python3
"""Host-only guard for rootful Linux Docker 20.10–27. Never mounted in plugins."""
import os
import pathlib
import socket
import stat
import subprocess

ROOT = pathlib.Path('/run/mcp-suite-legacy-guard')
PROOF = ROOT / 'proof.sock'
DOCKER_SOCKET = '/var/run/docker.sock'
RULES = (
    ('raw', 'PREROUTING', ['!', '-i', 'lo', '-d', '127.0.0.0/8', '-m', 'comment', '--comment', 'mcp-suite-legacy-loopback', '-j', 'DROP']),
    ('filter', 'FORWARD', ['!', '-i', 'mcps+', '-o', 'mcps+', '-m', 'conntrack', '--ctstate', 'NEW', '-m', 'comment', '--comment', 'mcp-suite-legacy-ingress', '-j', 'DROP']),
)

def iptables(table, *args):
    return subprocess.run(['iptables', '-w', '2', '-t', table, *args],
                          check=True, capture_output=True, text=True, timeout=3).stdout

def check_rules(install=False):
    for table, chain, args in RULES:
        # A rule after another ACCEPT cannot provide proof. Use a narrow first
        # rule; do not flush or edit any unrelated firewall policy.
        lines = [line for line in iptables(table, '-S', chain).splitlines() if line.startswith('-A ')]
        label = args[args.index('--comment') + 1]
        first = bool(lines and label in lines[0])
        if install and not first:
            iptables(table, '-I', chain, '1', *args)
            first = True
        if not first:
            raise RuntimeError('guard is not first in '+chain)
        iptables(table, '-C', chain, *args)
        # Exact canonical match: iptables lists addresses before interface
        # selectors and renders negation as a separate token.
        import shlex
        expected = (['-A',chain,'-d','127.0.0.0/8','!','-i','lo','-m','comment','--comment',label,'-j','DROP']
            if table=='raw' else ['-A',chain,'!','-i','mcps+','-o','mcps+','-m','conntrack','--ctstate','NEW','-m','comment','--comment',label,'-j','DROP'])
        actual = next(line for line in iptables(table,'-S',chain).splitlines() if line.startswith('-A '))
        if shlex.split(actual) != expected:
            raise RuntimeError('unexpected guard rule in '+chain)

def main():
    if os.geteuid() != 0:
        raise RuntimeError('guard must run on the Docker host')
    gid = os.stat(DOCKER_SOCKET).st_gid
    ROOT.mkdir(mode=0o750, exist_ok=True)
    if ROOT.is_symlink():
        raise RuntimeError('invalid proof directory')
    os.chown(ROOT, 0, gid)
    os.chmod(ROOT, 0o750)
    check_rules(True)
    daemon = subprocess.check_output(['docker', '--host', 'unix://'+DOCKER_SOCKET, 'info', '--format', '{{.ID}}'], text=True, timeout=5).strip()
    if not daemon or len(daemon)>128 or any(c.isspace() for c in daemon):
        raise RuntimeError('invalid daemon identity')
    if PROOF.exists():
        if not stat.S_ISSOCK(PROOF.lstat().st_mode):
            raise RuntimeError('invalid proof socket')
        PROOF.unlink()
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(PROOF))
        os.chown(PROOF, 0, gid)
        os.chmod(PROOF, 0o660)
        server.listen(32)
        while True:
            client, _ = server.accept()
            with client:
                client.settimeout(1)
                try:
                    check_rules()
                    client.sendall(('mcp-suite-legacy-guard-v1 '+daemon+'\n').encode())
                except (OSError, RuntimeError, subprocess.SubprocessError):
                    # Empty response = fail closed. Never report proof from an
                    # absent or reordered firewall rule.
                    pass

if __name__ == '__main__':
    main()
