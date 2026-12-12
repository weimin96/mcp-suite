#!/usr/bin/env node
import {readFileSync, writeFileSync} from 'node:fs';
import {createPrivateKey, sign} from 'node:crypto';

const [customer, installationId, expiresAt, entitlements, output] = process.argv.slice(2);
const keyFile = process.env.MCP_PLUGIN_LICENSE_SIGNING_KEY_FILE;
if (!keyFile || !customer || !installationId || !expiresAt || !entitlements || !output || process.argv.length !== 7) {
  throw new Error('用法: MCP_PLUGIN_LICENSE_SIGNING_KEY_FILE=/secure/private.pem node scripts/plugin-license.mjs <customer> <installationId> <expiresAt-ISO> <plugin-id,...> <output>');
}
if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) throw new Error('expiresAt 必须是未来时间');
const ids = entitlements.split(',');
if (!ids.length || ids.some(id => !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) || new Set(ids).size !== ids.length) throw new Error('entitlements 无效');
const claims = {customer, installationId, issuedAt: new Date().toISOString(), expiresAt: new Date(expiresAt).toISOString(), entitlements: ids.sort()};
const payload = Buffer.from(JSON.stringify(claims));
const envelope = {payload: payload.toString('base64url'), signature: sign(null, payload, createPrivateKey(readFileSync(keyFile))).toString('base64url')};
writeFileSync(output, JSON.stringify(envelope) + '\n', {flag: 'wx', mode: 0o600});
