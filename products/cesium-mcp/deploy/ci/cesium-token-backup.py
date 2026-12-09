#!/usr/bin/env python3
"""Back up the live Cesium MCP token locally and as a versionable AES-GCM blob.

Source of truth is the deployment host's root-only secrets.env. This script
never prints credentials. The plaintext backup is gitignored; the AES key is
kept *outside* the checkout and must be backed up separately.
"""

import argparse
import base64
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


ROOT = Path(__file__).resolve().parents[2]
PLAINTEXT = ROOT / '.secrets.local' / 'cesium-mcp.env'
ENCRYPTED = ROOT / 'deploy' / 'secrets' / 'cesium-mcp.enc.json'
KEY = Path.home() / '.config' / 'cesium-mcp' / 'backup.key'
SERVER = '172.18.0.3'
SERVER_FILE = '/etc/cesium-mcp/secrets.env'
AAD = b'cesium-mcp/server-secrets:v1'


def secure_directory(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.is_symlink():
        raise ValueError(f'Refusing symlink directory: {path}')
    path.chmod(0o700)


def atomic_write(path: Path, data: bytes, *, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink():
        raise ValueError(f'Refusing symlink file: {path}')
    fd, temporary = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def validate(data: bytes) -> bytes:
    lines = data.decode('utf-8').splitlines()
    matches = [line for line in lines if line.startswith('CESIUM_AUTH_TOKEN=')]
    if len(matches) != 1 or not re.fullmatch(r'CESIUM_AUTH_TOKEN=[0-9a-fA-F]{64}', matches[0]):
        raise ValueError('Expected one 32-byte hexadecimal CESIUM_AUTH_TOKEN entry')
    if not data.endswith(b'\n'):
        raise ValueError('Expected newline-terminated env file')
    return data


def load_key(*, create: bool = False) -> bytes:
    if not KEY.exists():
        if not create:
            raise FileNotFoundError(f'Encryption key missing: {KEY}; restore key from separate backup')
        secure_directory(KEY.parent)
        atomic_write(KEY, base64.b64encode(os.urandom(32)) + b'\n', mode=0o600)
    if KEY.is_symlink() or stat.S_IMODE(KEY.stat().st_mode) & 0o077:
        raise PermissionError(f'Encryption key must be a non-symlink, mode 0600: {KEY}')
    key = base64.b64decode(KEY.read_bytes().strip(), validate=True)
    if len(key) != 32:
        raise ValueError('Encryption key must contain exactly 32 bytes')
    return key


def server_bytes() -> bytes:
    result = subprocess.run(
        ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', SERVER,
         f'cat {SERVER_FILE}'],
        check=True, capture_output=True,
    )
    return validate(result.stdout)


def decrypt() -> bytes:
    envelope = json.loads(ENCRYPTED.read_text(encoding='utf-8'))
    if envelope.get('version') != 1 or envelope.get('algorithm') != 'AES-256-GCM':
        raise ValueError('Unsupported encryption envelope')
    nonce = base64.b64decode(envelope['nonce'], validate=True)
    ciphertext = base64.b64decode(envelope['ciphertext'], validate=True)
    return validate(AESGCM(load_key()).decrypt(nonce, ciphertext, AAD))


def backup() -> None:
    data = server_bytes()
    key = load_key(create=True)
    nonce = os.urandom(12)
    ciphertext = AESGCM(key).encrypt(nonce, data, AAD)
    envelope = {
        'version': 1,
        'algorithm': 'AES-256-GCM',
        'nonce': base64.b64encode(nonce).decode(),
        'ciphertext': base64.b64encode(ciphertext).decode(),
    }
    secure_directory(PLAINTEXT.parent)
    atomic_write(PLAINTEXT, data, mode=0o600)
    atomic_write(ENCRYPTED, (json.dumps(envelope, indent=2) + '\n').encode(), mode=0o644)
    if decrypt() != PLAINTEXT.read_bytes():
        raise RuntimeError('Encrypted backup verification failed')
    print('Plaintext backup (Git-ignored):', PLAINTEXT)
    print('Encrypted backup (versionable):', ENCRYPTED)
    print('Separate encryption key (NOT in repo):', KEY)
    print('Live server token and locally encrypted backup match: PASS')


def verify(*, remote: bool) -> None:
    original = PLAINTEXT.read_bytes()
    if PLAINTEXT.is_symlink() or stat.S_IMODE(PLAINTEXT.stat().st_mode) & 0o077:
        raise PermissionError('Plaintext backup must be a non-symlink, mode 0600')
    if validate(original) != decrypt():
        raise RuntimeError('Plaintext and encrypted backup differ')
    print('Plaintext and encrypted backup match: PASS')
    if remote:
        if server_bytes() != original:
            raise RuntimeError('Live server secret differs from local backup')
        print('Live server secret and local backup match: PASS')


def restore_local() -> None:
    data = decrypt()
    secure_directory(PLAINTEXT.parent)
    atomic_write(PLAINTEXT, data, mode=0o600)
    print('Restored Git-ignored local plaintext:', PLAINTEXT)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['backup', 'verify', 'restore-local'])
    parser.add_argument('--remote', action='store_true', help='also verify against the live server')
    args = parser.parse_args()
    if args.command == 'backup':
        backup()
    elif args.command == 'verify':
        verify(remote=args.remote)
    else:
        restore_local()


if __name__ == '__main__':
    main()
