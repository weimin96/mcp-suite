import { strToU8, zipSync } from 'fflate'
import type { Presentation } from './presentation-schema.js'

export const pptxMimeType = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const relationshipTypes = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships'
const presentationType = 'application/vnd.openxmlformats-officedocument.presentationml'
const drawingNamespace = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const slideNamespaces = `xmlns:a="${drawingNamespace}" xmlns:r="${relationshipTypes}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"`
const colorMap = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"'

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

type Relationship = [type: string, target: string]

function relationships(entries: Relationship[]): string {
  return `<Relationships xmlns="${packageRelationships}">${entries.map(([type, target], index) => {
    const namespace = type === 'metadata/core-properties' ? packageRelationships : relationshipTypes
    return `<Relationship Id="rId${index + 1}" Type="${namespace}/${type}" Target="${target}"/>`
  }).join('')}</Relationships>`
}

function solidFill(color: string): string {
  return `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
}

function shapeTree(content = ''): string {
  return `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${content}</p:spTree>`
}

type Frame = [x: number, y: number, width: number, height: number]

function transform([x, y, width, height]: Frame): string {
  const emu = (inch: number) => Math.round(inch * 914400)
  return `<a:xfrm><a:off x="${emu(x)}" y="${emu(y)}"/><a:ext cx="${emu(width)}" cy="${emu(height)}"/></a:xfrm>`
}

function textShape(id: number, name: string, bounds: Frame, paragraphs: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr>${transform(bounds)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`
}

function paragraph(text: string, points: number, color: string, style: 'title' | 'body' | 'bullet'): string {
  const margin = style === 'bullet' ? ' marL="355600" indent="-266700"' : ''
  const bullet = style === 'bullet' ? '<a:buChar char="•"/>' : '<a:buNone/>'
  const spacing = style === 'title' ? '' : '<a:spcAft><a:spcPts val="800"/></a:spcAft>'
  const bold = style === 'title' ? ' b="1"' : ''
  return `<a:p><a:pPr${margin}>${spacing}${bullet}</a:pPr><a:r>` +
    `<a:rPr lang="zh-CN" sz="${points * 100}"${bold}>${solidFill(color)}</a:rPr>` +
    `<a:t xml:space="preserve">${escapeXml(text)}</a:t></a:r></a:p>`
}

const themes = {
  modern: { label: 'Modern', background: 'F7FAFA', heading: '142C3C', body: '314753', accent: '147D77' },
  minimal: { label: 'Minimal', background: 'FFFFFF', heading: '242424', body: '404040', accent: '777777' },
  dark: { label: 'Dark', background: '132536', heading: 'FFFFFF', body: 'D1E0EA', accent: '6DD7C7' },
} satisfies Record<Presentation['theme'], Record<string, string>>

const dimensions = {
  '16:9': { width: 40 / 3, height: 7.5, type: 'screen16x9' },
  '4:3': { width: 10, height: 7.5, type: 'screen4x3' },
} satisfies Record<Presentation['aspectRatio'], { width: number; height: number; type: string }>

function slideXml(slide: Presentation['slides'][number], theme: typeof themes[Presentation['theme']], width: number): string {
  const textWidth = width - 1.8
  const heading = textShape(2, 'Title', [0.9, 0.68, textWidth, 1.45], paragraph(slide.title, 36, theme.heading, 'title'))
  const rule = '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Accent"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    `<p:spPr>${transform([0.9, 2.3, 0.85, 0.054])}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${solidFill(theme.accent)}<a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
  const lines = slide.body?.split(/\r\n|[\r\n]/) ?? []
  const copy = lines.map(line => paragraph(line, 22, theme.body, 'body')).join('') +
    (slide.bullets ?? []).map(item => paragraph(item, 22, theme.body, 'bullet')).join('')
  const body = copy ? textShape(4, 'Content', [0.9, 2.6, textWidth, 4.2], copy) : ''
  return `<p:sld ${slideNamespaces}><p:cSld><p:bg><p:bgPr>${solidFill(theme.background)}<a:effectLst/></p:bgPr></p:bg>` +
    `${shapeTree(heading + rule + body)}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
}

const fontSet = '<a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/><a:font script="Hans" typeface="Microsoft YaHei"/>'
const themeFill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'

function themeXml({ label, heading, background, body, accent }: typeof themes[Presentation['theme']]): string {
  const palette = {
    dk1: heading, lt1: background, dk2: body, lt2: background, accent1: accent, accent2: '85B8AF',
    accent3: '496D88', accent4: 'A55C45', accent5: 'D3A651', accent6: '828959', hlink: '155D94', folHlink: '6A4E86',
  }
  const colors = Object.entries(palette).map(([name, color]) => `<a:${name}><a:srgbClr val="${color}"/></a:${name}>`).join('')
  return `<a:theme xmlns:a="${drawingNamespace}" name="${label}"><a:themeElements>` +
    `<a:clrScheme name="${label}">${colors}</a:clrScheme>` +
    `<a:fontScheme name="${label}"><a:majorFont>${fontSet}</a:majorFont><a:minorFont>${fontSet}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="${label}"><a:fillStyleLst>${themeFill.repeat(3)}</a:fillStyleLst>` +
    `<a:lnStyleLst>${[9525, 19050, 28575].map(width => `<a:ln w="${width}">${themeFill}</a:ln>`).join('')}</a:lnStyleLst>` +
    `<a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${themeFill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
}

export function createPptx(presentation: Presentation): Uint8Array {
  const theme = themes[presentation.theme]
  const { width, height, type } = dimensions[presentation.aspectRatio]
  const parts: Record<string, Uint8Array> = {}
  const overrides: string[] = []
  const put = (path: string, xml: string, type?: string) => {
    parts[path] = strToU8(declaration + xml)
    if (type) overrides.push(`<Override PartName="/${path}" ContentType="${type}"/>`)
  }

  put('_rels/.rels', relationships([['officeDocument', 'ppt/presentation.xml'], ['metadata/core-properties', 'docProps/core.xml']]))
  put('docProps/core.xml', `<cp:coreProperties xmlns:cp="${packageRelationships}/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXml(presentation.title)}</dc:title></cp:coreProperties>`,
    'application/vnd.openxmlformats-package.core-properties+xml')

  const presentationRelationships: Relationship[] = [['slideMaster', 'slideMasters/slideMaster1.xml']]
  const slideIds = presentation.slides.map((slide, index) => {
    const name = `slide${index + 1}.xml`
    put(`ppt/slides/${name}`, slideXml(slide, theme, width), `${presentationType}.slide+xml`)
    put(`ppt/slides/_rels/${name}.rels`, relationships([['slideLayout', '../slideLayouts/slideLayout1.xml']]))
    presentationRelationships.push(['slide', `slides/${name}`])
    return `<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`
  }).join('')
  put('ppt/presentation.xml', `<p:presentation ${slideNamespaces}>` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    `<p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="${Math.round(width * 914400)}" cy="${Math.round(height * 914400)}" type="${type}"/>` +
    '<p:notesSz cx="6858000" cy="9144000"/></p:presentation>', `${presentationType}.presentation.main+xml`)
  put('ppt/_rels/presentation.xml.rels', relationships(presentationRelationships))

  put('ppt/slideMasters/slideMaster1.xml', `<p:sldMaster ${slideNamespaces}><p:cSld>${shapeTree()}</p:cSld>` +
    `<p:clrMap ${colorMap}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    '<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>', `${presentationType}.slideMaster+xml`)
  put('ppt/slideMasters/_rels/slideMaster1.xml.rels', relationships([
    ['slideLayout', '../slideLayouts/slideLayout1.xml'], ['theme', '../theme/theme1.xml'],
  ]))
  put('ppt/slideLayouts/slideLayout1.xml', `<p:sldLayout ${slideNamespaces} type="blank" preserve="1">` +
    `<p:cSld name="Blank">${shapeTree()}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    `${presentationType}.slideLayout+xml`)
  put('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relationships([['slideMaster', '../slideMasters/slideMaster1.xml']]))
  put('ppt/theme/theme1.xml', themeXml(theme), 'application/vnd.openxmlformats-officedocument.theme+xml')

  put('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    `<Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`)
  return zipSync(parts, { level: 6 })
}
