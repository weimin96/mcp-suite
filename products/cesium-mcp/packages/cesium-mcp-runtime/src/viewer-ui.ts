export type ViewerIconName =
  | 'point'
  | 'identify'
  | 'measure'
  | 'nearby'
  | 'area'
  | 'upload'
  | 'screenshot'
  | 'more'
  | 'layers'
  | 'refresh'
  | 'settings'
  | 'rectangle'
  | 'polygon'
  | 'file'
  | 'download'
  | 'reset'
  | 'trash'
  | 'close'
  | 'check'
  | 'edit'
  | 'chevronDown'
  | 'chevronLeft'

const ICONS: Record<ViewerIconName, string> = {
  point: '<circle cx="8" cy="8" r="2"/><path d="M8 2v3M8 11v3M2 8h3M11 8h3"/>',
  identify: '<circle cx="8" cy="8" r="5"/><circle cx="8" cy="8" r="1.5"/><path d="M8 1v2M8 13v2M1 8h2M13 8h2"/>',
  measure: '<path d="M2.5 11.5 11.5 2.5 13.5 4.5 4.5 13.5z"/><path d="m6 8 1 1M8 6l1 1M10 4l1 1"/>',
  nearby: '<circle cx="8" cy="8" r="2"/><circle cx="8" cy="8" r="5"/><path d="M12 12l2 2"/>',
  area: '<path d="M5 3H3v2M11 3h2v2M5 13H3v-2M11 13h2v-2"/><path d="M6 6h4v4H6z"/>',
  upload: '<path d="M8 11V3"/><path d="m5 6 3-3 3 3"/><path d="M3 11v2h10v-2"/>',
  screenshot: '<path d="M5 3H3v3M11 3h2v3M5 13H3v-3M11 13h2v-3"/><rect x="5.25" y="5.25" width="5.5" height="5.5" rx="1"/>',
  more: '<circle cx="3" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="13" cy="8" r="1"/>',
  layers: '<path d="m8 2.25 5.5 2.75L8 7.75 2.5 5 8 2.25Z"/><path d="m2.5 8 5.5 2.75L13.5 8"/><path d="m2.5 11 5.5 2.75 5.5-2.75"/>',
  refresh: '<path d="M13 5V2l-2 2a5 5 0 1 0 1.2 7.2"/><path d="M13 2h-3"/>',
  settings: '<circle cx="8" cy="8" r="2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M3.8 3.8l1.4 1.4M10.8 10.8l1.4 1.4M12.2 3.8l-1.4 1.4M5.2 10.8l-1.4 1.4"/>',
  rectangle: '<rect x="2.5" y="4" width="11" height="8" rx="1"/>',
  polygon: '<path d="m8 2 6 4-2 7H4L2 6l6-4Z"/>',
  file: '<path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/>',
  download: '<path d="M8 3v7"/><path d="m5 7 3 3 3-3"/><path d="M3 13h10"/>',
  reset: '<path d="M3 5V2l2 2a5 5 0 1 1-1.1 7.1"/><path d="M3 2h3"/>',
  trash: '<path d="M3 4h10M6 4V2.5h4V4M5 6v7M8 6v7M11 6v7M4 4l1 10h6l1-10"/>',
  close: '<path d="m4 4 8 8M12 4l-8 8"/>',
  check: '<path d="m3 8 3 3 7-7"/>',
  edit: '<path d="M3 11.5 4 13l1.5-1L12 5 10 3 3 10z"/><path d="m9 4 2 2"/>',
  chevronDown: '<path d="m4 6 4 4 4-4"/>',
  chevronLeft: '<path d="m10 3-5 5 5 5"/>',
}

export function viewerIcon(name: ViewerIconName, className = 'ui-icon'): string {
  return '<svg class="' + className + '" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + ICONS[name] + '</svg>'
}

interface ViewerButtonOptions {
  id?: string
  label?: string
  icon?: ViewerIconName
  className?: string
  title?: string
  type?: 'button' | 'submit'
  data?: Record<string, string>
  disabled?: boolean
  iconOnly?: boolean
  style?: string
  ariaPressed?: boolean
}

function dataAttrs(data?: Record<string, string>): string {
  if (!data) return ''
  return Object.entries(data)
    .map(([key, value]) => ' data-' + key + '="' + value.replace(/"/g, '&quot;') + '"')
    .join('')
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/\"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function viewerButton(options: ViewerButtonOptions): string {
  const classes = ['ui-btn', options.iconOnly ? 'ui-btn-icon' : '', options.className ?? ''].filter(Boolean).join(' ')
  const tooltip = options.title ?? options.label
  return '<button type="' + (options.type ?? 'button') + '"' +
    (options.id ? ' id="' + options.id + '"' : '') +
    ' class="' + classes + '"' +
    (tooltip ? ' title="' + escapeAttr(tooltip) + '" aria-label="' + escapeAttr(tooltip) + '" data-tooltip="' + escapeAttr(tooltip) + '"' : '') +
    (options.style ? ' style="' + options.style + '"' : '') +
    (options.disabled ? ' disabled' : '') +
    (options.ariaPressed === undefined ? '' : ' aria-pressed="' + options.ariaPressed + '"') +
    dataAttrs(options.data) +
    '>' +
    (options.icon ? viewerIcon(options.icon) : '') +
    (options.label ? '<span class="ui-btn-label">' + options.label + '</span>' : '') +
    '</button>'
}

export function viewerToolButton(options: {
  tool?: string
  quick?: string
  label: string
  icon: ViewerIconName
  title?: string
  caret?: boolean
  toggle?: boolean
}): string {
  const data: Record<string, string> = {}
  if (options.tool) data.tool = options.tool
  if (options.quick) data.quick = options.quick
  return viewerButton({
    label: options.label,
    icon: options.icon,
    title: options.title ?? options.label,
    className: 'tool-btn',
    ariaPressed: options.toggle ? false : undefined,
    data,
  }).replace('</button>', (options.caret ? viewerIcon('chevronDown', 'ui-icon tool-caret-icon') : '') + '</button>')
}

export function viewerMenuButton(options: {
  label: string
  description: string
  icon: ViewerIconName
  data?: Record<string, string>
}): string {
  const tooltip = options.description || options.label
  return '<button type="button" class="ui-btn ui-menu-item" title="' + escapeAttr(tooltip) + '" aria-label="' + escapeAttr(options.label + '：' + tooltip) + '" data-tooltip="' + escapeAttr(tooltip) + '"' + dataAttrs(options.data) + '>' +
    '<span class="ui-menu-icon">' + viewerIcon(options.icon) + '</span>' +
    '<span class="ui-menu-copy"><strong>' + options.label + '</strong><small>' + options.description + '</small></span>' +
    '</button>'
}

export function viewerFileUpload(options: {
  id: string
  title: string
  hint: string
  accept: string
  buttonLabel: string
}): string {
  const uploadTooltip = options.buttonLabel + '：' + options.title
  return '<div class="ui-upload" id="' + options.id + 'Dropzone">' +
    '<input class="ui-upload-input" id="' + options.id + '" type="file" accept="' + options.accept + '">' +
    '<div class="ui-upload-icon">' + viewerIcon('upload') + '</div>' +
    '<div class="ui-upload-copy">' +
      '<div class="ui-upload-title">' + options.title + '</div>' +
      '<div class="ui-upload-hint">' + options.hint + '</div>' +
      '<div class="ui-upload-file" id="' + options.id + 'Name">未选择文件</div>' +
    '</div>' +
    '<label class="ui-btn ui-btn-secondary ui-upload-button" for="' + options.id + '" title="' + escapeAttr(uploadTooltip) + '" aria-label="' + escapeAttr(uploadTooltip) + '" data-tooltip="' + escapeAttr(uploadTooltip) + '">' +
      viewerIcon('file') +
      '<span class="ui-btn-label">' + options.buttonLabel + '</span>' +
    '</label>' +
  '</div>'
}
