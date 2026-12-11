/**
 * Shared viewer UI design tokens and component styles.
 *
 * Source of truth: the active `.ui-*`, `.topbar` and `.tool-drawer` rules from
 * the Cesium runtime viewer. Deprecated hidden-shell rules (`.brand`, `.pill`,
 * `.panel`, `.toggle`) are intentionally not part of this stylesheet.
 */
export const VIEWER_UI_CSS = `
:root{
  --ui-surface:#fff;
  --ui-surface-glass:rgba(255,255,255,.96);
  --ui-surface-subtle:#f8fafc;
  --ui-hover:#f1f5f9;
  --ui-line:#dbe3ec;
  --ui-line-strong:#cbd5e1;
  --ui-text:#0f172a;
  --ui-text-secondary:#475569;
  --ui-text-muted:#64748b;
  --ui-accent:#2563eb;
  --ui-accent-hover:#1d4ed8;
  --ui-accent-soft:#eff6ff;
  --ui-accent-line:#bfdbfe;
  --ui-shadow:0 8px 24px rgba(15,23,42,.14);
  --ui-shadow-floating:0 18px 46px rgba(15,23,42,.18);
  --ui-radius:12px;
  --ui-radius-sm:8px;
  --ui-control-h:30px;
  --font:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;
}

[hidden]{display:none!important}
.ui-icon{width:16px;height:16px;display:block;flex:none}
.ui-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:var(--ui-control-h);
  padding:0 10px;border:1px solid transparent;border-radius:var(--ui-radius-sm);background:transparent;color:var(--ui-text-secondary);
  font:500 11px/1 var(--font);white-space:nowrap;cursor:pointer;box-sizing:border-box;
  transition:background .14s,border-color .14s,color .14s,box-shadow .14s,transform .08s}
.ui-btn:hover{background:var(--ui-hover);color:var(--ui-text)}
.ui-btn:active{transform:translateY(1px)}
.ui-btn:focus-visible{outline:none;box-shadow:0 0 0 3px rgba(37,99,235,.14)}
.ui-btn:disabled{cursor:not-allowed;opacity:.55;transform:none}
.ui-btn-icon{width:var(--ui-control-h);height:var(--ui-control-h);padding:0}
.ui-btn-label{min-width:0;overflow:hidden;text-overflow:ellipsis}
.ui-btn-primary{background:var(--ui-accent);border-color:var(--ui-accent);color:#fff}
.ui-btn-primary:hover{background:var(--ui-accent-hover);border-color:var(--ui-accent-hover);color:#fff}
.ui-btn-secondary{background:var(--ui-surface);border-color:var(--ui-line);color:#334155}
.ui-btn-secondary:hover{background:var(--ui-surface-subtle);border-color:var(--ui-line-strong);color:var(--ui-text)}
.ui-btn-ghost{background:transparent;border-color:transparent;color:var(--ui-text-muted)}
.ui-btn-ghost:hover{background:var(--ui-hover);color:var(--ui-text)}
.ui-btn-danger{background:#fff;border-color:#fecaca;color:#dc2626}
.ui-btn-danger:hover{background:#fef2f2;border-color:#fca5a5;color:#b91c1c}
.ui-btn-wide{width:100%}
.ui-btn-compact{min-height:26px;padding:0 7px;font-size:10px}

.viewer-tooltip[data-viewer-tooltip]{position:fixed;z-index:10050;display:none;max-width:min(260px,calc(100% - 28px));
  padding:6px 8px;border-radius:6px;background:rgba(15,23,42,.94);color:#fff;font:11px/1.35 var(--font);
  box-shadow:0 6px 18px rgba(15,23,42,.2);pointer-events:none;white-space:normal;overflow-wrap:anywhere;text-align:left}
.viewer-tooltip[data-viewer-tooltip].show{display:block}
.viewer-tooltip[data-viewer-tooltip]::after{content:"";position:absolute;left:50%;width:0;height:0;
  border:5px solid transparent;transform:translateX(-50%)}
.viewer-tooltip[data-viewer-tooltip][data-placement="top"]::after{top:100%;border-top-color:rgba(15,23,42,.94)}
.viewer-tooltip[data-viewer-tooltip][data-placement="bottom"]::after{bottom:100%;border-bottom-color:rgba(15,23,42,.94)}

.ui-menu-item{width:100%;justify-content:flex-start;padding:8px 9px;border:0;background:transparent;color:var(--ui-text);text-align:left}
.ui-menu-item:hover{background:var(--ui-hover)}
.ui-menu-icon{width:24px;height:24px;display:grid;place-items:center;border-radius:7px;background:var(--ui-surface-subtle);color:var(--ui-text-secondary);flex:none}
.ui-menu-icon .ui-icon{width:14px;height:14px}
.ui-menu-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.ui-menu-copy strong{font-size:11.5px;font-weight:600}
.ui-menu-copy small{font-size:9.5px;font-weight:400;color:var(--ui-text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

.ui-upload{position:relative;display:grid;grid-template-columns:36px minmax(0,1fr) auto;align-items:center;gap:10px;
  min-height:72px;padding:10px;margin-bottom:9px;border:1px dashed var(--ui-line-strong);border-radius:10px;background:var(--ui-surface-subtle);
  transition:border-color .15s,background .15s,box-shadow .15s}
.ui-upload:hover,.ui-upload.dragging{border-color:#60a5fa;background:var(--ui-accent-soft);box-shadow:0 0 0 3px rgba(59,130,246,.08)}
.ui-upload-input{position:absolute!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important}
.ui-upload-icon{width:36px;height:36px;display:grid;place-items:center;border-radius:9px;background:var(--ui-surface);border:1px solid var(--ui-line);color:var(--ui-accent)}
.ui-upload-icon .ui-icon{width:18px;height:18px}
.ui-upload-copy{min-width:0}
.ui-upload-title{font-size:11.5px;font-weight:600;color:var(--ui-text)}
.ui-upload-hint{margin-top:3px;font-size:9.5px;line-height:1.35;color:var(--ui-text-muted)}
.ui-upload-file{margin-top:4px;font-size:10px;color:var(--ui-text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ui-upload-file:empty{display:none}
.ui-upload-file.has-file{color:#166534;font-weight:600}
.ui-upload-button{cursor:pointer}

.topbar{position:fixed;top:10px;left:10px;right:auto;z-index:35;display:flex;align-items:center;gap:8px;
  min-height:42px;padding:5px 6px 5px 8px;border:1px solid rgba(15,23,42,.12);border-radius:var(--ui-radius);background:var(--ui-surface-glass);
  width:max-content;max-width:calc(100vw - 20px);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:var(--ui-shadow);box-sizing:border-box}
.tool-actions{display:flex;align-items:center;justify-content:flex-start;gap:4px;min-width:0;overflow-x:auto;scrollbar-width:none}
.tool-actions::-webkit-scrollbar{display:none}
.toolbar-divider{width:1px;height:22px;margin:0 2px;background:var(--ui-line);flex:none}
.tool-btn{position:relative;display:flex;align-items:center;gap:5px;height:30px;padding:0 8px;border-radius:7px;
  font-size:11px;white-space:nowrap}
.tool-btn:hover{background:var(--ui-hover);border-color:var(--ui-line);color:var(--ui-text)}
.tool-btn.active{color:var(--ui-accent);background:var(--ui-accent-soft);border-color:var(--ui-accent-line)}
.tool-btn .ui-icon{width:15px;height:15px}
.tool-caret-icon{width:12px!important;height:12px!important;color:#94a3b8;margin-left:-2px}
.topbar-status{display:flex;align-items:center;gap:6px;padding:0 6px;color:var(--ui-text-muted);font-size:10.5px;white-space:nowrap;flex:none}
.connection-dot{width:7px;height:7px;border-radius:50%;background:#94a3b8;flex:none}
.connection-dot.connected{background:#16a34a;box-shadow:0 0 0 3px rgba(22,163,74,.12)}
.connection-dot.connecting{background:#d97706;box-shadow:0 0 0 3px rgba(217,119,6,.12)}
.connection-dot.disconnected{background:#dc2626;box-shadow:0 0 0 3px rgba(220,38,38,.12)}
.toolbar-toggle{flex:none;width:var(--ui-control-h);height:var(--ui-control-h);border-radius:var(--ui-radius-sm);line-height:1}
.toolbar-toggle:hover{background:var(--ui-hover);color:var(--ui-text)}
.toolbar-toggle .ui-icon{transition:transform .18s}
body.tools-collapsed .toolbar-toggle .ui-icon,.topbar.tools-collapsed .toolbar-toggle .ui-icon{transform:rotate(180deg)}
body.tools-collapsed .tool-actions,.topbar.tools-collapsed .tool-actions{display:none}
body.tools-collapsed .topbar{right:auto;max-width:230px}
.topbar.tools-collapsed{max-width:230px}

.tool-drawer{position:fixed;top:58px;left:10px;z-index:34;width:min(300px,calc(100vw - 20px));max-height:min(52vh,420px);
  display:none;overflow:hidden;border:1px solid rgba(15,23,42,.12);border-radius:var(--ui-radius);background:var(--ui-surface-glass);color:var(--ui-text);
  backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);box-shadow:var(--ui-shadow-floating);box-sizing:border-box}
.tool-drawer.open{display:block}
.tool-drawer.select-mode{width:238px}
.tool-drawer.select-mode .drawer-head{display:none}
.tool-drawer [hidden]{display:none!important}
.tool-drawer .drawer-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 12px;border-bottom:1px solid var(--ui-line)}
.tool-drawer .viewer-drawer-title,.tool-drawer .drawer-title{font-size:12px;font-weight:650}
.tool-drawer .viewer-drawer-sub,.tool-drawer .drawer-sub{margin-top:2px;font-size:10px;color:#64748b}
.tool-drawer .drawer-close{width:26px;height:26px;border-radius:7px}
.tool-drawer .drawer-close:hover{background:var(--ui-hover);color:var(--ui-text)}
.tool-drawer .tool-pane{display:none;padding:10px;max-height:calc(min(52vh,420px) - 52px);overflow-y:auto}
.tool-drawer .tool-pane.active{display:block}

@media(max-width:680px){
  .topbar{gap:5px;padding-left:6px}
  .tool-actions{overscroll-behavior-x:contain;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 16px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 16px),transparent)}
  .tool-btn{width:30px;padding:0;justify-content:center}
  .tool-btn .ui-btn-label,.tool-btn .tool-caret-icon{display:none}
  .tool-drawer{width:min(280px,calc(100vw - 20px));max-height:min(54vh,420px)}
  .tool-drawer.select-mode{width:220px}
}
`
