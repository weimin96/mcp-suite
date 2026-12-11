/** Embedded Viewer runtime: persistent Work sharing action. */
export const VIEWER_SHARE_SCRIPT = `  // ---------- 11. 作品分享 ----------
  var shareControlEl = $('shareControl')
  var sharePopoverEl = $('sharePopover')
  var shareListEl = $('shareList')
  var shareStatusEl = $('shareStatus')
  var shareToggleEl = $('shareToggle')
  var shareCloseEl = $('shareClose')

  function setShareStatus(text) {
    if (shareStatusEl) shareStatusEl.textContent = text || ''
  }

  function closeSharePanel() {
    if (sharePopoverEl) sharePopoverEl.classList.remove('open')
    if (shareToggleEl) shareToggleEl.setAttribute('aria-expanded', 'false')
  }

  function openSharePanel() {
    if (!sharePopoverEl) return
    sharePopoverEl.classList.add('open')
    if (shareToggleEl) shareToggleEl.setAttribute('aria-expanded', 'true')
    loadShareWorks()
  }

  function copyShareUrl(url) {
    if (!url) return Promise.reject(new Error('分享链接为空'))
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(url)
    }
    return new Promise(function (resolve, reject) {
      var input = document.createElement('textarea')
      input.value = url
      input.setAttribute('readonly', 'readonly')
      input.style.position = 'fixed'
      input.style.opacity = '0'
      document.body.appendChild(input)
      input.select()
      var ok = false
      try { ok = document.execCommand('copy') } catch (err) { ok = false }
      document.body.removeChild(input)
      ok ? resolve() : reject(new Error('浏览器不允许自动复制'))
    })
  }

  function shareWorkRevision(workId, revision, button) {
    if (button) button.disabled = true
    setShareStatus('正在创建分享链接…')
    return fetch('/api/works/' + encodeURIComponent(workId) + '/share?session=' + encodeURIComponent(SESSION), {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, runtimeHttpHeaders()),
      body: JSON.stringify({ revision: revision }),
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
        return body
      })
    }).then(function (body) {
      return copyShareUrl(body.publicUrl).then(function () {
        setShareStatus('已复制分享链接（V' + revision + '）')
      })
    }).catch(function (err) {
      setShareStatus(err && err.message ? err.message : String(err))
    }).finally(function () {
      if (button) button.disabled = false
    })
  }

  function renderShareWorks(payload) {
    if (!shareListEl) return
    var works = payload && Array.isArray(payload.works) ? payload.works : []
    if (!works.length) {
      shareListEl.innerHTML = '<div class="share-empty">当前会话还没有保存的作品版本。请先让智能体调用 work_save 保存作品。</div>'
      return
    }
    shareListEl.innerHTML = ''
    works.forEach(function (work) {
      var versions = Array.isArray(work.versions) ? work.versions : []
      versions.slice(0, 5).forEach(function (version) {
        var row = document.createElement('div')
        row.className = 'share-entry'
        var main = document.createElement('div')
        main.className = 'share-entry-main'
        var title = document.createElement('strong')
        title.textContent = (work.title || '未命名作品') + ' · V' + version.revision
        var meta = document.createElement('span')
        meta.textContent = version.source === 'ai' ? 'AI 保存' : '手动保存'
        main.appendChild(title)
        main.appendChild(meta)
        var button = document.createElement('button')
        button.type = 'button'
        button.textContent = '复制链接'
        button.setAttribute('data-work-id', work.workId)
        button.setAttribute('data-revision', String(version.revision))
        button.addEventListener('click', function () {
          void shareWorkRevision(work.workId, version.revision, button)
        })
        row.appendChild(main)
        row.appendChild(button)
        shareListEl.appendChild(row)
      })
    })
  }

  function loadShareWorks() {
    if (!shareListEl) return
    shareListEl.innerHTML = '<div class="share-empty">加载中…</div>'
    setShareStatus('')
    fetch('/api/works?session=' + encodeURIComponent(SESSION), {
      headers: runtimeHttpHeaders(),
      cache: 'no-store',
    }).then(function (response) {
      return response.json().catch(function () { return {} }).then(function (body) {
        if (!response.ok) throw new Error(body.error || ('HTTP ' + response.status))
        return body
      })
    }).then(renderShareWorks).catch(function (err) {
      shareListEl.innerHTML = ''
      setShareStatus(err && err.message ? err.message : String(err))
    })
  }

  if (shareToggleEl) shareToggleEl.addEventListener('click', function (event) {
    event.stopPropagation()
    if (sharePopoverEl && sharePopoverEl.classList.contains('open')) closeSharePanel()
    else openSharePanel()
  })
  if (shareCloseEl) shareCloseEl.addEventListener('click', closeSharePanel)
  document.addEventListener('pointerdown', function (event) {
    if (!sharePopoverEl || !sharePopoverEl.classList.contains('open')) return
    var target = event.target
    if (target && target.closest && target.closest('.share-control')) return
    closeSharePanel()
  })
`
