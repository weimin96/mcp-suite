import test from 'node:test';
import assert from 'node:assert/strict';
import {readEgressPolicy} from '../src/plugin-egress.js';

test('egress policy is finite, exact IPv4/port pairs and cannot be supplied as a proxy URL',()=>{
 const make=(route:unknown)=>JSON.stringify({'fixture.egress':[route]});
 const good={listenPort:9000,targetIp:'10.12.3.4',targetPort:443};
 assert.deepEqual(readEgressPolicy(make(good)).get('fixture.egress'),[good]);
 for(const targetIp of ['localhost','127.0.0.1','169.254.169.254','0.0.0.0','255.255.255.255','::1','10.0.0.0/8','https://example.com','224.0.0.1'])
  assert.throws(()=>readEgressPolicy(make({...good,targetIp})));
 assert.throws(()=>readEgressPolicy(make({...good,listenPort:80})));
 assert.throws(()=>readEgressPolicy(make({...good,targetPort:65536})));
 assert.throws(()=>readEgressPolicy(make({...good,proxy:'arbitrary'})));
 assert.throws(()=>readEgressPolicy(JSON.stringify({'fixture.egress':[good,good]})));
 assert.throws(()=>readEgressPolicy('[]'));
});
