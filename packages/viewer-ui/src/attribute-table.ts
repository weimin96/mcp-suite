/** Render table content as text, including values from imported datasets. */
export function viewerTableCell(tag: 'td' | 'th', text: string) {
  const cell = document.createElement(tag)
  cell.textContent = text
  if (tag === 'th') cell.setAttribute('scope', 'col')
  return cell
}

export function viewerTablePageText(offset: number, rows: number, total: number): string {
  if (!total) return '没有匹配的要素'
  if (!rows) return '本页无结果 / ' + total
  return (offset + 1) + '–' + (offset + rows) + ' / ' + total
}

/** Download the supplied GeoJSON. The caller owns feature selection and serialization. */
export function downloadViewerGeoJson(value: unknown, name: string): void {
  const blob = new Blob([JSON.stringify(value)], { type: 'application/geo+json' })
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  link.href = url
  link.download = (name.replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100) || 'layer') + '.geojson'
  try { link.click() } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
}
