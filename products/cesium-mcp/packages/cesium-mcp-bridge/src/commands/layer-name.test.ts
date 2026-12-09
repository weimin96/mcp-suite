import { describe, expect, it } from 'vitest'
import * as Cesium from 'cesium'

import { geoJsonFeatureName } from './layer-name'

function feature(id: string, properties: Record<string, string>, name?: string) {
  return new Cesium.Entity({ id, name, properties: new Cesium.PropertyBag(properties) })
}

describe('GeoJSON default labels', () => {
  it('prefers human-readable project or other name fields over an opaque entity ID', () => {
    const e = feature('71800dc1-684d-4c10-a3a9-af64da1eadd1', {
      '项目名称': '莲花城项目', '等级': 'A级', name: '备用名称',
    }, '71800dc1-684d-4c10-a3a9-af64da1eadd1')
    expect(geoJsonFeatureName(e)).toBe('莲花城项目')
    expect(geoJsonFeatureName(e, '等级')).toBe('A级')
  })

  it('accepts conventional project_name and title but never generates UUID captions', () => {
    expect(geoJsonFeatureName(feature('point-1', { project_name: '城市更新工程' }))).toBe('城市更新工程')
    expect(geoJsonFeatureName(feature('point-2', { title: '商业片区' }))).toBe('商业片区')
    expect(geoJsonFeatureName(feature('point-3', { id: 'opaque' }, '11111111-2222-3333-4444-555555555555')))
      .toBeUndefined()
    expect(geoJsonFeatureName(feature('same', {}, 'same'))).toBeUndefined()
  })

  it('honors explicitly selected fields and avoids guessing a different caption', () => {
    const e = feature('a', { '项目名称': '明确名称', '等级': 'B' })
    expect(geoJsonFeatureName(e, '不存在的字段')).toBeUndefined()
    expect(geoJsonFeatureName(e, '等级')).toBe('B')
  })

  it('does not auto-label a GeoJSON UUID even when it appears in a name property', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    const e = feature('feature-id', { name: id, '项目名称': '真实项目名称' })
    expect(geoJsonFeatureName(e)).toBe('真实项目名称')
    expect(geoJsonFeatureName(feature('feature-id', { name: id }))).toBeUndefined()
    expect(geoJsonFeatureName(feature('feature-id', { name: id }), 'name')).toBe(id)
  })
})
