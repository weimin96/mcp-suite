/// <reference types="node" />
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildExactCadFeaturePatch,exactCadParameterFields,exactCadStepFileName,
  formatMeasurement,normalizeExactCadOutputs,parseExactCadDocumentText,
  readExactCadFeatureDraft,type ExactCadDocument,type ExactCadFeature
} from './exactCad';

const inspection={
  valid:true,
  kind:'solid',
  volume:1000.5,
  area:600.25,
  center_of_mass:[10,20,2] as const,
  bounds:{min:[0,0,0] as const,max:[20,20,4] as const},
  topology:{faces:6,edges:12,vertices:8}
};
const document:ExactCadDocument={
  version:1,units:'mm',
  features:[{id:'plate',kind:'box',size:[20,20,4],origin:[0,0,0]}],
  outputs:[{id:'plate-out',featureId:'plate'}]
};

test('normalizes array outputs in library replay order',()=>{
  const outputs=normalizeExactCadOutputs([
    {outputId:'plate-out',featureId:'plate',inspection}
  ],document);
  assert.equal(outputs.length,1);
  assert.equal(outputs[0].outputId,'plate-out');
  assert.equal(outputs[0].inspection.volume,1000.5);
  assert.deepEqual(outputs[0].inspection.center_of_mass,[10,20,2]);
});

test('normalizes record outputs and raw inspection values',()=>{
  const outputs=normalizeExactCadOutputs({
    'plate-out':inspection,
    'extra-out':{outputId:'extra-out',featureId:'extra',inspection}
  },document);
  assert.deepEqual(outputs.map(output=>output.outputId),['plate-out','extra-out']);
  assert.equal(outputs[0].featureId,'plate');
  assert.equal(outputs[1].featureId,'extra');
});

test('normalizes array entries without IDs from the document output order',()=>{
  const outputs=normalizeExactCadOutputs([inspection],document);
  assert.equal(outputs[0].outputId,'plate-out');
  assert.equal(outputs[0].featureId,'plate');
});

test('rejects malformed output measurements instead of hiding them',()=>{
  assert.throws(
    ()=>normalizeExactCadOutputs({bad:{inspection:{volume:1}}},document),
    /精确输出 bad/
  );
  assert.throws(
    ()=>normalizeExactCadOutputs([inspection],{...document,outputs:[]}),
    /缺少 outputId/
  );
  assert.throws(
    ()=>normalizeExactCadOutputs('not-outputs',document),
    /数组或按输出 ID/
  );
});

test('typed field definitions cover primitives, transforms and blends',()=>{
  for(const kind of ['box','cylinder','cone','sphere','torus','translate','rotate','scale']){
    assert.ok(exactCadParameterFields({kind}).length>0,kind);
  }
  for(const kind of ['fillet','chamfer']){
    const fields=exactCadParameterFields({kind});
    assert.ok(fields.some(field=>field.type==='edges'),kind);
    assert.ok(fields.every(field=>field.type!=='edges'||field.key==='edges'),kind);
  }
  assert.equal(exactCadParameterFields({kind:'unknown'}).length,0);
});

test('feature patches contain only changed typed parameters',()=>{
  const feature:ExactCadFeature={id:'plate',kind:'box',size:[20,20,4],origin:[0,0,0]};
  const draft=readExactCadFeatureDraft(feature);
  assert.deepEqual(draft.size,[20,20,4]);
  assert.equal(buildExactCadFeaturePatch(feature,draft),null);

  draft.size=[24,20,4];
  assert.deepEqual(buildExactCadFeaturePatch(feature,draft),{
    kind:'box',featureId:'plate',params:{size:[24,20,4]}
  });

  draft.origin=[1,2,3];
  assert.deepEqual(buildExactCadFeaturePatch(feature,draft),{
    kind:'box',featureId:'plate',params:{size:[24,20,4],origin:[1,2,3]}
  });
});

test('feature patches preserve arrays as copies and reject invalid typed values',()=>{
  const feature:ExactCadFeature={id:'move',kind:'translate',source:'plate',offset:[0,0,0]};
  const draft=readExactCadFeatureDraft(feature);
  const offset=draft.offset as number[];
  offset[0]=5;
  assert.deepEqual(feature.offset,[0,0,0]);

  assert.throws(
    ()=>buildExactCadFeaturePatch({id:'scale',kind:'scale',source:'plate',center:[0,0,0],factor:1},
      {source:'plate',center:[0,0,0],factor:0}),
    /比例/
  );
  assert.throws(
    ()=>buildExactCadFeaturePatch({id:'box',kind:'box',size:[1,1,1],origin:[0,0,0]},
      {size:[1,Number.NaN,1],origin:[0,0,0]}),
    /尺寸/
  );
});

test('param text parsing keeps the documented JSON language',()=>{
  assert.throws(()=>parseExactCadDocumentText(''),/不能为空/);
  assert.throws(()=>parseExactCadDocumentText('{'),/JSON 语法错误/);
  assert.throws(()=>parseExactCadDocumentText('[]'),/必须是对象/);
  assert.deepEqual(parseExactCadDocumentText(JSON.stringify(document)),document);
});

test('measurement and STEP filenames stay bounded and path-safe',()=>{
  assert.equal(formatMeasurement(0),'0');
  assert.equal(formatMeasurement(12.5),'12.5');
  assert.equal(exactCadStepFileName('plate-out',7),'exact-plate-out-r7.step');
  assert.equal(exactCadStepFileName('../escape',7),'exact-___escape-r7.step');
});
