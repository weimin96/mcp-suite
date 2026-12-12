import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePluginManifest} from '@mcp-suite/control-contracts/plugin-manifest';
import {dataCompatibility} from '../src/plugin-data-compatibility.js';

test('signed data schema compatibility is mutual, explicit and requires a checkpoint for a different write version',()=>{
 const base={schemaVersion:1,id:'fixture.data',version:'1.0.0',capabilities:['mcp'],runtime:{kind:'container',image:'fixture:1',port:8080}};
 const old=validatePluginManifest(base);
 const schema=(writeVersion:number,readVersions:number[])=>validatePluginManifest({...base,dataSchema:{writeVersion,readVersions}});
 assert.equal(dataCompatibility(old,old).status,'legacy');
 assert.equal(dataCompatibility(old,schema(1,[1])).status,'unknown');
 assert.equal(dataCompatibility(schema(1,[1]),schema(2,[1,2])).status,'migration_required');
 assert.equal(dataCompatibility(schema(1,[1,2]),schema(2,[2])).status,'migration_required');
 assert.deepEqual(dataCompatibility(schema(1,[1,2]),schema(2,[1,2])),{status:'compatible',from:1,to:2,requiresCheckpoint:true});
 assert.equal(dataCompatibility(schema(1,[1]),schema(1,[1,2])).requiresCheckpoint,false);
 for(const invalid of [[0,[0]],[1,[2]],[1,[1,1]],[1,[]],[1,[1,-1]]] as [number,number[]][])assert.throws(()=>schema(...invalid));
});
