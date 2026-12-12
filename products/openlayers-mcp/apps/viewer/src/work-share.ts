type WorkVersion = {
  workId: string
  revision: number
  digest: string
  source: 'ai' | 'manual'
  createdAt: string
  parentRevision?: number
}
type WorkRecord = {
  workId: string
  title: string
  spaceId: string
  sourceSessionId: string
  headRevision: number
  createdAt: string
  updatedAt: string
}
type WorkDetail = {work: WorkRecord; versions: WorkVersion[]}
type WorkSaveResult = {work: WorkRecord; version: WorkVersion}

export interface WorkShareOptions {
  sessionId: string
  viewerTicket?: string | undefined
  notify(message: string): void
}

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id)
  if (!element) throw new Error(`Missing work/share element: #${id}`)
  return element as T
}

/** Minimal saved-work and read-only share workflow for the Viewer. It reuses the
 * Viewer ticket for product HTTP so the browser never receives a second token. */
export function mountWorkShare(options: WorkShareOptions) {
  const dialog = $<HTMLDialogElement>('work-share')
  const titleInput = $<HTMLInputElement>('work-share-title')
  const saveButton = $<HTMLButtonElement>('work-share-save')
  const list = $('work-share-list')
  const result = $('work-share-result')
  const urlInput = $<HTMLInputElement>('work-share-url')
  const copyButton = $<HTMLButtonElement>('work-share-copy')
  const error = $('work-share-error')
  let currentWorkId: string | undefined

  const headers = (): Record<string, string> => ({
    accept: 'application/json',
    ...(options.viewerTicket ? {authorization: 'Bearer ' + options.viewerTicket} : {}),
  })

  async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
    const response = await fetch(path, {
      ...init,
      headers: {...headers(), ...(init.body ? {'content-type': 'application/json'} : {})},
    })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : '请求失败')
    return body
  }

  function showError(message: string): void {
    error.textContent = message
  }

  async function loadWorks(): Promise<void> {
    const [body,status] = await Promise.all([request(`/api/work/list?sessionId=${encodeURIComponent(options.sessionId)}`),request('/api/status')])
    const sharingEnabled=status.sharingEnabled===true
    $('work-share-heading').textContent=sharingEnabled?'作品与分享':'作品'
    const works = Array.isArray(body.works) ? body.works as WorkDetail[] : []
    if (works.length === 0) {
      list.innerHTML = '<div class="empty-state">暂无作品</div>'
      return
    }
    list.replaceChildren(...works.map(({work, versions}) => {
      const row = document.createElement('div')
      row.className = 'work-share-row'
      const heading = document.createElement('div')
      heading.className = 'work-share-row-heading'
      const name = document.createElement('strong')
      name.textContent = work.title
      const updated = document.createElement('span')
      updated.textContent = new Date(work.updatedAt).toLocaleString('zh-CN', {hour12: false})
      heading.append(name, updated)

      const controls = document.createElement('div')
      controls.className = 'work-share-row-controls'
      const select = document.createElement('select')
      select.setAttribute('aria-label', work.title + ' 版本')
      for (const version of [...versions].sort((a, b) => b.revision - a.revision)) {
        const option = document.createElement('option')
        option.value = String(version.revision)
        option.textContent = `第 ${version.revision} 版`
        select.append(option)
      }
      const share = document.createElement('button')
      share.type = 'button'
      share.textContent = '创建分享'
      share.addEventListener('click', () => {
        share.disabled = true
        showError('')
        void request('/api/share', {
          method: 'POST',
          body: JSON.stringify({sessionId: options.sessionId, workId: work.workId, revision: Number(select.value)}),
        }).then(created => {
          const publicUrl = typeof created.publicUrl === 'string' ? created.publicUrl : ''
          if (!publicUrl) throw new Error('分享链接无效')
          urlInput.value = publicUrl
          result.hidden = false
          urlInput.focus()
          urlInput.select()
          options.notify('分享链接已创建')
        }).catch(reason => showError(reason instanceof Error ? reason.message : '分享创建失败'))
          .finally(() => { share.disabled = false })
      })
      controls.append(select)
      if(sharingEnabled)controls.append(share)
      row.append(heading, controls)
      return row
    }))
  }

  async function refresh(): Promise<void> {
    try { await loadWorks() }
    catch (reason) { showError(reason instanceof Error ? reason.message : '作品读取失败') }
  }

  saveButton.addEventListener('click', () => {
    const title = titleInput.value.trim()
    if (!title) { showError('请输入作品标题'); titleInput.focus(); return }
    saveButton.disabled = true
    showError('')
    void request('/api/work/save', {
      method: 'POST',
      body: JSON.stringify({sessionId: options.sessionId, title, source: 'manual', ...(currentWorkId ? {workId: currentWorkId} : {})}),
    }).then(saved => {
      const work = saved.work as WorkRecord
      const version = saved.version as WorkVersion
      currentWorkId = work.workId
      options.notify(`已保存第 ${version.revision} 版`)
      return refresh()
    }).catch(reason => showError(reason instanceof Error ? reason.message : '保存失败'))
      .finally(() => { saveButton.disabled = false })
  })

  copyButton.addEventListener('click', () => {
    const value = urlInput.value
    if (!value) return
    const fallback = () => {
      urlInput.focus(); urlInput.select()
      try { document.execCommand('copy'); options.notify('链接已复制') }
      catch { showError('复制失败，请手动复制') }
    }
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).then(() => options.notify('链接已复制')).catch(fallback)
    } else fallback()
  })

  $('work-share-close').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => { showError(''); result.hidden = true })

  return {
    open(): void {
      if (!titleInput.value) {
        titleInput.value = `作品 ${new Date().toLocaleDateString('zh-CN')}`
      }
      showError('')
      if (!dialog.open) dialog.showModal()
      void refresh()
    },
    close(): void { if (dialog.open) dialog.close() },
  }
}
