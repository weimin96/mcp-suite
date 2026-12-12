import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {chmod,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/db.js';
import {snapshot} from '../src/snapshot.js';
import {
  CONTROL_APPLICATION_ID,CONTROL_MIGRATIONS,CONTROL_SCHEMA_VERSION,supportedControlSchema,
} from '../src/control-schema.js';

const sql=new URL('../sql/',import.meta.url);

test('migration registry covers every file in a contiguous append-only sequence',async()=>{
  const files=(await readdir(sql)).filter(s=>s.endsWith('.sql')).sort();
  assert.deepEqual(files,CONTROL_MIGRATIONS);
  files.forEach((name,index)=>assert.ok(name.startsWith(String(index+1).padStart(3,'0')+'-')));
  for(const version of [0,0.5,-1,CONTROL_SCHEMA_VERSION+1,null,'1'])assert.equal(supportedControlSchema(version),false);
});

test('all historical schemas snapshot and migrate in order without unfreezing writes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-schema-chain-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'source.sqlite');
  for(const [index,file] of CONTROL_MIGRATIONS.entries()){
    const db=new DatabaseSync(path);
    try{
      db.exec('PRAGMA application_id='+CONTROL_APPLICATION_ID+'; PRAGMA foreign_keys=ON;');
      db.exec(await readFile(new URL(file,sql),'utf8'));
      if(index===0)db.exec('UPDATE mcp_control_state SET writes_frozen=1 WHERE singleton=1');
      db.exec('PRAGMA user_version='+(index+1));
    }finally{db.close();}
    await chmod(path,0o600);
    const copy=join(dir,'v'+(index+1)+'.sqlite');
    await snapshot(path,copy);
    const opened=new Store(copy,{mustExist:true});
    try{
      await opened.init();
      opened.pluginAccessRead(db=>{
        assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,CONTROL_SCHEMA_VERSION);
        assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
      });
      assert.throws(()=>opened.pluginAccessWrite(()=>null),{status:409});
    }finally{await opened.close();}
  }
});

test('a failed migration keeps schema and version intact; newer unknown stores remain untouched',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'mcp-schema-atomic-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'v18.sqlite');
  const db=new DatabaseSync(path);
  try{
    for(const file of CONTROL_MIGRATIONS.slice(0,18))db.exec(await readFile(new URL(file,sql),'utf8'));
    // Deliberately conflict with the second DDL operation of v19.
    db.exec('PRAGMA application_id='+CONTROL_APPLICATION_ID+'; PRAGMA user_version=18;');
    db.exec('CREATE TRIGGER mcp_plugin_management_changed AFTER UPDATE ON mcp_plugins BEGIN SELECT 1; END');
  }finally{db.close();}
  await chmod(path,0o600);
  await assert.rejects(new Store(path,{mustExist:true}).init(),/already exists/);
  const check=new DatabaseSync(path);
  try{
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version,18);
    assert.equal(check.prepare("SELECT 1 FROM pragma_table_info('mcp_plugins') WHERE name='config_revision'").get(),undefined);
    check.exec('PRAGMA user_version='+(CONTROL_SCHEMA_VERSION+1));
  }finally{check.close();}
  await assert.rejects(new Store(path).init(),/不支持/);
  await assert.rejects(snapshot(path,join(dir,'future-copy.sqlite')));
});
