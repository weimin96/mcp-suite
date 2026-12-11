import { dataAttributes, escapeAttr, escapeHtml } from './html.js'
import { viewerIcon, type ViewerIconName } from './icons.js'

export interface ViewerButtonOptions {
  id?: string
  label?: string
  icon?: ViewerIconName
  className?: string
  title?: string
  type?: 'button' | 'submit'
  data?: Record<string, string>
  disabled?: boolean
  hidden?: boolean
  iconOnly?: boolean
  style?: string
  ariaPressed?: boolean
  ariaExpanded?: boolean
  ariaControls?: string
}

/**
 * Render a generic viewer button. All caller supplied text and attribute values
 * are escaped so business labels can never break out of the generated markup.
 */
export function viewerButton(options: ViewerButtonOptions): string {
  const classes = ['ui-btn', options.iconOnly ? 'ui-btn-icon' : '', options.className ?? ''].filter(Boolean).join(' ')
  const tooltip = options.title ?? options.label
  const attributes = [
    `type="${options.type ?? 'button'}"`,
    options.id ? `id="${escapeAttr(options.id)}"` : '',
    `class="${escapeAttr(classes)}"`,
    tooltip ? `title="${escapeAttr(tooltip)}" aria-label="${escapeAttr(tooltip)}" data-tooltip="${escapeAttr(tooltip)}"` : '',
    options.style ? `style="${escapeAttr(options.style)}"` : '',
    options.disabled ? 'disabled' : '',
    options.hidden ? 'hidden' : '',
    options.ariaPressed === undefined ? '' : `aria-pressed="${options.ariaPressed}"`,
    options.ariaExpanded === undefined ? '' : `aria-expanded="${options.ariaExpanded}"`,
    options.ariaControls ? `aria-controls="${escapeAttr(options.ariaControls)}"` : '',
    dataAttributes(options.data).trim(),
  ].filter(Boolean).join(' ')
  return '<button ' + attributes + '>' +
    (options.icon ? viewerIcon(options.icon) : '') +
    (options.label && !options.iconOnly ? '<span class="ui-btn-label">' + escapeHtml(options.label) + '</span>' : '') +
    '</button>'
}

export interface ViewerToolButtonOptions {
  id?: string
  tool?: string
  quick?: string
  mode?: string
  label: string
  icon: ViewerIconName
  title?: string
  caret?: boolean
  toggle?: boolean
  active?: boolean
  hidden?: boolean
  disabled?: boolean
  className?: string
  data?: Record<string, string>
}

/** Render a toolbar item in the Cesium/viewer visual language. */
export function viewerToolButton(options: ViewerToolButtonOptions): string {
  const data: Record<string, string> = {}
  if (options.tool) data.tool = options.tool
  if (options.quick) data.quick = options.quick
  if (options.mode) data.mode = options.mode
  Object.assign(data, options.data)
  const button = viewerButton({
    id: options.id,
    label: options.label,
    icon: options.icon,
    title: options.title ?? options.label,
    className: ['tool-btn', options.active ? 'active' : '', options.className ?? ''].filter(Boolean).join(' '),
    ariaPressed: options.toggle || options.active !== undefined ? options.active === true : undefined,
    data,
    hidden: options.hidden,
    disabled: options.disabled,
  })
  return options.caret
    ? button.replace('</button>', viewerIcon('chevronDown', 'ui-icon tool-caret-icon') + '</button>')
    : button
}

export interface ViewerMenuButtonOptions {
  label: string
  description: string
  icon: ViewerIconName
  data?: Record<string, string>
}

export function viewerMenuButton(options: ViewerMenuButtonOptions): string {
  const tooltip = options.description || options.label
  return '<button type="button" class="ui-btn ui-menu-item" title="' + escapeAttr(tooltip) + '" aria-label="' + escapeAttr(options.label + '：' + tooltip) + '" data-tooltip="' + escapeAttr(tooltip) + '"' + dataAttributes(options.data) + '>' +
    '<span class="ui-menu-icon">' + viewerIcon(options.icon) + '</span>' +
    '<span class="ui-menu-copy"><strong>' + escapeHtml(options.label) + '</strong><small>' + escapeHtml(options.description) + '</small></span>' +
    '</button>'
}

export interface ViewerFileUploadOptions {
  id: string
  title: string
  hint: string
  accept: string
  buttonLabel: string
  showPlaceholder?: boolean
}

export function viewerFileUpload(options: ViewerFileUploadOptions): string {
  const uploadTooltip = options.buttonLabel + '：' + options.title
  return '<div class="ui-upload" id="' + escapeAttr(options.id + 'Dropzone') + '">' +
    '<input class="ui-upload-input" id="' + escapeAttr(options.id) + '" type="file" accept="' + escapeAttr(options.accept) + '">' +
    '<div class="ui-upload-icon">' + viewerIcon('upload') + '</div>' +
    '<div class="ui-upload-copy">' +
      '<div class="ui-upload-title">' + escapeHtml(options.title) + '</div>' +
      (options.hint ? '<div class="ui-upload-hint">' + escapeHtml(options.hint) + '</div>' : '') +
      '<div class="ui-upload-file" id="' + escapeAttr(options.id + 'Name') + '">' +
        (options.showPlaceholder === false ? '' : '未选择文件') + '</div>' +
    '</div>' +
    '<label class="ui-btn ui-btn-secondary ui-upload-button" for="' + escapeAttr(options.id) + '" title="' + escapeAttr(uploadTooltip) + '" aria-label="' + escapeAttr(uploadTooltip) + '" data-tooltip="' + escapeAttr(uploadTooltip) + '">' +
      viewerIcon('file') +
      '<span class="ui-btn-label">' + escapeHtml(options.buttonLabel) + '</span>' +
    '</label>' +
  '</div>'
}
