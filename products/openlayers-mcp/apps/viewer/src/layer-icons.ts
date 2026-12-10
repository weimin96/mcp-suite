// Inline SVG glyphs shared by the layer tree and the session layer list.
const icon = (paths: string): SVGSVGElement => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('viewBox', '0 0 16 16')
  node.setAttribute('fill', 'none')
  node.setAttribute('stroke', 'currentColor')
  node.setAttribute('stroke-width', '1.5')
  node.setAttribute('stroke-linecap', 'round')
  node.setAttribute('stroke-linejoin', 'round')
  node.setAttribute('aria-hidden', 'true')
  node.setAttribute('focusable', 'false')
  node.classList.add('layer-icon')
  node.innerHTML = paths
  return node
}

export const folderIcon = (): SVGSVGElement => icon('<path d="M2 4.5h3.6l1.2 1.5H14v6H2z"/>')

export const layerIcon = (): SVGSVGElement => icon('<path d="m8 2.25 5.5 2.75L8 7.75 2.5 5 8 2.25Z"/><path d="m2.5 8 5.5 2.75L13.5 8"/>')
