#!/usr/bin/env python3
"""Check Cesium MCP Viewer, authenticated API/MCP and WebSocket proxy."""

import base64
import json
import os
from pathlib import Path
import socket
from urllib import error, request


HOST = os.environ.get('CESIUM_TEST_HOST', '172.18.0.3')
PORT = int(os.environ.get('CESIUM_TEST_PORT', '31581'))
BASE = f'http://{HOST}:{PORT}'
SECRETS = Path('/etc/cesium-mcp/secrets.env')


def http(path, headers=None, body=None):
    req = request.Request(BASE + path, headers=headers or {},
                          data=None if body is None else json.dumps(body).encode())
    try:
        with request.urlopen(req, timeout=15) as resp:
            return resp.status, resp.read()
    except error.HTTPError as exc:
        return exc.code, exc.read()


def check(actual, expected, label):
    if actual != expected:
        raise RuntimeError(f'{label}: expected HTTP {expected}, got {actual}')
    print(f'{label}: HTTP {actual}')


def mcp_response(body):
    for line in body.splitlines():
        if line.startswith(b'data:'):
            return json.loads(line[5:].strip())
    return json.loads(body)


def websocket_probe(token):
    protocols = ['cesium-mcp', 'cesium-token.' + base64.urlsafe_b64encode(token.encode()).rstrip(b'=').decode()]
    key = base64.b64encode(os.urandom(16)).decode()
    with socket.create_connection((HOST, PORT), timeout=10) as sock:
        sock.sendall((f'GET /?session=deployment-smoke HTTP/1.1\r\n'
                      f'Host: {HOST}:{PORT}\r\n'
                      'Upgrade: websocket\r\n'
                      'Connection: Upgrade\r\n'
                      f'Origin: {BASE}\r\n'
                      f'Sec-WebSocket-Key: {key}\r\n'
                      'Sec-WebSocket-Version: 13\r\n'
                      f'Sec-WebSocket-Protocol: {", ".join(protocols)}\r\n\r\n').encode())
        status = sock.recv(1024).split(b'\r\n', 1)[0]
        if b' 101 ' not in status:
            raise RuntimeError(f'Viewer WebSocket upgrade failed: {status.decode(errors="replace")}')
    print('Viewer WebSocket upgrade: HTTP 101')


def main():
    values = dict(line.split('=', 1) for line in SECRETS.read_text().splitlines() if '=' in line)
    token = values['CESIUM_AUTH_TOKEN']
    auth = {'Authorization': f'Bearer {token}'}

    status, _ = http('/healthz')
    check(status, 200, 'Nginx health')
    status, html = http('/')
    check(status, 200, 'Viewer HTML')
    if b'cesium' not in html.lower():
        raise RuntimeError('Viewer HTML does not contain Cesium')
    status, bridge = http('/bridge.js')
    check(status, 200, 'Browser bridge')
    if not bridge:
        raise RuntimeError('Browser bridge is empty')

    status, _ = http('/api/status')
    check(status, 401, 'Anonymous API rejected')
    status, body = http('/api/status', auth)
    check(status, 200, 'Authenticated API')
    if json.loads(body).get('server') != 'cesium-mcp-runtime':
        raise RuntimeError('Unexpected runtime status payload')

    headers = {**auth, 'Accept': 'application/json, text/event-stream',
               'Content-Type': 'application/json', 'MCP-Protocol-Version': '2026-07-28',
               'Mcp-Method': 'tools/list'}
    body = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list',
            'params': {'_meta': {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': {'name': 'deployment-smoke', 'version': '1.0'},
                'io.modelcontextprotocol/clientCapabilities': {},
            }}}
    status, _ = http('/mcp', {'Content-Type': 'application/json',
                             'Accept': 'application/json, text/event-stream'}, body)
    check(status, 401, 'Anonymous MCP rejected')
    status, result = http('/mcp', headers, body)
    check(status, 200, 'Authenticated MCP tools/list')
    tools = mcp_response(result).get('result', {}).get('tools')
    if not isinstance(tools, list) or not tools:
        raise RuntimeError('MCP tools/list did not return any tools')
    print(f'MCP tools available: {len(tools)}')

    websocket_probe(token)
    print('Cesium MCP live deployment smoke test: PASS')


if __name__ == '__main__':
    main()
