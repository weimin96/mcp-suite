import { describe, expect, it, vi } from 'vitest'
import { VIEWER_IDENTIFY_CLUSTER_SCRIPT } from './viewer-script-identify-cluster.js'

type ElementStub = {
  children: ElementStub[]
  style: Record<string, string>
  className: string
  textContent: string
  type: string
  value: string
  attrs: Record<string, string>
  offsetWidth: number
  offsetHeight: number
  active: Set<string>
  classList: { add: (value: string) => void; remove: (value: string) => void }
  listeners: Record<string, (event?: { target: { closest: (selector: string) => ElementStub | null } }) => void>
  appendChild: (value: ElementStub) => void
  replaceChildren: () => void
  setAttribute: (key: string, value: string) => void
  getAttribute: (key: string) => string | undefined
  addEventListener: (name: string, callback: ElementStub['listeners'][string]) => void
  closest: (selector: string) => ElementStub | null
}

function element(): ElementStub {
  const el: ElementStub = {
    children: [], style: {}, className: '', textContent: '', type: '', value: '', attrs: {},
    offsetWidth: 370, offsetHeight: 350, active: new Set(),
    classList: { add: name => el.active.add(name), remove: name => el.active.delete(name) },
    listeners: {},
    appendChild: child => { el.children.push(child) },
    replaceChildren: () => { el.children = [] },
    setAttribute: (key, value) => { el.attrs[key] = value },
    getAttribute: key => el.attrs[key],
    addEventListener: (name, cb) => { el.listeners[name] = cb },
    closest: selector => selector === '[data-identify-index]' && el.attrs['data-identify-index'] !== undefined ? el : null,
  }
  return el
}

function fixture() {
  const els = Object.fromEntries([
    'identifyClusterPicker', 'identifyClusterHeading', 'identifyClusterSearch',
    'identifyClusterGroups', 'identifyClusterSummary', 'identifyClusterClose',
  ].map(id => [id, element()]))
  const get = (id: string) => els[id]
  const inspect = vi.fn()
  const hideAnnotationBar = vi.fn()
  const create = new Function(
    '$', 'document', 'window', 'Cesium', 'hideAnnotationBar',
    'identifyEntityLayer', 'featureDisplayName', 'inspectIdentifiedEntity',
    'selMode', 'identifyRequestId',
    VIEWER_IDENTIFY_CLUSTER_SCRIPT + `
      return {
        show: showIdentifyClusterPicker,
        hide: hideIdentifyClusterPicker,
        members: function () { return identifyClusterMembers },
        requestId: function () { return identifyRequestId },
      }
    `,
  ) as (...args: unknown[]) => {
    show: (entities: unknown[], anchor: { x: number; y: number }) => void
    hide: () => void
    members: () => Array<{ index: number; name: string; color: string; category: string }>
    requestId: () => number
  }
  const app = create(get, { createElement: element }, { innerWidth: 1000, innerHeight: 700 },
    { JulianDate: { now: () => 0 } }, hideAnnotationBar,
    (entity: { categoryField?: string }) => ({ categoryField: entity.categoryField ?? '等级' }),
    (name: string, properties: Record<string, string>, id: string) => properties['项目名称'] || name || id,
    inspect, 'identify', 0)
  return { app, els, inspect, hideAnnotationBar }
}

function feature(id: string, name: string, level: string, color: string) {
  return {
    id,
    name: '',
    billboard: { color: { getValue: () => ({ toCssColorString: () => color }) } },
    properties: {
      propertyNames: ['项目名称', '等级'],
      '项目名称': { getValue: () => name },
      '等级': { getValue: () => level },
    },
  }
}

describe('cluster member picker', () => {
  it('groups real Cesium members by category/color and sorts names', () => {
    const { app, els, hideAnnotationBar } = fixture()
    app.show([
      feature('c', '文华园', 'B', 'rgb(240, 20, 20)'),
      feature('a', '宝安村', 'A', 'rgb(20, 120, 240)'),
      feature('b', '南山城', 'A', 'rgb(20, 120, 240)'),
    ], { x: 980, y: 680 })
    expect(hideAnnotationBar).toHaveBeenCalledOnce()
    expect(els.identifyClusterPicker?.active.has('show')).toBe(true)
    expect(els.identifyClusterPicker?.style.left).toBe('620px')
    expect(els.identifyClusterPicker?.style.top).toBe('338px')
    expect(els.identifyClusterHeading?.textContent).toBe('聚合要素 · 3 个')
    const groups = els.identifyClusterGroups?.children ?? []
    expect(groups).toHaveLength(2)
    expect(groups[0]?.children[0]?.children[1]?.textContent).toBe('A · 2 个')
    expect(groups[0]?.children.slice(1).map(node => node.children[1]?.textContent)).toEqual(['宝安村', '南山城'])
    expect(groups[0]?.children[1]?.children[0]?.style.background).toBe('rgb(20, 120, 240)')
    expect(groups[1]?.children[0]?.children[1]?.textContent).toBe('B · 1 个')
    expect(els.identifyClusterSummary?.textContent).toBe('共 3 个项目')
  })

  it('filters large groups without discarding access to members beyond the first page', () => {
    const { app, els, inspect } = fixture()
    const features = Array.from({ length: 240 }, (_, i) =>
      feature('id-' + i, '普通项目' + i, 'A', 'rgb(10, 20, 30)'))
    features.push(feature('special', '唯一可选项目', 'A', 'rgb(10, 20, 30)'))
    app.show(features, { x: 200, y: 100 })
    expect(els.identifyClusterSummary?.textContent).toContain('显示前 200 个')
    expect(els.identifyClusterGroups?.children[0]?.children).toHaveLength(201)
    els.identifyClusterSearch!.value = '唯一可选项目'
    els.identifyClusterSearch!.listeners.input?.()
    expect(els.identifyClusterGroups?.children).toHaveLength(1)
    const item = els.identifyClusterGroups!.children[0]!.children[1]!
    expect(item.children[1]?.textContent).toBe('唯一可选项目')
    els.identifyClusterGroups!.listeners.click?.({ target: { closest: selector => item.closest(selector) } })
    expect(inspect).toHaveBeenCalledWith(features.at(-1), { x: 200, y: 100 }, 1)
    expect(app.members()).toHaveLength(0)
    expect(els.identifyClusterPicker?.active.has('show')).toBe(false)
  })

  it('closes without selecting and does not expose unrelated arbitrary graphic IDs', () => {
    const { app, els, inspect } = fixture()
    app.show([feature('one', '项目一', 'A', '#f00')], { x: 100, y: 100 })
    els.identifyClusterClose?.listeners.click?.()
    expect(app.members()).toHaveLength(0)
    expect(inspect).not.toHaveBeenCalled()
  })
})
