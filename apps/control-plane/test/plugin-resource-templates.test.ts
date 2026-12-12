import test from 'node:test';
import assert from 'node:assert/strict';
import {bindResourceTemplate,resolveResourceTemplate} from '../src/plugin-resource-templates.js';

test('simple RFC6570 template binding preserves variables and isolates plugin namespace',()=>{
 const first=bindResourceTemplate('fixture.a','revision-1','file:///records/{name}?lang={lang}')!;
 const second=bindResourceTemplate('fixture.b','revision-2','file:///records/{name}?lang={lang}')!;
 assert.notEqual(first.uriTemplate,second.uriTemplate);
 const bindings=[first.binding,second.binding];
 assert.equal(resolveResourceTemplate(bindings,first.uriTemplate.replace('{name}','%E4%B8%AD%E6%96%87').replace('{lang}','en'))?.uri,'file:///records/%E4%B8%AD%E6%96%87?lang=en');
 for(const bad of ['..','%2F','%5c','%252f','%00','a/b','a?b','%zz','']){
  assert.equal(resolveResourceTemplate(bindings,first.binding.prefix+bad+'/en'),undefined);
 }
 assert.equal(resolveResourceTemplate(bindings,'file:///records/a?lang=en'),undefined);
 for(const source of ['file:///a/{+path}','file:///a/{names*}','file:///a/{x}/{x}','file:///a/{?q}','file:///a/{name:2}','https://{host}/records'])assert.equal(bindResourceTemplate('fixture.a','r',source),undefined);
});
