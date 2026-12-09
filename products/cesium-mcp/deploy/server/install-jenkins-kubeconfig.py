#!/usr/bin/env python3
"""Provision a namespaced Jenkins Kubernetes identity without logging its token."""

import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile


TARGET = Path('/data/storage/jenkins/ssh/cesium-mcp-kubeconfig')


def kubectl(*args: str) -> str:
    return subprocess.check_output(['kubectl', *args], text=True).strip()


def main() -> None:
    if TARGET.exists():
        print('Jenkins kubeconfig already exists; retained')
        return

    encoded = kubectl('-n', 'cesium-mcp', 'get', 'secret', 'cesium-mcp-deployer-token',
                      '-o', 'jsonpath={.data.token}')
    if not encoded:
        raise SystemExit('ServiceAccount token has not been populated')
    token = base64.b64decode(encoded, validate=True).decode()
    ca = kubectl('config', 'view', '--raw', '-o',
                 'jsonpath={.clusters[0].cluster.certificate-authority-data}')
    if not ca:
        raise SystemExit('Cannot read Kubernetes CA certificate')

    config = {
        'apiVersion': 'v1', 'kind': 'Config',
        'clusters': [{'name': 'cesium-mcp', 'cluster': {
            'server': 'https://172.18.0.3:6443',
            'certificate-authority-data': ca,
        }}],
        'users': [{'name': 'cesium-mcp-deployer', 'user': {'token': token}}],
        'contexts': [{'name': 'cesium-mcp', 'context': {
            'cluster': 'cesium-mcp', 'user': 'cesium-mcp-deployer',
            'namespace': 'cesium-mcp',
        }}],
        'current-context': 'cesium-mcp',
    }
    descriptor, temp = tempfile.mkstemp(prefix='.cesium-mcp-kubeconfig-', dir=TARGET.parent)
    try:
        with os.fdopen(descriptor, 'w') as stream:
            json.dump(config, stream)
            stream.write('\n')
        os.chown(temp, 1000, 1000)
        os.chmod(temp, 0o600)
        os.replace(temp, TARGET)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)
    print('Namespace-scoped Jenkins kubeconfig provisioned')


if __name__ == '__main__':
    main()
