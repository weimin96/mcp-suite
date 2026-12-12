import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pluginLicense} from '../apps/control-plane/src/plugin-license.js';

const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({type: 'spki', format: 'pem'}).toString();
function signed(claims: object) {
  const payload = Buffer.from(JSON.stringify(claims));
  return JSON.stringify({payload: payload.toString('base64url'), signature: sign(null, payload, keys.privateKey).toString('base64url')});
}
const claims = (expiresAt = new Date(Date.now() + 60_000).toISOString()) => ({customer: 'Acme', installationId: 'install-1', issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt, entitlements: ['plugin.alpha']});

test('Ed25519 license enforces entitlement and expiry; tampering fails closed', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plugin-license-'));
  try {
    const env = {MCP_CONTROL_DATA_DIR: dir, MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY: publicKey, MCP_CONTROL_INSTALLATION_ID: 'install-1', MCP_CONTROL_PLUGIN_LICENSE: signed(claims())};
    const license = pluginLicense(env);
    assert.equal(license.status().mode, 'licensed');
    assert.doesNotThrow(() => license.assertCanEnable('plugin.alpha'));
    assert.throws(() => license.assertAllowed('plugin.other'));
    assert.equal(pluginLicense({...env, MCP_CONTROL_INSTALLATION_ID: 'different-install'}).status().mode, 'invalid');
    assert.throws(() => pluginLicense({...env, MCP_CONTROL_PLUGIN_LICENSE: signed(claims(new Date(Date.now() - 1).toISOString()))}).assertAllowed('plugin.alpha'));
    const envelope = JSON.parse(env.MCP_CONTROL_PLUGIN_LICENSE);
    envelope.payload = Buffer.from(JSON.stringify(claims())).toString('base64url');
    assert.equal(pluginLicense({...env, MCP_CONTROL_PLUGIN_LICENSE: JSON.stringify(envelope)}).status().mode, 'invalid');
    assert.equal(pluginLicense({MCP_CONTROL_DATA_DIR: dir}).status().mode, 'invalid', 'configured mode survives missing environment settings');
    assert.throws(() => pluginLicense({MCP_CONTROL_DATA_DIR: dir}).assertAllowed('plugin.alpha'));
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('unconfigured installation remains in development mode', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plugin-license-'));
  try { const license = pluginLicense({MCP_CONTROL_DATA_DIR: dir}); assert.equal(license.status().mode, 'development'); assert.doesNotThrow(() => license.assertAllowed('anything')); }
  finally { rmSync(dir, {recursive: true, force: true}); }
});

test('renewal persists across restart, refuses stale and wrong-installation grants, and expires without fallback', () => {
  const dir=mkdtempSync(path.join(tmpdir(),'plugin-license-renew-'));
  try{
    const now=Date.now();
    const original={...claims(),issuedAt:new Date(now-2000).toISOString()};
    const replacement={...original,issuedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+120000).toISOString(),entitlements:['plugin.beta']};
    const env={MCP_CONTROL_DATA_DIR:dir,MCP_CONTROL_PLUGIN_LICENSE_PUBLIC_KEY:publicKey,MCP_CONTROL_INSTALLATION_ID:'install-1',MCP_CONTROL_PLUGIN_LICENSE:signed(original)};
    const license=pluginLicense(env);
    assert.throws(()=>license.renew!(signed({...replacement,installationId:'wrong'})),{status:400});
    assert.throws(()=>license.renew!(signed(original)),{status:409});
    license.renew!(signed(replacement));
    assert.doesNotThrow(()=>license.assertAllowed('plugin.beta'));
    assert.throws(()=>license.assertAllowed('plugin.alpha'));
    const restarted=pluginLicense(env);
    assert.doesNotThrow(()=>restarted.assertAllowed('plugin.beta'));
    assert.throws(()=>restarted.assertAllowed('plugin.alpha'));
    assert.throws(()=>restarted.renew!(signed(original)),{status:409});
  }finally{rmSync(dir,{recursive:true,force:true});}
});
