/** Embedded Viewer runtime: bindings section. */
export const VIEWER_BINDINGS_SCRIPT = `  // ---------- 10. 顶部工具栏 / 键盘 ----------
  var toolActionsEl = $('toolActions')
  if (toolActionsEl) {
    toolActionsEl.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('[data-tool]') : null
      if (!button) return
      var name = button.getAttribute('data-tool')
      if (activeTool === name && toolDrawer && toolDrawer.classList.contains('open')) closeToolPanel()
      else openToolPanel(name)
    })
  }

  var viewerTooltip = $('viewerTooltip')
  var tooltipTarget = null
  var tooltipTimer = null

  function hideViewerTooltip() {
    if (tooltipTimer) {
      clearTimeout(tooltipTimer)
      tooltipTimer = null
    }
    tooltipTarget = null
    if (!viewerTooltip) return
    viewerTooltip.classList.remove('show')
    viewerTooltip.setAttribute('aria-hidden', 'true')
  }

  function positionViewerTooltip(target) {
    if (!viewerTooltip || !target || !document.documentElement.contains(target)) return
    var rect = target.getBoundingClientRect()
    var tipRect = viewerTooltip.getBoundingClientRect()
    var viewportWidth = window.innerWidth || document.documentElement.clientWidth
    var viewportHeight = window.innerHeight || document.documentElement.clientHeight
    var gap = 8
    var placement = rect.top >= tipRect.height + gap + 4 ? 'top' : 'bottom'
    var top = placement === 'top'
      ? rect.top - tipRect.height - gap
      : rect.bottom + gap
    if (placement === 'bottom' && top + tipRect.height > viewportHeight - 4) {
      placement = 'top'
      top = Math.max(4, rect.top - tipRect.height - gap)
    }
    var left = rect.left + rect.width / 2 - tipRect.width / 2
    left = Math.max(6, Math.min(left, viewportWidth - tipRect.width - 6))
    viewerTooltip.style.left = left + 'px'
    viewerTooltip.style.top = Math.max(4, top) + 'px'
    viewerTooltip.setAttribute('data-placement', placement)
  }

  function showViewerTooltip(target, immediate) {
    if (!viewerTooltip || !target) return
    var tooltipText = target.getAttribute('data-tooltip')
    if (!tooltipText) return
    if (tooltipTarget === target && viewerTooltip.classList.contains('show')) {
      positionViewerTooltip(target)
      return
    }
    hideViewerTooltip()
    tooltipTarget = target
    var render = function () {
      if (tooltipTarget !== target) return
      viewerTooltip.textContent = tooltipText
      viewerTooltip.setAttribute('aria-hidden', 'false')
      viewerTooltip.classList.add('show')
      positionViewerTooltip(target)
    }
    if (immediate) render()
    else tooltipTimer = setTimeout(render, 250)
  }

  document.addEventListener('pointerover', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-tooltip]') : null
    if (!target || target.disabled) return
    showViewerTooltip(target, false)
  })
  document.addEventListener('pointerout', function (event) {
    if (!tooltipTarget) return
    var next = event.relatedTarget
    if (next && tooltipTarget.contains(next)) return
    hideViewerTooltip()
  })
  document.addEventListener('focusin', function (event) {
    var target = event.target && event.target.closest ? event.target.closest('[data-tooltip]') : null
    if (!target || target.disabled) return
    showViewerTooltip(target, true)
  })
  document.addEventListener('focusout', function (event) {
    if (tooltipTarget && event.target === tooltipTarget) hideViewerTooltip()
  })
  window.addEventListener('resize', hideViewerTooltip)
  window.addEventListener('resize', keepAnnotationInViewport)
  window.addEventListener('scroll', hideViewerTooltip, true)

  var closeToolDrawerBtn = $('closeToolDrawer')
  if (closeToolDrawerBtn) closeToolDrawerBtn.addEventListener('click', closeToolPanel)
  document.addEventListener('pointerdown', function (e) {
    if (!toolDrawer || !toolDrawer.classList.contains('open')) return
    var target = e.target
    if (target && target.closest && (target.closest('#toolDrawer') || target.closest('[data-tool]'))) return
    closeToolPanel()
  })

  var toggleBtn = $('togglePanel')
  if (toggleBtn) {
    toggleBtn.addEventListener('click', function () {
      var collapsed = document.body.classList.toggle('tools-collapsed')
      toggleBtn.title = collapsed ? '展开工具栏' : '收起工具栏'
      toggleBtn.setAttribute('aria-label', toggleBtn.title)
      toggleBtn.setAttribute('data-tooltip', toggleBtn.title)
      if (collapsed) closeToolPanel()
    })
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && selMode !== 'none') {
      if (drawingSaving) { setHint('正在保存绘图，请勿重复提交'); return }
      exitMode()
      setHint('空闲')
      return
    }
    if (e.key === 'Escape') closeToolPanel()
    if (drawingMode() && (!e.target || !e.target.closest || !e.target.closest('input, textarea, [contenteditable]'))) {
      if (e.key === 'Backspace') { e.preventDefault(); undoDrawingVertex(); return }
      if (e.key === 'Enter') { e.preventDefault(); void finishDrawGeometry(); return }
    }
    if (e.key === 'Enter' && selMode === 'polygon') finishPolygon()
    if (e.key === 'Enter' && (selMode === 'measure-distance' || selMode === 'measure-area')) finishMeasurement()
  })

  var drawModes = $('drawModes')
  if (drawModes) {
    drawModes.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-mode]') : null
      if (!btn) return
      setMode(btn.getAttribute('data-mode'))
      closeToolPanel()
    })
  }
  var drawingUndo = $('drawingUndo')
  if (drawingUndo) drawingUndo.addEventListener('click', undoDrawingVertex)
  var drawingCancel = $('drawingCancel')
  if (drawingCancel) drawingCancel.addEventListener('click', function () {
    exitMode()
    if (!drawingSaving) setHint('已取消绘图')
  })
  var drawingFinish = $('drawingFinish')
  if (drawingFinish) drawingFinish.addEventListener('click', function () { void finishDrawGeometry() })
  var drawingEditOps = $('drawingEditOps')
  if (drawingEditOps) drawingEditOps.addEventListener('click', function (e) {
    var button = e.target && e.target.closest ? e.target.closest('[data-drawing-edit]') : null
    if (button) setDrawingEditTool(button.getAttribute('data-drawing-edit'))
  })

  var modesEl = $('selModes')
  if (modesEl) {
    modesEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-mode]') : null
      if (!btn) return
      var mode = btn.getAttribute('data-mode')
      if (btn.id === 'btnClearSelection') clearSelection()
      else setMode(mode)
      closeToolPanel()
    })
  }
  if (finishBtn) finishBtn.addEventListener('click', finishPolygon)
  var finishMeasureBtn = $('btnFinishMeasure')
  if (finishMeasureBtn) finishMeasureBtn.addEventListener('click', finishMeasurement)
  var measurementUndo = $('measurementUndo')
  if (measurementUndo) measurementUndo.addEventListener('click', undoMeasurementPoint)
  var measurementFinish = $('measurementFinish')
  if (measurementFinish) measurementFinish.addEventListener('click', finishMeasurement)
  var measurementCancel = $('measurementCancel')
  if (measurementCancel) measurementCancel.addEventListener('click', function () { exitMode(); setHint('已取消测量') })
  var measureModesEl = $('measureModes')
  if (measureModesEl) {
    measureModesEl.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-mode]') : null
      if (!btn) return
      setMode(btn.getAttribute('data-mode'))
      closeToolPanel()
    })
  }
  var selectionBufferPresets = $('selectionBufferPresets')
  if (selectionBufferPresets) {
    selectionBufferPresets.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('[data-buffer]') : null
      if (!button) return
      setSelectionBufferMeters(button.getAttribute('data-buffer'))
    })
  }
  var selectionBufferInput = $('buffer')
  if (selectionBufferInput) {
    selectionBufferInput.addEventListener('change', function () {
      setSelectionBufferMeters(selectionBufferInput.value)
    })
  }
  var spatialRadiusPresets = $('spatialRadiusPresets')
  if (spatialRadiusPresets) {
    spatialRadiusPresets.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('[data-radius]') : null
      if (!button) return
      setSpatialRadiusMeters(button.getAttribute('data-radius'))
    })
  }
  var spatialRadiusInput = $('spatialRadius')
  if (spatialRadiusInput) {
    spatialRadiusInput.addEventListener('input', function () {
      setSpatialRadiusMeters(spatialRadiusInput.value)
    })
  }
  var spatialActions = $('spatialActions')
  if (spatialActions) {
    spatialActions.addEventListener('click', function (e) {
      var button = e.target && e.target.closest ? e.target.closest('[data-spatial-action]') : null
      if (!button) return
      startSpatialQuery(button.getAttribute('data-spatial-action'))
    })
  }
  var highlightBtn = $('btnHighlight')
  if (highlightBtn) highlightBtn.addEventListener('click', highlightResults)
  var clearHighlightBtn = $('btnClearHighlight')
  if (clearHighlightBtn) clearHighlightBtn.addEventListener('click', clearHighlight)
  var uploadAssetBtn = $('btnUploadAsset')
  if (uploadAssetBtn) uploadAssetBtn.addEventListener('click', uploadSelectedAsset)
  bindAssetFileUpload()
  var exportViewBtn = $('btnExportView')
  if (exportViewBtn) exportViewBtn.addEventListener('click', function () { requestMapExport('view') })
  var exportSceneBtn = $('btnExportScene')
  if (exportSceneBtn) exportSceneBtn.addEventListener('click', function () { requestMapExport('scene') })
  var exportSelectionBtn = $('btnExportSelection')
  if (exportSelectionBtn) exportSelectionBtn.addEventListener('click', function () { requestMapExport('selection') })
  var exportSelectedBtn = $('btnExportSelected')
  if (exportSelectedBtn) exportSelectedBtn.addEventListener('click', function () { requestMapExport('selected-features') })
  if (artifactDownloadEl) artifactDownloadEl.addEventListener('click', downloadLatestArtifact)
  var annotationCancelBtn = $('annotationCancel')
  if (annotationCancelBtn) annotationCancelBtn.addEventListener('click', cancelAnnotation)
  var annotationSubmitBtn = $('annotationSubmit')
  if (annotationSubmitBtn) annotationSubmitBtn.addEventListener('click', function () { submitMapNote(true, annotationInput) })
  if (annotationInput) {
    annotationInput.addEventListener('input', updateAnnotationSubmitState)
    annotationInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        submitMapNote(true, annotationInput)
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        cancelAnnotation()
      }
    })
  }
  updateModeButtons()
  updateNoteSelectionState()`
