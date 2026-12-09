import {test} from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeMonitor} from './monitor.js';

test('runtime monitor separates customers, requests, tools and live streams',()=>{
  const monitor=new RuntimeMonitor();
  const finishProtocol=monitor.beginProtocol('customer-a');
  const finishTool=monitor.beginTool('customer-a',{label:'model_add_primitive',projectId:'project-a'});
  const finishConnection=monitor.beginHttp('customer-a',{kind:'connection',label:'实时模型连接',projectId:'project-a'});
  const finishHttp=monitor.beginHttp('customer-b',{kind:'http',label:'GET /api/projects'});
  const activeA=monitor.snapshot('customer-a');
  assert.equal(activeA.totalRequests,1);
  assert.equal(activeA.totalToolCalls,1);
  assert.equal(activeA.activeRequests.length,1);
  assert.equal(activeA.activeRequests[0].projectId,'project-a');
  assert.equal(activeA.activeConnections.length,1);
  assert.equal(monitor.snapshot('customer-b').activeRequests.length,1);
  finishProtocol(true);finishTool(false);finishTool(false);finishConnection(true);finishHttp(true);
  const completedA=monitor.snapshot('customer-a');
  assert.equal(completedA.completedToolCalls,1);
  assert.equal(completedA.failedToolCalls,1);
  assert.equal(completedA.completedRequests,1);
  assert.equal(completedA.activeRequests.length,0);
  assert.equal(completedA.activeConnections.length,0);
  assert.equal(monitor.snapshot('customer-b').completedRequests,1);
  assert.equal(monitor.snapshot('unknown').totalRequests,0);
});

test('latest uncommitted model previews are isolated and cleared after commit',()=>{
  const monitor=new RuntimeMonitor();
  monitor.recordPreview('customer-a','project-a','preview-a',4);
  monitor.recordPreview('customer-a','project-a','preview-b',5);
  assert.equal(monitor.snapshot('customer-a').previews.length,1);
  assert.equal(monitor.snapshot('customer-a').previews[0].previewId,'preview-b');
  assert.equal(monitor.snapshot('customer-b').previews.length,0);
  monitor.clearPreview('customer-a','project-a','preview-a');
  assert.equal(monitor.snapshot('customer-a').previews.length,1);
  monitor.clearPreview('customer-a','project-a','preview-b');
  assert.equal(monitor.snapshot('customer-a').previews.length,0);
});
