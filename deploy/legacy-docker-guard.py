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
TABLE = 'mcp_suite_legacy_guard'
# Independent hooks run before legacy iptables/Calico filtering. Drop every
# forwarded NEW/INVALID/UNTRACKED flow into a Suite bridge from another
# interface, including other Suite bridges. Replies to outbound flows survive.
RULESET = """table inet mcp_suite_legacy_guard {
 chain prerouting {
  type filter hook prerouting priority -310; policy accept;
  ip daddr 127.0.0.0/8 iifname != "lo" drop
 }
 chain forward {
  type filter hook forward priority -10; policy accept;
  oifname "mcps*" ct state { new, invalid, untracked } drop
 }
}
"""

def nft(*args, data=None):
    return subprocess.run(['nft', *args], input=data, check=True,
                          capture_output=True, text=True, timeout=2).stdout

def expected_rules():
    # nft emits canonical expressions and hook priorities; compare complete
    # structured rules, not a substring, handle, or mutable packet counter.
    import json
    return [
        {'table': {'family': 'inet', 'name': TABLE}},
        {'chain': {'family': 'inet', 'table': TABLE, 'name': 'prerouting',
                   'type': 'filter', 'hook': 'prerouting', 'prio': -310, 'policy': 'accept'}},
        {'rule': {'family': 'inet', 'table': TABLE, 'chain': 'prerouting',
                  'expr': [{'match': {'op': '==', 'left': {'payload': {'protocol': 'ip', 'field': 'daddr'}},
                                      'right': {'prefix': {'addr': '127.0.0.0', 'len': 8}}}},
                           {'match': {'op': '!=', 'left': {'meta': {'key': 'iifname'}}, 'right': 'lo'}},
                           {'drop': None}]}},
        {'chain': {'family': 'inet', 'table': TABLE, 'name': 'forward',
                   'type': 'filter', 'hook': 'forward', 'prio': -10, 'policy': 'accept'}},
        {'rule': {'family': 'inet', 'table': TABLE, 'chain': 'forward',
                  'expr': [{'match': {'op': '==', 'left': {'meta': {'key': 'oifname'}}, 'right': 'mcps*'}},
                           {'match': {'op': '==', 'left': {'ct': {'key': 'state'}},
                                      'right': {'set': ['invalid', 'new', 'untracked']}}},
                           {'drop': None}]}},
    ]

def check_rules(install=False):
    import json
    if install:
        # Replace only this dedicated table, atomically. No global flush.
        tables = json.loads(nft('-j', 'list', 'tables'))['nftables']
        exists = any(t.get('table', {}).get('family') == 'inet' and
                     t.get('table', {}).get('name') == TABLE for t in tables)
        nft('-f', '-', data=('delete table inet '+TABLE+'\n' if exists else '')+RULESET)
    rules = json.loads(nft('-j', 'list', 'table', 'inet', TABLE))['nftables']
    actual = []
    for entry in rules:
        if 'metainfo' in entry:
            continue
        for obj in entry.values():
            obj.pop('handle', None)
        actual.append(entry)
    if actual != expected_rules():
        raise RuntimeError('unexpected nftables guard contract')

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
                client.settimeout(2)
                try:
                    check_rules()
                    client.sendall(('mcp-suite-legacy-guard-v1 '+daemon+'\n').encode())
                except (OSError, RuntimeError, subprocess.SubprocessError):
                    # Empty response = fail closed. Never report proof from an
                    # absent or reordered firewall rule.
                    pass

if __name__ == '__main__':
    main()
