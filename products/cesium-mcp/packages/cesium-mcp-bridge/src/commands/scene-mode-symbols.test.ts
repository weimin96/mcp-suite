import * as Cesium from 'cesium'
import { describe, expect, it, vi } from 'vitest'
import { SceneModeSymbols } from './scene-mode-symbols'

function fixture(initialMode = Cesium.SceneMode.SCENE3D) {
  const morphComplete = new Cesium.Event()
  const scene = {
    mode: initialMode,
    morphComplete,
    requestRender: vi.fn(),
  }
  const entities = new Cesium.EntityCollection()
  const dataSources = new Cesium.DataSourceCollection()
  const viewer = { scene, entities, dataSources } as unknown as Cesium.Viewer
  return {
    scene, entities, dataSources, viewer,
    morph(mode: Cesium.SceneMode) {
      scene.mode = mode
      morphComplete.raiseEvent()
    },
  }
}

function addProject(entities: Cesium.EntityCollection, name = '楼盘 A') {
  return entities.add(new Cesium.Entity({
    name,
    position: Cesium.Cartesian3.fromDegrees(114.02, 22.64, 0),
    billboard: { image: 'data:image/png;base64,foo', heightReference: Cesium.HeightReference.CLAMP_TO_GROUND },
    label: { text: name, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND },
    point: { pixelSize: 12, heightReference: Cesium.HeightReference.CLAMP_TO_GROUND },
  }))
}

function height(property: Cesium.Property | undefined) {
  return property?.getValue(Cesium.JulianDate.now())
}

describe('2D/3D entity visibility compatibility', () => {
  it('keeps GeoJSON project points, labels and markers in 2D, restoring exactly the authored 3D properties', async () => {
    const f = fixture()
    const source = new Cesium.CustomDataSource('2026 项目风险预警')
    const entity = addProject(source.entities)
    const original = {
      point: entity.point!.heightReference,
      billboard: entity.billboard!.heightReference,
      label: entity.label!.heightReference,
      position: entity.position,
    }
    await f.dataSources.add(source)
    const manager = new SceneModeSymbols(f.viewer)
    f.morph(Cesium.SceneMode.SCENE2D)
    for (const graphic of [entity.point, entity.billboard, entity.label]) {
      expect(height(graphic!.heightReference)).toBe(Cesium.HeightReference.NONE)
    }
    expect(entity.position).toBe(original.position)
    expect(f.scene.requestRender).toHaveBeenCalled()
    f.morph(Cesium.SceneMode.SCENE3D)
    expect(entity.billboard!.heightReference).toBe(original.billboard)
    expect(entity.point!.heightReference).toBe(original.point)
    expect(entity.label!.heightReference).toBe(original.label)
    manager.dispose()
  })

  it('also handles a new GeoJSON datasource and manually added point while already in 2D', async () => {
    const f = fixture(Cesium.SceneMode.SCENE2D)
    const manager = new SceneModeSymbols(f.viewer)
    const source = new Cesium.CustomDataSource('new layer while 2D')
    const beforeAdd = addProject(source.entities)
    await f.dataSources.add(source)
    expect(height(beforeAdd.billboard!.heightReference)).toBe(Cesium.HeightReference.NONE)
    const afterAdd = addProject(source.entities, '楼盘 B')
    expect(height(afterAdd.label!.heightReference)).toBe(Cesium.HeightReference.NONE)
    const direct = addProject(f.entities, '直接标记')
    expect(height(direct.point!.heightReference)).toBe(Cesium.HeightReference.NONE)
    f.morph(Cesium.SceneMode.SCENE3D)
    expect(height(afterAdd.billboard!.heightReference)).toBe(Cesium.HeightReference.CLAMP_TO_GROUND)
    expect(height(direct.label!.heightReference)).toBe(Cesium.HeightReference.CLAMP_TO_GROUND)
    manager.dispose()
  })

  it('respects explicit elevation and height edits, including edits made while in 2D', async () => {
    const f = fixture()
    const entity = addProject(f.entities)
    const relative = new Cesium.ConstantProperty(Cesium.HeightReference.RELATIVE_TO_GROUND)
    entity.label!.heightReference = relative
    const manager = new SceneModeSymbols(f.viewer)
    f.morph(Cesium.SceneMode.SCENE2D)
    expect(entity.label!.heightReference).toBe(relative)
    const changed = new Cesium.ConstantProperty(Cesium.HeightReference.NONE)
    entity.billboard!.heightReference = changed
    f.morph(Cesium.SceneMode.SCENE3D)
    expect(entity.billboard!.heightReference).toBe(changed)
    expect(height(entity.point!.heightReference)).toBe(Cesium.HeightReference.CLAMP_TO_GROUND)
    manager.dispose()
  })

  it('retains the current mode during scene morphing and cleans up observers on disposal', async () => {
    const f = fixture()
    const entity = addProject(f.entities)
    const original = entity.billboard!.heightReference
    const manager = new SceneModeSymbols(f.viewer)
    f.morph(Cesium.SceneMode.MORPHING)
    expect(entity.billboard!.heightReference).toBe(original)
    f.morph(Cesium.SceneMode.SCENE2D)
    expect(entity.billboard!.heightReference).not.toBe(original)
    manager.dispose()
    expect(entity.billboard!.heightReference).toBe(original)
    f.morph(Cesium.SceneMode.SCENE2D)
    expect(entity.billboard!.heightReference).toBe(original)
  })

  it('removes datasource listeners when a layer is deleted', async () => {
    const f = fixture(Cesium.SceneMode.SCENE2D)
    const manager = new SceneModeSymbols(f.viewer)
    const source = new Cesium.CustomDataSource('removable')
    const entity = addProject(source.entities)
    await f.dataSources.add(source)
    expect(height(entity.point!.heightReference)).toBe(Cesium.HeightReference.NONE)
    expect(f.dataSources.remove(source)).toBe(true)
    const afterRemove = addProject(source.entities, 'orphan')
    expect(height(afterRemove.billboard!.heightReference)).toBe(Cesium.HeightReference.CLAMP_TO_GROUND)
    manager.dispose()
  })
})
