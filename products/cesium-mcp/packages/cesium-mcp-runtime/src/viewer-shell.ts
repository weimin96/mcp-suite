import { viewerButton, viewerFileUpload, viewerIcon, viewerMenuButton, viewerToolButton } from './viewer-ui.js'

/** Render the static Viewer DOM. Runtime behavior is attached separately. */
export function renderViewerShell(authMarkup: string): string {
  return `<div id="c"></div>

<div id="boot">
  <div class="boot-inner">
    <div class="spinner"></div>
    <div class="boot-title">Cesium MCP 地图查看器</div>
    <div class="boot-msg" id="bootMsg">正在加载引擎…</div>
  </div>
</div>

<div class="topbar" id="topbar">
  <div class="tool-actions" id="toolActions">
    ${viewerToolButton({ quick: 'point-note', label: '点选', icon: 'point', title: '点选位置并添加备注' })}
    ${viewerToolButton({ quick: 'identify-note', label: '识别', icon: 'identify', title: '连续识别地图要素，再次点击或按 Esc 退出', toggle: true })}
    ${viewerToolButton({ tool: 'draw', label: '绘图', icon: 'edit', title: '绘制点、折线和多边形', caret: true })}
    ${viewerToolButton({ tool: 'select', label: '范围选择', icon: 'area', title: '范围选择', caret: true })}
    ${viewerToolButton({ tool: 'measure', label: '测量', icon: 'measure', title: '测距或测面积', caret: true })}
    ${viewerToolButton({ tool: 'spatial', label: '周边', icon: 'nearby', title: '周边、最近或选区统计', caret: true })}
    ${viewerToolButton({ tool: 'assets', label: 'SHP', icon: 'upload', title: '上传 SHP 和导出数据' })}
    ${viewerToolButton({ quick: 'screenshot', label: '截图', icon: 'screenshot', title: '截图' })}
    ${viewerToolButton({ tool: 'more', label: '更多', icon: 'more', title: '更多工具' })}
  </div>
  ${viewerButton({ id: 'togglePanel', icon: 'chevronLeft', className: 'toolbar-toggle', title: '收起工具栏', iconOnly: true })}
</div>

${authMarkup}

<div class="tool-drawer" id="toolDrawer">
  <div class="drawer-head" id="toolDrawerHead">
    <div>
      <div class="drawer-title" id="toolDrawerTitle">范围选择</div>
      <div class="drawer-sub" id="toolDrawerSub">在地图上框选空间范围</div>
    </div>
    ${viewerButton({ id: 'closeToolDrawer', icon: 'close', className: 'drawer-close', title: '关闭', iconOnly: true })}
  </div>

  <section class="tool-pane" data-tool-pane="select">
    <div class="select-menu" id="selModes">
      ${viewerMenuButton({ label: '矩形范围', description: '拖动鼠标框选', icon: 'rectangle', data: { mode: 'rect' } })}
      ${viewerMenuButton({ label: '多边形范围', description: '逐点绘制范围', icon: 'polygon', data: { mode: 'polygon' } })}
    </div>
    <div class="spatial-option">
      <div class="spatial-option-label">缓冲距离</div>
      <div class="spatial-preset-row" id="selectionBufferPresets">
        <button type="button" class="spatial-preset active" data-buffer="0" title="不使用缓冲区" aria-label="不使用缓冲区" data-tooltip="不使用缓冲区">无</button>
        <button type="button" class="spatial-preset" data-buffer="100" title="设置 100 米缓冲区" aria-label="设置 100 米缓冲区" data-tooltip="设置 100 米缓冲区">100m</button>
        <button type="button" class="spatial-preset" data-buffer="500" title="设置 500 米缓冲区" aria-label="设置 500 米缓冲区" data-tooltip="设置 500 米缓冲区">500m</button>
        <button type="button" class="spatial-preset" data-buffer="1000" title="设置 1 公里缓冲区" aria-label="设置 1 公里缓冲区" data-tooltip="设置 1 公里缓冲区">1km</button>
      </div>
      <div class="spatial-custom-row">
        <input id="buffer" class="num" type="number" value="0" min="0" max="1000000" step="10" aria-label="自定义缓冲距离">
        <span>米</span>
      </div>
    </div>
    ${viewerButton({ id: 'btnFinish', label: '完成多边形', icon: 'check', className: 'ui-btn-primary ui-btn-wide', title: '完成多边形', style: 'display:none' })}
    <div class="selection-internals" aria-hidden="true">
      <select id="predicate"><option value="intersects">相交</option><option value="contains">包含</option><option value="centroid-in">质心在选区内</option></select>
      <div id="selResult"></div>
      <button id="btnHighlight" title="高亮当前查询结果" aria-label="高亮当前查询结果" data-tooltip="高亮当前查询结果">高亮结果</button>
      <button id="btnClearHighlight" title="清除查询结果高亮" aria-label="清除查询结果高亮" data-tooltip="清除查询结果高亮">清除高亮</button>
    </div>
  </section>

  <section class="tool-pane" data-tool-pane="draw">
    <div class="select-menu" id="drawModes">
      ${viewerMenuButton({ label: '绘制点', description: '单击地图保存一个点图层', icon: 'point', data: { mode: 'draw-point' } })}
      ${viewerMenuButton({ label: '绘制折线', description: '逐点绘制不闭合的路径或线段', icon: 'edit', data: { mode: 'draw-line' } })}
      ${viewerMenuButton({ label: '绘制多边形', description: '逐点绘制闭合区域', icon: 'polygon', data: { mode: 'draw-polygon' } })}
    </div>
    <div class="draw-options">
      <label for="drawName">图层名称</label>
      <input id="drawName" type="text" maxlength="100" placeholder="默认使用几何类型名称" aria-label="绘图图层名称">
      <label for="drawColor">图层颜色</label>
      <input id="drawColor" type="color" value="#2563EB" aria-label="绘图图层颜色">
      <span class="hint">完成后保存到当前地图会话，可在图层树中管理</span>
    </div>
  </section>

  <section class="tool-pane" data-tool-pane="measure">
    <div class="select-menu" id="measureModes">
      ${viewerMenuButton({ label: '测量距离', description: '逐点绘制路线并计算总长度', icon: 'measure', data: { mode: 'measure-distance' } })}
      ${viewerMenuButton({ label: '测量面积', description: '逐点绘制多边形并计算面积', icon: 'polygon', data: { mode: 'measure-area' } })}
    </div>
    ${viewerButton({ id: 'btnFinishMeasure', label: '完成测量', icon: 'check', className: 'ui-btn-primary ui-btn-wide', title: '完成测量', style: 'display:none' })}
  </section>

  <section class="tool-pane" data-tool-pane="spatial">
    <div class="spatial-option">
      <div class="spatial-option-label">查询半径</div>
      <div class="spatial-preset-row" id="spatialRadiusPresets">
        <button type="button" class="spatial-preset" data-radius="100" title="查询 100 米范围" aria-label="查询 100 米范围" data-tooltip="查询 100 米范围">100m</button>
        <button type="button" class="spatial-preset active" data-radius="500" title="查询 500 米范围" aria-label="查询 500 米范围" data-tooltip="查询 500 米范围">500m</button>
        <button type="button" class="spatial-preset" data-radius="1000" title="查询 1 公里范围" aria-label="查询 1 公里范围" data-tooltip="查询 1 公里范围">1km</button>
        <button type="button" class="spatial-preset" data-radius="3000" title="查询 3 公里范围" aria-label="查询 3 公里范围" data-tooltip="查询 3 公里范围">3km</button>
      </div>
      <div class="spatial-custom-row">
        <input id="spatialRadius" class="num" type="number" value="500" min="1" max="1000000" step="10" aria-label="周边查询半径">
        <span>米</span>
      </div>
    </div>
    <div class="select-menu" id="spatialActions">
      ${viewerMenuButton({ label: '查附近要素', description: '选择地图位置后交给智能体查询周边数据', icon: 'nearby', data: { 'spatial-action': 'nearby' } })}
      ${viewerMenuButton({ label: '查最近要素', description: '选择地图位置后查询最近的若干要素', icon: 'point', data: { 'spatial-action': 'nearest' } })}
      ${viewerMenuButton({ label: '统计当前选区', description: '把当前矩形或多边形作为统计范围', icon: 'area', data: { 'spatial-action': 'selection-summary' } })}
    </div>
    <div class="spatial-custom-row">
      <span>最近数量</span>
      <input id="spatialLimit" class="num" type="number" value="5" min="1" max="100" step="1" aria-label="最近要素数量">
    </div>
  </section>

  <section class="tool-pane" data-tool-pane="assets">
    <div class="pane-status"><span>数据文件</span><span class="hint" id="assetStatus">空闲</span></div>
    ${viewerFileUpload({
      id: 'assetFile',
      title: '上传 SHP 压缩包',
      hint: '支持 ZIP；需包含同名 .shp / .dbf / .prj，.shx 可选',
      accept: '.zip,application/zip',
      buttonLabel: '选择文件',
    })}
    ${viewerButton({ id: 'btnUploadAsset', label: '上传并加载', icon: 'upload', className: 'ui-btn-primary ui-btn-wide', title: '上传并加载 SHP' })}
    <div class="grid2 export-grid">
      ${viewerButton({ id: 'btnExportView', label: '导出 PNG', icon: 'download', className: 'ui-btn-secondary' })}
      ${viewerButton({ id: 'btnExportScene', label: '导出场景', icon: 'download', className: 'ui-btn-secondary' })}
      ${viewerButton({ id: 'btnExportSelection', label: '导出选区', icon: 'download', className: 'ui-btn-secondary' })}
      ${viewerButton({ id: 'btnExportSelected', label: '导出选中要素', icon: 'download', className: 'ui-btn-secondary' })}
    </div>
    <div class="hint artifact-hint" id="artifactStatus">暂无导出文件</div>
    <a class="link" id="artifactDownload" href="#" style="display:none">下载导出文件</a>
  </section>

  <section class="tool-pane" data-tool-pane="more">
    <div class="more-section-title">示例数据</div>
    <div class="sample-grid">
      ${viewerButton({ label: '点数据', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-point' } })}
      ${viewerButton({ label: '聚合点', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-cluster' } })}
      ${viewerButton({ label: '线数据', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-line' } })}
      ${viewerButton({ label: '面数据', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-polygon' } })}
      ${viewerButton({ label: '连续热力', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-heatmap' } })}
      ${viewerButton({ label: '网格热力', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-grid-heatmap' } })}
      ${viewerButton({ label: '蜂窝热力', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-hex-heatmap' } })}
      ${viewerButton({ label: '动态飞线', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-flow-line' } })}
      ${viewerButton({ label: 'OD 迁徙线', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-od-line' } })}
      ${viewerButton({ label: '3D 柱状', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-bar-3d' } })}
      ${viewerButton({ label: '动态扩散点', icon: 'file', className: 'ui-btn-secondary', data: { quick: 'sample-pulse-point' } })}
    </div>
    <div class="more-divider"></div>
    <div class="more-section-title">地图操作</div>
    <div class="quick-row">
      ${viewerButton({ label: '重置视角', icon: 'reset', className: 'ui-btn-secondary', data: { quick: 'reset' } })}
      ${viewerButton({ label: '清空地图', icon: 'trash', className: 'ui-btn-danger', data: { quick: 'clear' } })}
    </div>
  </section>
</div>

<div class="interaction-hint" id="selHint" role="status" aria-live="polite"></div>

<div class="layer-control" id="layerControl">
  ${viewerButton({ id: 'layerToggle', icon: 'layers', className: 'layer-toggle', title: '图层树', iconOnly: true })}
  <div class="layer-popover" id="layerPopover">
    <div class="layer-popover-head">
      <div class="layer-popover-title">
        <span class="layer-popover-title-icon">${viewerIcon('layers')}</span>
        <span>图层树</span>
        <span class="layer-count" id="layerCount">0</span>
      </div>
      <div class="layer-popover-actions">
        ${viewerButton({ id: 'btnRefreshLayers', icon: 'refresh', className: 'ui-btn-ghost ui-btn-icon', title: '刷新图层', iconOnly: true })}
        ${viewerButton({ id: 'layerPopoverClose', icon: 'close', className: 'ui-btn-ghost ui-btn-icon', title: '关闭图层树', iconOnly: true })}
      </div>
    </div>
    <div class="layer-scroll">
      <details class="layer-add">
        <summary>添加</summary>
        <form id="layerAddForm" class="layer-add-form">
          <label for="layerAddSource">来源</label>
          <select id="layerAddSource"><option value="file">本地文件</option><option value="url">GeoJSON URL</option></select>
          <div id="layerAddFileField">
            <label for="layerAddFile">GeoJSON 或 JSON（最大 10 MB）</label>
            <input id="layerAddFile" type="file" accept=".geojson,.json" required>
          </div>
          <div id="layerAddUrlField" hidden>
            <label for="layerAddUrl">GeoJSON URL</label>
            <input id="layerAddUrl" type="url" placeholder="https://" disabled required>
          </div>
          ${viewerButton({ id: 'layerAddSubmit', label: '添加图层', type: 'submit', className: 'ui-btn-primary' })}
          <div class="layer-feedback" id="layerAddStatus" role="status" aria-live="polite"></div>
        </form>
      </details>
      <section id="defaultLayerSection" hidden aria-label="默认图层">
        <h3>默认图层</h3><div id="defaultLayerTree"></div>
      </section>
      <div id="defaultLayerStatus" role="status" aria-live="polite"></div>
      <section aria-label="会话图层">
        <h3>会话图层</h3>
        <div class="layer-feedback layer-order-feedback" id="layerOrderStatus" role="status" aria-live="polite"></div>
        <div class="layers layer-tree" id="layerList"></div>
      </section>
    </div>
  </div>
</div>

<section class="attribute-table" id="attributeTable" aria-labelledby="attributeTableTitle" hidden>
  <header class="attribute-table-header">
    <h2 id="attributeTableTitle" tabindex="-1">属性表</h2>
    ${viewerButton({ id: 'attributeTableClose', icon: 'close', iconOnly: true, className: 'ui-btn-ghost', title: '关闭属性表' })}
  </header>
  <div class="attribute-table-toolbar">
    <input type="search" id="attributeTableFilter" placeholder="筛选 ID 或属性" aria-label="筛选 ID 或属性">
    <select id="attributeTableFields" aria-label="属性列" hidden></select>
    ${viewerButton({ id: 'attributeTableClear', label: '清除选择', className: 'ui-btn-secondary', disabled: true })}
    ${viewerButton({ id: 'attributeTableExport', label: '导出所选 GeoJSON', icon: 'download', className: 'ui-btn-primary', disabled: true })}
  </div>
  <div class="attribute-table-scroll" role="region" aria-label="属性表数据" tabindex="0">
    <table aria-labelledby="attributeTableTitle"><thead id="attributeTableHead"></thead><tbody id="attributeTableRows"></tbody></table>
  </div>
  <footer class="attribute-table-footer">
    <span id="attributeTablePage" role="status"></span>
    <span id="attributeTableCount" role="status"></span>
    <div class="attribute-table-pages" aria-label="分页" role="group">
      ${viewerButton({ id: 'attributeTablePrev', label: '上一页', className: 'ui-btn-secondary', disabled: true })}
      ${viewerButton({ id: 'attributeTableNext', label: '下一页', className: 'ui-btn-secondary', disabled: true })}
    </div>
    <span id="attributeTableStatus" role="status" hidden></span>
  </footer>
</section>

<div class="history-control" id="historyControl">
  <button type="button" class="history-toggle" id="historyToggle" title="会话效果历史" data-tooltip="会话效果历史">历史</button>
  <div class="history-popover" id="historyPopover" aria-label="会话效果版本">
    <div class="history-heading"><strong>地图效果历史</strong><button type="button" id="historyClose" aria-label="关闭版本历史" data-tooltip="关闭版本历史">×</button></div>
    <div class="history-save-row">
      <input id="historyLabel" maxlength="120" placeholder="版本名称（选填）" aria-label="版本名称">
      <button id="historySave" type="button" data-tooltip="保存地图当前效果">保存版本</button>
    </div>
    <div class="history-list" id="historyList"><span class="hint">加载中…</span></div>
    <div class="history-status" id="historyStatus" role="status" aria-live="polite"></div>
  </div>
</div>
<div class="share-control" id="shareControl">
  ${viewerButton({ id: 'shareToggle', label: '分享', className: 'share-toggle', title: '作品分享' })}
  <div class="share-popover" id="sharePopover" aria-label="作品分享">
    <div class="share-heading"><strong>作品分享</strong><button type="button" id="shareClose" aria-label="关闭作品分享" data-tooltip="关闭作品分享">×</button></div>
    <div class="share-list" id="shareList"><span class="hint">加载中…</span></div>
    <div class="share-status" id="shareStatus" role="status" aria-live="polite"></div>
  </div>
</div>

<div class="history-preview-overlay" id="historyPreviewOverlay" role="dialog" aria-label="历史效果只读预览">
  <div class="history-preview-header">
    <div><strong id="historyPreviewTitle">历史版本</strong><span>只读预览 · 不影响当前地图</span></div>
    <div class="history-preview-actions">
      <button type="button" id="historyPreviewFork" data-tooltip="基于历史效果创建新分支">从此版本继续</button>
      <button type="button" id="historyPreviewClose" data-tooltip="关闭预览并返回最新版">返回最新版</button>
    </div>
  </div>
  <iframe id="historyPreviewFrame" title="历史地图效果只读预览" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"></iframe>
</div>

<div class="map-legend" id="mapLegend" aria-label="专题图图例"></div>

<div class="annotation-bar" id="annotationBar" role="dialog" aria-label="地图注释">
  <span class="annotation-anchor"></span>
  <div class="annotation-head">
    <span class="annotation-heading"><span class="annotation-icon">${viewerIcon('edit')}</span><span id="annotationHeadingText">地图备注</span></span>
    ${viewerButton({ id: 'annotationCancel', icon: 'close', className: 'annotation-cancel', title: '取消备注', iconOnly: true })}
  </div>
  <span class="annotation-context" id="annotationContext"></span>
  <div class="annotation-feature-details" id="annotationFeatureDetails" role="group" aria-label="要素属性"></div>
  <textarea id="annotationInput" rows="3" maxlength="4000" aria-label="地图备注内容" placeholder="填写对该位置或测量结果的处理要求…"></textarea>
  <div class="annotation-actions">
    <span class="annotation-shortcut">Ctrl/⌘ + Enter 提交</span>
    ${viewerButton({ id: 'annotationSubmit', label: '加入提问', icon: 'check', className: 'annotation-submit', title: '保存并加入提问', disabled: true })}
  </div>
</div>

<div class="annotation-bar identify-cluster-picker" id="identifyClusterPicker" role="dialog" aria-label="聚合要素列表">
  <div class="annotation-head">
    <span class="annotation-heading" id="identifyClusterHeading">聚合要素</span>
    ${viewerButton({ id: 'identifyClusterClose', icon: 'close', className: 'annotation-cancel', title: '关闭聚合列表', iconOnly: true })}
  </div>
  <input id="identifyClusterSearch" class="identify-cluster-search" type="search" placeholder="搜索项目名称或分组" aria-label="搜索聚合要素">
  <div id="identifyClusterGroups" class="identify-cluster-groups" role="group" aria-label="按颜色和名称分组的要素"></div>
  <div id="identifyClusterSummary" class="identify-cluster-summary" aria-live="polite"></div>
</div>

<div class="measurement-actions" id="measurementActions" role="group" aria-label="测量操作">
  <button type="button" id="measurementUndo" title="撤销上一点" data-tooltip="撤销上一点" disabled>撤销上一点</button>
  <button type="button" id="measurementCancel" title="取消测量" data-tooltip="取消测量">取消</button>
  <button type="button" id="measurementFinish" class="measurement-finish" title="完成测量" data-tooltip="完成测量" disabled>完成测量</button>
</div>

<div class="measurement-actions" id="drawingActions" role="group" aria-label="绘图操作">
  <div class="drawing-edit-ops" id="drawingEditOps" role="group" aria-label="编辑顶点方式">
    <button type="button" data-drawing-edit="move" class="active" title="拖动顶点修改位置" data-tooltip="拖动顶点修改位置">拖动</button>
    <button type="button" data-drawing-edit="insert" title="单击线段插入顶点" data-tooltip="单击线段插入顶点">插入</button>
    <button type="button" data-drawing-edit="delete" title="单击顶点删除" data-tooltip="单击顶点删除">删除</button>
  </div>
  <button type="button" id="drawingUndo" title="撤销上一个绘图顶点" data-tooltip="撤销上一个绘图顶点" disabled>撤销顶点</button>
  <button type="button" id="drawingCancel" title="取消当前绘图" data-tooltip="取消当前绘图">取消</button>
  <button type="button" id="drawingFinish" class="measurement-finish" title="保存绘图" data-tooltip="保存绘图" disabled>完成绘图</button>
</div>

<div class="scene-mode-control" id="sceneModeControl" role="group" aria-label="地图维度">
  ${viewerButton({ label: '2D', className: 'scene-mode-btn', title: '切换到二维地图', data: { 'scene-mode': '2D' } })}
  ${viewerButton({ label: '3D', className: 'scene-mode-btn active', title: '切换到三维地球', data: { 'scene-mode': '3D' } })}
</div>

<div class="coordbar">
  <span id="coords">—, —</span>
  <span class="sep"></span>
  <span id="camAlt">高度 —</span>
</div>

<div class="shot" id="shot">
  <img id="shotImg" alt="地图截图">
  <div class="shot-bar">
    <span>地图截图</span>
    <span>
      ${viewerButton({ id: 'shotDownload', label: '下载', icon: 'download', className: 'ui-btn-ghost ui-btn-compact', title: '下载截图' })}
      ${viewerButton({ id: 'shotClose', icon: 'close', className: 'ui-btn-ghost ui-btn-compact', title: '关闭截图', iconOnly: true })}
    </span>
  </div>
</div>

<div id="rectOvl"></div>
<svg id="ovl" xmlns="http://www.w3.org/2000/svg"></svg>
<svg id="selectionOvl" xmlns="http://www.w3.org/2000/svg"></svg>
<div class="viewer-tooltip" id="viewerTooltip" role="tooltip" aria-hidden="true"></div>
`
}
