/** Static styles for the embedded Runtime Viewer. */
export const VIEWER_CSS = `
:root{
  --bg:#0a0e17;
  --panel:rgba(14,20,31,.86);
  --panel-solid:#111a28;
  --raise:rgba(148,163,184,.07);
  --line:rgba(148,163,184,.15);
  --line-strong:rgba(148,163,184,.3);
  --fg:#e8eefb;
  --fg-dim:#93a4bd;
  --fg-faint:#5f7089;
  --accent:#4da3ff;
  --accent-soft:rgba(77,163,255,.14);
  --ok:#2fd07a;
  --warn:#f5a524;
  --bad:#f2555a;
  --r:12px;
  --r-sm:8px;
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
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;
}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--fg);font-family:var(--font);font-size:13px;-webkit-font-smoothing:antialiased}
#c{position:fixed;inset:0}
.cesium-widget,.cesium-widget canvas{outline:none}
.cesium-credit-logoContainer{display:none!important}
::-webkit-scrollbar{width:9px;height:9px}
::-webkit-scrollbar-thumb{background:rgba(148,163,184,.24);border-radius:6px}
::-webkit-scrollbar-thumb:hover{background:rgba(148,163,184,.4)}
::-webkit-scrollbar-track{background:transparent}

/* ---------- 交互覆盖层（非 Cesium 实体） ---------- */
#rectOvl{position:fixed;display:none;pointer-events:none;z-index:6;border:1px dashed var(--accent);background:var(--accent-soft);border-radius:2px}
#ovl{position:fixed;inset:0;pointer-events:none;z-index:6;overflow:visible}
#ovl .poly-line{fill:none;stroke:var(--accent);stroke-width:1.5;stroke-dasharray:5 4}
#ovl .poly-fill{fill:var(--accent-soft);stroke:none}
#ovl .poly-pt{fill:#0a0e17;stroke:var(--accent);stroke-width:2}
#selectionOvl{position:fixed;inset:0;pointer-events:none;z-index:7;overflow:visible}
#selectionOvl .selection-fill{fill:rgba(47,125,246,.12);stroke:none}
#selectionOvl .selection-line{fill:none;stroke:#2f7df6;stroke-width:2.2;stroke-linejoin:round;stroke-linecap:round}
#selectionOvl .selection-pt{fill:#fff;stroke:#2f7df6;stroke-width:2}

/* ---------- 启动遮罩 ---------- */
#boot{position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;
  background:radial-gradient(circle at 50% 42%,#16233a 0%,#0a0e17 68%);transition:opacity .4s ease}
#boot.done{opacity:0;pointer-events:none}
#boot.failed{background:#160b0e}
#boot .boot-inner{text-align:center;max-width:440px;padding:0 28px}
#boot .spinner{width:30px;height:30px;margin:0 auto 16px;border:2px solid rgba(148,163,184,.22);
  border-top-color:var(--accent);border-radius:50%;animation:spin .8s linear infinite}
#boot.failed .spinner{display:none}
@keyframes spin{to{transform:rotate(360deg)}}
#boot .boot-title{font-size:15px;font-weight:600;letter-spacing:.2px;margin-bottom:6px}
#boot.failed .boot-title{color:var(--bad)}
#boot .boot-msg{font-size:12px;color:var(--fg-dim);line-height:1.6;font-family:var(--mono)}
#boot.failed .boot-msg{color:#ffb4b7}

/* ---------- 品牌栏 ---------- */
.brand{position:fixed;top:14px;left:16px;z-index:20;display:flex;align-items:center;gap:9px;
  padding:7px 13px 7px 11px;border-radius:999px;background:var(--panel);border:1px solid var(--line);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);box-shadow:0 6px 22px rgba(0,0,0,.34)}
.brand-dot{width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 9px var(--accent)}
.brand-name{font-size:12.5px;font-weight:600;letter-spacing:.25px}
.brand-ver{font-size:10.5px;color:var(--fg-faint);font-family:var(--mono);padding-left:7px;border-left:1px solid var(--line)}

/* ---------- WebSocket 状态 ---------- */
/* 面板展开时状态由面板头部的 chip 承担，胶囊只在收起状态出现，避免压住面板。 */
.pill{position:fixed;top:14px;right:56px;z-index:30;display:flex;align-items:center;gap:8px;
  padding:7px 14px;border-radius:999px;background:var(--panel);border:1px solid var(--line);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);font-size:12px;
  box-shadow:0 6px 22px rgba(0,0,0,.34);transition:opacity .2s ease,transform .28s cubic-bezier(.4,0,.2,1)}
body:not(.collapsed) .pill{opacity:0;pointer-events:none;transform:translateX(10px)}
.dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--fg-faint)}
.dot.connected{background:var(--ok);box-shadow:0 0 9px var(--ok)}
.dot.connecting{background:var(--warn);box-shadow:0 0 9px var(--warn);animation:blink 1.1s ease-in-out infinite}
.dot.disconnected{background:var(--bad);box-shadow:0 0 9px var(--bad)}
@keyframes blink{50%{opacity:.35}}

/* ---------- token 表单 ---------- */
#auth{position:fixed;top:60px;right:352px;z-index:40;display:flex;flex-direction:column;gap:9px;
  width:262px;padding:14px;border-radius:var(--r);background:var(--panel-solid);
  border:1px solid var(--line);box-shadow:0 14px 40px rgba(0,0,0,.5);
  transition:right .28s cubic-bezier(.4,0,.2,1)}
body.collapsed #auth{right:16px}
#auth label{display:flex;flex-direction:column;gap:6px;font-size:11px;color:var(--fg-dim);
  text-transform:uppercase;letter-spacing:.5px}
#auth input{background:#0a0f19;border:1px solid var(--line-strong);border-radius:var(--r-sm);
  color:var(--fg);padding:8px 10px;font-size:12.5px;font-family:var(--mono);outline:none;transition:border-color .15s}
#auth input:focus{border-color:var(--accent)}
#auth button{padding:8px;border:none;border-radius:var(--r-sm);background:var(--accent);color:#04101f;
  font-size:12.5px;font-weight:600;cursor:pointer;transition:filter .15s}
#auth button:hover{filter:brightness(1.1)}

/* ---------- 坐标 / 高度读数 ---------- */
/* 底边抬高到版权栏之上：Cesium 的 .cesium-viewer-bottom 占着左下角，两者同高会压在一起。 */
.coordbar{position:fixed;left:16px;bottom:38px;z-index:20;display:flex;align-items:center;gap:10px;
  padding:6px 12px;border-radius:999px;background:var(--panel);border:1px solid var(--line);
  backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);font-family:var(--mono);
  font-size:11px;color:var(--fg-dim)}
.coordbar .sep{width:1px;height:11px;background:var(--line-strong)}

/* ---------- 专题图图例 ---------- */
.map-legend{position:fixed;left:16px;bottom:76px;z-index:22;display:none;min-width:156px;max-width:260px;
  padding:10px 11px;border-radius:10px;background:var(--ui-surface-glass);border:1px solid var(--ui-line);
  box-shadow:var(--ui-shadow);color:var(--ui-text);font-size:11px;line-height:1.35}
.map-legend.show{display:block}
.map-legend-title{font-size:11.5px;font-weight:600;margin-bottom:7px;max-width:230px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.map-legend-row{display:flex;align-items:center;gap:7px;margin-top:4px}
.map-legend-swatch{width:13px;height:13px;flex:none;border-radius:3px;border:1px solid rgba(15,23,42,.16)}
.map-legend-label{font-family:var(--mono);color:var(--ui-text-secondary);white-space:nowrap}

/* ---------- 面板 ---------- */
.toggle{position:fixed;top:14px;z-index:35;width:30px;height:30px;border-radius:50%;
  background:var(--panel);border:1px solid var(--line);color:var(--fg-dim);font-size:15px;line-height:1;
  cursor:pointer;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);
  transition:right .28s cubic-bezier(.4,0,.2,1),color .15s,transform .15s}
.toggle:hover{color:var(--accent);transform:scale(1.06)}
.toggle{right:16px}
body:not(.collapsed) .toggle{right:352px}

.panel{position:fixed;top:0;right:0;bottom:0;width:336px;z-index:28;display:flex;flex-direction:column;
  background:var(--panel);border-left:1px solid var(--line);
  backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);
  box-shadow:-14px 0 40px rgba(0,0,0,.34);transition:transform .28s cubic-bezier(.4,0,.2,1)}
body.collapsed .panel{transform:translateX(100%)}
.p-head{display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:15px 16px 13px;border-bottom:1px solid var(--line)}
.p-title{font-size:12px;font-weight:600;letter-spacing:.9px;text-transform:uppercase;color:var(--fg)}
.p-sub{font-size:10.5px;color:var(--fg-faint);font-family:var(--mono);margin-top:3px}
.chip{font-size:10px;font-family:var(--mono);padding:3px 8px;border-radius:999px;
  background:var(--raise);color:var(--fg-dim);border:1px solid var(--line);white-space:nowrap}
.chip.connected{color:var(--ok);border-color:rgba(47,208,122,.4);background:rgba(47,208,122,.1)}
.chip.connecting{color:var(--warn);border-color:rgba(245,165,36,.4);background:rgba(245,165,36,.1)}
.chip.disconnected{color:var(--bad);border-color:rgba(242,85,90,.4);background:rgba(242,85,90,.1)}

.p-body{flex:1;overflow-y:auto;overscroll-behavior:contain}
.sec{padding:13px 16px 15px;border-bottom:1px solid var(--line)}
.sec-t{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;
  font-weight:600;letter-spacing:.9px;text-transform:uppercase;color:var(--fg-faint);margin-bottom:10px}
/* 标题不许被挤换行，长状态串（比如回显的 bbox）只允许自己折行。 */
.sec-label{flex:none;white-space:nowrap}
.sec-t .link{background:none;border:none;color:var(--fg-faint);font-size:10.5px;letter-spacing:.4px;
  cursor:pointer;text-transform:uppercase;font-family:var(--font);flex:none}
.sec-t .link:hover{color:var(--accent)}
.hint{flex:1;min-width:0;text-align:right;font-size:10.5px;color:var(--fg-faint);font-family:var(--mono);
  text-transform:none;letter-spacing:0;font-weight:400;line-height:1.45;overflow-wrap:anywhere}

/* 连接块 */
.conn{display:flex;align-items:center;gap:10px}
.conn-main{flex:1;min-width:0}
.conn-state{font-size:12.5px}
.conn-sub{font-size:10.5px;color:var(--fg-faint);font-family:var(--mono);margin-top:3px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* 按钮 */
.btn{border:1px solid var(--line-strong);border-radius:var(--r-sm);padding:7px 11px;font-size:12px;
  cursor:pointer;background:var(--raise);color:var(--fg);font-family:var(--font);
  transition:background .14s,border-color .14s,color .14s}
.btn:hover{background:rgba(148,163,184,.15);border-color:var(--fg-faint)}
.btn.sm{padding:5px 10px;font-size:11px;white-space:nowrap}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#04101f;font-weight:600}
.btn.primary:hover{filter:brightness(1.1);background:var(--accent)}
.btn.grid2{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.btn.wide{width:100%}

/* 选择器 */
.field{display:flex;align-items:center;gap:8px;margin-top:9px;font-size:11px;color:var(--fg-dim)}
.field label{white-space:nowrap}
select,input.num{background:#0a0f19;border:1px solid var(--line-strong);border-radius:var(--r-sm);
  color:var(--fg);padding:6px 8px;font-size:12px;font-family:var(--mono);outline:none;flex:1;min-width:0}
select:focus,input.num:focus{border-color:var(--accent)}
.note-input{width:100%;min-height:74px;resize:vertical;background:#0a0f19;border:1px solid var(--line-strong);
  border-radius:var(--r-sm);color:var(--fg);padding:8px;font-size:12px;line-height:1.45;font-family:var(--font);outline:none}
.note-input:focus{border-color:var(--accent)}

/* 模式分段控件 */
.seg{display:grid;grid-template-columns:repeat(3,1fr);gap:5px}
.seg button{border:1px solid var(--line-strong);background:var(--raise);color:var(--fg-dim);
  border-radius:var(--r-sm);padding:8px 4px;font-size:11.5px;cursor:pointer;font-family:var(--font);
  transition:all .14s}
.seg button:hover{color:var(--fg);border-color:var(--fg-faint)}
.seg button.on{background:var(--accent-soft);border-color:var(--accent);color:var(--accent);font-weight:600}

/* 选区结果 */
.result{margin-top:10px;padding:11px;border-radius:var(--r-sm);background:rgba(10,15,25,.62);
  border:1px solid var(--line);font-size:11.5px;line-height:1.55;color:var(--fg-dim);min-height:46px}
.res-big{font-size:12.5px;color:var(--fg)}
.res-big b{font-size:17px;color:var(--accent);font-family:var(--mono);margin-right:2px}
.res-meta{margin-top:3px;font-size:11px;color:var(--fg-faint)}
.res-mono{font-family:var(--mono);font-size:10.5px;color:var(--fg-faint);margin-top:4px;word-break:break-all}
.res-list{margin-top:9px;border-top:1px solid var(--line);padding-top:7px;display:flex;flex-direction:column;gap:4px}
.res-row{display:flex;align-items:center;gap:7px;font-size:11px;min-width:0}
.res-type{flex:none;font-family:var(--mono);font-size:9.5px;padding:1px 5px;border-radius:4px;
  background:var(--raise);color:var(--fg-faint);text-transform:uppercase}
.res-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg)}
.res-layer{flex:none;font-family:var(--mono);font-size:9.5px;color:var(--fg-faint);max-width:96px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.res-empty{color:var(--fg-faint);font-size:11.5px}
.dim{color:var(--fg-faint)}

/* 图层列表 */
.layers{display:flex;flex-direction:column;gap:4px;max-height:210px;overflow-y:auto}
.layer{display:flex;align-items:center;gap:9px;padding:7px 9px;border-radius:var(--r-sm);
  background:rgba(10,15,25,.5);border:1px solid transparent;transition:border-color .14s,background .14s}
.layer:hover{border-color:var(--line);background:rgba(10,15,25,.75)}
.layer-dot{width:8px;height:8px;border-radius:50%;flex:none}
.layer-main{flex:1;min-width:0}
.layer-name{font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.layer-id{font-size:9.5px;color:var(--fg-faint);font-family:var(--mono);margin-top:2px;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.icon-btn{flex:none;width:26px;height:24px;border-radius:6px;border:1px solid var(--line);
  background:transparent;color:var(--fg-faint);font-size:10px;cursor:pointer;font-family:var(--mono);
  transition:all .14s}
.icon-btn:hover{color:var(--accent);border-color:var(--accent)}
.icon-btn.danger:hover{color:var(--bad);border-color:var(--bad)}
.layer-color{width:26px;height:24px;border:1px solid var(--line);border-radius:6px;background:var(--raise);padding:2px;cursor:pointer}
.layer-opacity{width:54px;accent-color:var(--accent);cursor:pointer}
.empty{font-size:11.5px;color:var(--fg-faint);line-height:1.6}

/* 日志 */
.log{display:flex;flex-direction:column;gap:3px;max-height:224px;overflow-y:auto;font-family:var(--mono);font-size:10.5px}
.log-row{display:flex;gap:7px;padding:4px 7px;border-radius:5px;line-height:1.45;background:rgba(10,15,25,.5);
  border-left:2px solid var(--line-strong)}
.log-time{flex:none;color:var(--fg-faint)}
.log-body{flex:1;min-width:0;word-break:break-word;color:var(--fg-dim)}
.log-row.recv{border-left-color:var(--accent)}
.log-row.send{border-left-color:#8b7cf6}
.log-row.ok{border-left-color:var(--ok)}
.log-row.error{border-left-color:var(--bad)}
.log-row.error .log-body{color:#ffb4b7}
.log-row.info{border-left-color:var(--fg-faint)}

/* 截图预览 */
.shot{position:fixed;right:352px;bottom:16px;z-index:26;width:236px;display:none;overflow:hidden;
  border-radius:var(--r);background:var(--panel-solid);border:1px solid var(--line);
  box-shadow:0 16px 44px rgba(0,0,0,.5);transition:right .28s cubic-bezier(.4,0,.2,1)}
body.collapsed .shot{right:16px}
.shot.show{display:block}
.shot img{width:100%;display:block}
.shot-bar{display:flex;align-items:center;justify-content:space-between;padding:7px 10px;font-size:10.5px;color:var(--fg-faint)}
.shot-bar button{background:none;border:none;color:var(--fg-faint);font-size:10.5px;cursor:pointer;font-family:var(--font)}
.shot-bar button:hover{color:var(--accent)}

/* ---------- 轻量 UI 组件 ---------- */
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
.ui-upload-file.has-file{color:#166534;font-weight:600}
.ui-upload-button{cursor:pointer}

.topbar{position:fixed;top:10px;left:10px;right:auto;z-index:35;display:flex;align-items:center;gap:8px;
  min-height:42px;padding:5px 6px 5px 8px;border:1px solid rgba(15,23,42,.12);border-radius:var(--ui-radius);background:var(--ui-surface-glass);
  width:max-content;max-width:calc(100vw - 20px);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:var(--ui-shadow)}
.top-brand{display:flex;align-items:center;gap:7px;min-width:0;flex:none;padding-right:7px;border-right:1px solid var(--line)}
.top-brand-name{font-size:11.5px;font-weight:650;white-space:nowrap}
.top-status{font-size:10px;color:var(--fg-faint);white-space:nowrap}
.tool-actions{display:flex;align-items:center;justify-content:flex-start;gap:4px;min-width:0;overflow-x:auto;scrollbar-width:none}
.tool-actions::-webkit-scrollbar{display:none}
.tool-btn{position:relative;display:flex;align-items:center;gap:5px;height:30px;padding:0 8px;border-radius:7px;
  font-size:11px;white-space:nowrap}
.tool-btn:hover{background:var(--ui-hover);border-color:var(--ui-line);color:var(--ui-text)}
.tool-btn.active{color:var(--ui-accent);background:var(--ui-accent-soft);border-color:var(--ui-accent-line)}
.tool-btn .ui-icon{width:15px;height:15px}
.tool-caret-icon{width:12px!important;height:12px!important;color:#94a3b8;margin-left:-2px}
.context-badge{display:none;width:6px;height:6px;border-radius:50%;background:var(--accent);box-shadow:0 0 6px var(--accent)}
.context-badge.on{display:inline-block}
.toolbar-toggle{flex:none;width:var(--ui-control-h);height:var(--ui-control-h);border-radius:var(--ui-radius-sm);line-height:1}
.toolbar-toggle:hover{background:var(--ui-hover);color:var(--ui-text)}
.toolbar-toggle .ui-icon{transition:transform .18s}
body.tools-collapsed .toolbar-toggle .ui-icon{transform:rotate(180deg)}
body.tools-collapsed .tool-actions{display:none}
body.tools-collapsed .topbar{right:auto;max-width:230px}
body.tools-collapsed .top-status{display:none}

.tool-drawer{position:fixed;top:58px;left:10px;z-index:34;width:min(300px,calc(100vw - 20px));max-height:min(52vh,420px);
  display:none;overflow:hidden;border:1px solid rgba(15,23,42,.12);border-radius:var(--ui-radius);background:var(--ui-surface-glass);color:var(--ui-text);
  backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);box-shadow:var(--ui-shadow-floating)}
.tool-drawer.open{display:block}
.tool-drawer.select-mode{width:238px}
.tool-drawer.select-mode .drawer-head{display:none}
.drawer-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 12px;border-bottom:1px solid var(--line)}
.drawer-title{font-size:12px;font-weight:650}
.drawer-sub{margin-top:2px;font-size:10px;color:#64748b}
.drawer-close{width:26px;height:26px;border-radius:7px}
.drawer-close:hover{background:var(--ui-hover);color:var(--ui-text)}
.tool-pane{display:none;padding:10px;max-height:calc(min(52vh,420px) - 52px);overflow-y:auto}
.tool-pane.active{display:block}
.pane-status{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px;
  font-size:10.5px;font-weight:600;color:var(--fg-faint)}
.compact-fields{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:9px}
.compact-fields label{display:flex;flex-direction:column;gap:5px;font-size:10px;color:var(--fg-faint)}
.compact-fields select,.compact-fields input.num{width:100%;padding:6px 7px}
.drawer-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
.draw-options{display:grid;grid-template-columns:minmax(72px,1fr) 1.8fr;gap:8px;align-items:center;margin-top:11px;font-size:11px;color:var(--ui-text-secondary)}
.draw-options input{width:100%;box-sizing:border-box;min-width:0;height:30px;padding:4px 7px;border:1px solid var(--ui-line);border-radius:6px}
.draw-options input[type=color]{padding:2px 4px;cursor:pointer}
.draw-options .hint{grid-column:1/-1;line-height:1.5}
.selection-context{display:flex;gap:9px;align-items:flex-start;padding:9px 10px;margin-bottom:9px;border-radius:9px;
  border:1px solid var(--line);background:rgba(10,15,25,.5)}
.selection-context.bound{border-color:rgba(77,163,255,.38);background:var(--accent-soft)}
.selection-context-dot{width:8px;height:8px;margin-top:4px;border-radius:50%;background:var(--fg-faint);flex:none}
.selection-context.bound .selection-context-dot{background:var(--accent);box-shadow:0 0 7px var(--accent)}
.selection-context-title{font-size:11px;font-weight:600}
.selection-context-text{font-size:10.5px;color:var(--fg-dim);line-height:1.45;margin-top:2px}
.note-hint{margin-top:8px;text-align:left}
.artifact-hint{margin-top:7px;text-align:left}
.export-grid{margin-top:10px}
.quick-row{display:flex;flex-wrap:wrap;gap:6px}
.sample-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
.sample-grid .ui-btn{justify-content:flex-start}
.more-section-title{margin:1px 0 7px;font-size:10.5px;font-weight:600;color:#64748b}
.danger-soft{color:#ff9c9f}
.more-divider{height:1px;background:var(--line);margin:12px 0}
.connection-compact{display:flex;align-items:center;gap:8px}
.connection-compact .conn-main{flex:1;min-width:0}
.connection-compact .link,.pane-status .link,#artifactDownload{background:none;border:none;color:var(--accent);font-size:10.5px;
  cursor:pointer;font-family:var(--font);text-decoration:none}
.debug-details{margin-top:10px;border-top:1px solid var(--line);padding-top:9px}
.debug-details summary{cursor:pointer;font-size:10.5px;color:var(--fg-faint)}
.debug-head{display:flex;align-items:center;justify-content:space-between;margin:8px 0 6px;font-size:10px;color:var(--fg-faint)}
.debug-head .link{background:none;border:none;color:var(--fg-faint);cursor:pointer;font-size:10px}

.select-menu{display:flex;flex-direction:column;gap:3px}
.selection-internals{display:none!important}

.interaction-hint{position:fixed;top:62px;left:50%;z-index:33;display:none;max-width:min(560px,calc(100vw - 120px));
  transform:translateX(-50%);padding:7px 10px;border:1px solid rgba(15,23,42,.12);border-radius:8px;
  background:var(--ui-surface-glass);color:var(--ui-text-secondary);box-shadow:var(--ui-shadow);
  font-size:11px;line-height:1.35;text-align:center;pointer-events:none;white-space:normal}
.interaction-hint.show{display:block}

.annotation-bar{position:fixed;z-index:42;display:none;flex-direction:column;align-items:stretch;gap:9px;width:min(350px,calc(100vw - 20px));
  padding:12px;border-radius:12px;background:#fff;color:#1f2937;
  border:1px solid #cbd5e1;box-shadow:0 12px 32px rgba(15,23,42,.28)}
.annotation-bar.show{display:flex}
.annotation-anchor{position:absolute;left:-11px;top:50%;width:12px;height:12px;margin-top:-6px;border-radius:50%;
  background:#2f7df6;box-shadow:0 0 0 3px rgba(47,125,246,.16)}
.annotation-bar.anchor-right .annotation-anchor{left:auto;right:-11px}
.annotation-bar.global .annotation-anchor{display:none}
.annotation-head,.annotation-heading,.annotation-actions{display:flex;align-items:center;gap:8px}
.annotation-head,.annotation-actions{justify-content:space-between}
.annotation-heading{font-size:13px;font-weight:650;color:#0f172a}
.annotation-icon{color:#2563eb;display:flex;align-items:center}
.annotation-context{display:none;width:100%;padding:7px 9px;border-radius:7px;background:#f1f5f9;
  color:#334155;font-size:12px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.annotation-context.show{display:block}
.annotation-bar.inspecting .annotation-context{padding:3px 1px;background:none;color:#0f172a;font-size:13px;font-weight:650;white-space:normal;overflow-wrap:anywhere}
.annotation-feature-details{display:none;max-height:min(43vh,400px);overflow:auto;flex-direction:column;border:1px solid var(--ui-line);border-radius:7px}
.annotation-feature-details.show{display:flex}
.annotation-feature-group-title{font-size:12px;font-weight:650;color:#334155;padding:8px 9px;background:#f8fafc}
.annotation-feature-row{display:grid;grid-template-columns:minmax(76px,35%) minmax(0,1fr);gap:8px;padding:6px 9px;font-size:12px;line-height:1.45}
.annotation-feature-row+.annotation-feature-row{border-top:1px solid var(--ui-line)}
.annotation-feature-key{color:#64748b;overflow-wrap:anywhere}
.annotation-feature-value{color:#0f172a;overflow-wrap:anywhere}
.annotation-feature-long{white-space:pre-wrap;word-break:break-word}
.annotation-bar.inspecting textarea{min-height:54px}
.identify-cluster-picker{width:min(390px,calc(100vw - 20px));max-height:min(75vh,630px);z-index:43}
.identify-cluster-search{width:100%;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;color:#0f172a;font:13px var(--font)}
.identify-cluster-search:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
.identify-cluster-groups{overflow-y:auto;min-height:0;flex:1;overscroll-behavior:contain}
.identify-cluster-group-label{display:flex;align-items:center;gap:8px;padding:9px 8px;background:#f8fafc;color:#334155;font-size:12px;font-weight:650;position:sticky;top:0;z-index:1}
.identify-cluster-swatch{display:inline-block;flex:none;width:12px;height:12px;border:1px solid rgba(15,23,42,.2);border-radius:50%}
.identify-cluster-item{display:flex;align-items:center;gap:9px;width:100%;min-height:34px;padding:7px 9px;text-align:left;border:0;border-bottom:1px solid #eef2f7;background:#fff;color:#0f172a;font:13px/1.4 var(--font);cursor:pointer}
.identify-cluster-item:hover,.identify-cluster-item:focus-visible{background:var(--ui-hover);outline-offset:-2px}
.identify-cluster-item-name{flex:1;min-width:0;overflow-wrap:anywhere}
.identify-cluster-summary{font-size:12px;color:#64748b}
.annotation-bar textarea{display:block;width:100%;min-height:78px;max-height:170px;resize:vertical;border:1px solid #cbd5e1;
  border-radius:8px;outline:0;background:#fff;color:#0f172a;font:12.5px/1.55 var(--font);padding:9px 10px}
.annotation-bar textarea:focus-visible{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.14)}
.annotation-bar textarea::placeholder{color:#64748b}
.annotation-shortcut{font-size:11px;color:#64748b}
.annotation-cancel,.annotation-submit{flex:none;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:5px}
.annotation-cancel{width:27px;height:27px;border-radius:7px}
.annotation-cancel{border:0;background:#f1f5f9;color:#64748b}
.annotation-cancel:hover{background:#e2e8f0;color:#334155}
.annotation-submit{min-height:32px;padding:0 10px;border:0;border-radius:7px;background:var(--ui-accent);color:#fff;font-size:12px;font-weight:600}
.annotation-submit:hover{background:var(--ui-accent-hover)}
.annotation-submit:disabled{background:#cbd5e1;color:#f8fafc;cursor:not-allowed}
.annotation-bar textarea.required{border-color:#ef4444}
.measurement-actions{position:fixed;top:106px;left:50%;transform:translateX(-50%);z-index:34;display:none;
  align-items:center;gap:6px;padding:6px;background:#fff;border:1px solid #cbd5e1;
  box-shadow:0 8px 25px rgba(15,23,42,.2);border-radius:10px;max-width:calc(100vw - 20px)}
.measurement-actions.show{display:flex}
.measurement-actions button{white-space:nowrap;border:0;border-radius:7px;background:#f1f5f9;color:#334155;
  cursor:pointer;font:500 12px/1.2 var(--font);padding:9px 10px}
.measurement-actions button:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
.measurement-actions button:disabled{opacity:.45;cursor:not-allowed}
.measurement-actions .measurement-finish{background:#2563eb;color:#fff}
#drawingActions{flex-wrap:wrap;justify-content:center;max-width:min(650px,calc(100vw - 20px))}
.drawing-edit-ops{display:none;align-items:center;gap:3px;padding-right:7px;border-right:1px solid #e2e8f0}
.drawing-edit-ops.show{display:flex}
.drawing-edit-ops button.active{background:#dbeafe;color:#1d4ed8}

.spatial-option{margin:4px 0 10px;padding:9px;border:1px solid var(--ui-line);border-radius:8px;background:rgba(255,255,255,.52)}
.spatial-option-label{font-size:10.5px;color:var(--ui-text-secondary);margin-bottom:7px}
.spatial-preset-row{display:flex;gap:5px;flex-wrap:wrap}
.spatial-preset{height:27px;padding:0 8px;border:1px solid var(--ui-line);border-radius:6px;background:#fff;color:var(--ui-text-secondary);
  font:500 10.5px/1 var(--font);cursor:pointer}
.spatial-preset:hover,.spatial-preset.active{border-color:var(--ui-accent);color:var(--ui-accent);background:rgba(37,99,235,.06)}
.spatial-custom-row{display:flex;align-items:center;gap:7px;margin-top:7px;color:var(--ui-text-secondary);font-size:10.5px}
.spatial-custom-row input.num{min-width:0;height:29px;background:#fff;color:var(--ui-text);border-color:var(--ui-line)}

/* ---------- Shared tooltips ---------- */
.viewer-tooltip{position:fixed;z-index:10050;display:none;max-width:260px;padding:6px 8px;border-radius:6px;
  background:rgba(15,23,42,.94);color:#fff;font-size:11px;line-height:1.35;box-shadow:0 6px 18px rgba(15,23,42,.2);
  pointer-events:none;white-space:normal;text-align:left}
.viewer-tooltip.show{display:block}
.viewer-tooltip[data-placement="top"]::after,.viewer-tooltip[data-placement="bottom"]::after{content:"";position:absolute;left:50%;
  width:0;height:0;border:5px solid transparent;transform:translateX(-50%)}
.viewer-tooltip[data-placement="top"]::after{top:100%;border-top-color:rgba(15,23,42,.94)}
.viewer-tooltip[data-placement="bottom"]::after{bottom:100%;border-bottom-color:rgba(15,23,42,.94)}

/* Session scene checkpoints, separate from the mutable live Viewer. */
.history-control{position:fixed;top:107px;right:10px;z-index:38}
.history-toggle{min-width:36px;height:36px;padding:0 6px;border:1px solid rgba(15,23,42,.12);border-radius:9px;
  background:var(--ui-surface-glass);color:var(--ui-text);font:600 11px var(--font);cursor:pointer;box-shadow:var(--ui-shadow-floating)}
.history-toggle:hover{background:var(--ui-surface)}
.history-popover{position:fixed;top:107px;right:54px;width:min(374px,calc(100vw - 74px));max-height:min(74vh,620px);
  display:none;overflow:hidden;background:var(--ui-surface);border:1px solid var(--ui-line);border-radius:12px;
  box-shadow:var(--ui-shadow-floating);color:var(--ui-text)}
.history-popover.open{display:block}
.history-heading{display:flex;align-items:center;justify-content:space-between;padding:12px;border-bottom:1px solid var(--ui-line);font-size:12px}
.history-heading button{border:0;background:transparent;color:var(--ui-text-secondary);font-size:20px;cursor:pointer}
.history-save-row{display:flex;gap:6px;padding:10px;border-bottom:1px solid var(--ui-line)}
.history-save-row input{min-width:0;flex:1;padding:7px;border-radius:7px;border:1px solid var(--ui-line);font:11px var(--font)}
.history-save-row button,.history-entry button,.history-preview-actions button{border:1px solid var(--ui-line);border-radius:7px;
  background:var(--ui-surface-secondary);color:var(--ui-text);padding:7px 10px;cursor:pointer;font:500 11px var(--font)}
.history-save-row button:hover,.history-entry button:hover,.history-preview-actions button:hover{border-color:var(--ui-accent)}
.history-list{overflow-y:auto;max-height:45vh}
.history-empty{color:var(--ui-text-secondary);padding:20px 10px;text-align:center;font-size:11px}
.history-entry{display:flex;align-items:center;gap:9px;padding:10px;border-bottom:1px solid var(--ui-line)}
.history-entry-number{font-size:11px;font-weight:700;color:var(--ui-text-secondary);width:25px;flex:none}
.history-entry-content{display:flex;flex:1;min-width:0;flex-direction:column;gap:4px}
.history-entry-content strong{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.history-entry-content span{font-size:10px;color:var(--ui-text-secondary)}
.history-status{font-size:10px;color:var(--ui-text-secondary);padding:8px 10px;min-height:14px}
.history-preview-overlay{position:fixed;inset:0;z-index:100;background:#fff;display:none;flex-direction:column}
.history-preview-overlay.open{display:flex}
.history-preview-header{min-height:52px;display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 16px;
  border-bottom:1px solid #e2e8f0;background:#fff;color:#0f172a}
.history-preview-header>div:first-child{display:flex;flex-direction:column;gap:5px;min-width:0}
.history-preview-header strong{font-size:12px}
.history-preview-header span{font-size:10px;color:#64748b}
.history-preview-actions{display:flex;gap:7px;flex-wrap:wrap}
#historyPreviewFork{background:#2563eb;color:#fff;border-color:#2563eb}
#historyPreviewFrame{display:block;flex:1;width:100%;border:0;background:#eef2f7}
/* A preview iframe is read-only: no tool, map layer editor, annotation, or
   websocket can interfere with the live browser session. Navigation remains. */
body.history-readonly .topbar,body.history-readonly .tool-drawer,body.history-readonly .history-control,
body.history-readonly .layer-control,body.history-readonly .scene-mode-control,body.history-readonly .annotation-bar,
body.history-readonly .measurement-actions,body.history-readonly .coordbar{display:none!important}
@media(max-width:640px){.history-control{top:107px;right:8px}.history-popover{top:116px;right:8px;width:calc(100vw - 16px)}
.history-preview-header{align-items:flex-start;flex-direction:column}.history-preview-overlay{min-height:100vh}}

.layer-control{--layer-accent:var(--ui-accent);position:fixed;top:62px;right:10px;z-index:36}
.layer-toggle{width:36px;height:36px;padding:0;border:1px solid rgba(15,23,42,.12);border-radius:9px;
  background:var(--ui-surface-glass);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
  box-shadow:var(--ui-shadow);color:var(--ui-text-secondary);cursor:pointer}
.layer-toggle .ui-icon{width:18px;height:18px;stroke-width:1.65}
.layer-toggle:hover{color:var(--layer-accent);border-color:var(--ui-accent-line);background:var(--ui-surface)}
.layer-toggle.active{color:var(--layer-accent);border-color:var(--ui-accent-line);background:var(--ui-accent-soft);
  box-shadow:0 0 0 3px rgba(37,99,235,.08),var(--ui-shadow)}
.layer-popover{position:fixed;top:62px;right:54px;width:min(392px,calc(100vw - 74px));max-height:min(74vh,660px);display:none;
  overflow:hidden;border:1px solid rgba(15,23,42,.12);border-radius:var(--ui-radius);background:var(--ui-surface-glass);color:var(--ui-text);
  backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);box-shadow:var(--ui-shadow-floating)}
.layer-popover.open{display:block}
.layer-popover-head{display:flex;align-items:center;justify-content:space-between;min-height:48px;padding:0 9px 0 11px;
  border-bottom:1px solid #e8edf3;font-size:13px;font-weight:700}
.layer-popover-title{display:flex;align-items:center;gap:8px;min-width:0}
.layer-popover-title-icon{width:28px;height:28px;display:grid;place-items:center;border-radius:8px;background:var(--ui-accent-soft);color:var(--layer-accent)}
.layer-popover-title-icon .ui-icon{width:16px;height:16px}
.layer-count{min-width:20px;height:20px;padding:0 6px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;
  background:var(--ui-hover);color:var(--ui-text-muted);font-size:10px;font-weight:600}
.layer-popover-actions{display:flex;align-items:center;gap:2px}
.layer-popover-actions .ui-btn{color:var(--ui-text-muted)}
.layer-popover-actions .ui-btn:hover{color:var(--ui-text);background:var(--ui-hover)}
.layer-tree{max-height:calc(min(74vh,660px) - 49px);overflow:auto;padding:7px}
.layer-tree-row{display:grid;grid-template-columns:18px minmax(0,1fr) auto;align-items:center;gap:9px;padding:7px 6px;
  min-height:44px;border-radius:8px;cursor:default}
.layer-tree-row:hover{background:var(--ui-surface-subtle)}
.layer-tree-row input[type="checkbox"]{appearance:none;width:17px;height:17px;margin:0;border:1.5px solid #cbd5e1;border-radius:4px;background:#fff;
  display:grid;place-items:center;cursor:pointer;transition:border-color .12s,background .12s}
.layer-tree-row input[type="checkbox"]::after{content:"";width:8px;height:4px;border-left:2px solid #fff;border-bottom:2px solid #fff;
  transform:rotate(-45deg) scale(0);margin-top:-1px;transition:transform .1s}
.layer-tree-row input[type="checkbox"]:checked{border-color:var(--layer-accent);background:var(--layer-accent)}
.layer-tree-row input[type="checkbox"]:checked::after{transform:rotate(-45deg) scale(1)}
.layer-tree-main{min-width:0}
 .layer-tree-actions{display:flex;align-items:center;gap:4px}
.layer-edit-geometry{height:26px;padding:0 7px;border:1px solid var(--ui-accent-line);border-radius:7px;background:var(--ui-accent-soft);
  color:var(--ui-accent);font:500 10px/1 var(--font);cursor:pointer}
.layer-edit-geometry:hover{background:#dbeafe}
.layer-tree-name{display:block;font-size:11.5px;font-weight:600;color:#1e293b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.layer-tree-type{display:block;font-size:9.5px;color:#94a3b8;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.layer-tree-entry{border-bottom:1px solid #eef2f6}
.layer-tree-entry:last-child{border-bottom:0}
.layer-scroll{max-height:calc(min(66vh,560px) - 49px);overflow:auto;padding:5px 8px}
.layer-scroll .layers{max-height:none;padding:0}
.layer-scroll h3{font-size:11px;color:var(--ui-text-muted);margin:8px 4px}
#defaultLayerTree details{margin-left:8px}
#defaultLayerTree summary{padding:5px;cursor:pointer;font-size:12px}
#defaultLayerTree .layer-tree-row{display:flex;cursor:pointer;margin:0 4px}
#defaultLayerStatus:not(:empty){font-size:11px;color:var(--ui-text-muted);padding:4px}

.layer-adjust{width:28px!important;height:28px!important;min-width:28px!important;padding:0!important;border-radius:7px!important;color:var(--ui-text-muted)!important}
.layer-adjust .ui-icon{width:14px;height:14px}
.layer-adjust:hover{background:var(--ui-surface-subtle)!important;border-color:var(--ui-line-strong)!important;color:var(--ui-text)!important}
.layer-adjust.active{background:var(--ui-accent-soft)!important;border-color:var(--ui-accent-line)!important;color:var(--layer-accent)!important}
.layer-style-editor{display:none;margin:0 5px 9px;padding:0 10px 10px;border:1px solid #e4eaf1;border-radius:10px;background:#fbfcfe}
.layer-style-editor.open{display:block}
.layer-style-section{padding-top:9px}
.layer-style-section+.layer-style-section{margin-top:8px;border-top:1px solid #edf1f5}
.layer-style-section-title{margin-bottom:3px;font-size:9.5px;font-weight:700;color:#94a3b8;letter-spacing:.02em}
.layer-style-grid{display:flex;flex-direction:column}
.layer-style-field{display:grid;grid-template-columns:minmax(88px,1fr) minmax(150px,1.45fr);align-items:center;gap:10px;min-height:38px}
.layer-style-field+.layer-style-field{border-top:1px solid #f1f4f7}
.layer-style-field>label{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;color:#475569}
.layer-style-field input[type="number"]{width:100%;height:29px;padding:4px 7px;border:1px solid #dbe3ec;border-radius:6px;background:#fff;color:#0f172a;font:10.5px/1 var(--font);box-sizing:border-box}
.layer-color-control{display:grid;grid-template-columns:38px minmax(0,1fr);align-items:center;gap:7px}
.layer-color-control input[type="color"]{width:38px;height:28px;padding:2px;border:1px solid #dbe3ec;border-radius:6px;background:#fff}
.layer-color-control code{font:10px/1 var(--font);color:#64748b;white-space:nowrap}
.layer-gradient-control{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:5px;width:100%}
.layer-gradient-stop{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0}
.layer-gradient-stop input[type="color"]{width:100%;min-width:26px;height:28px;padding:2px;border:1px solid #dbe3ec;border-radius:6px;background:#fff;cursor:pointer}
.layer-gradient-stop span{font:9px/1 var(--font);color:#94a3b8}
.layer-range-control{display:grid;grid-template-columns:minmax(0,1fr) 58px;align-items:center;gap:8px}
.layer-range-control input[type="range"]{width:100%;margin:0;accent-color:var(--layer-accent)}
.layer-range-number{height:28px!important;padding:3px 5px!important;text-align:right}
.layer-style-value{margin-left:auto;color:#64748b;font-size:9.5px;font-variant-numeric:tabular-nums}
.checkbox-field{min-height:34px}
.layer-switch{justify-self:end;position:relative;width:32px;height:18px;cursor:pointer}
.layer-switch input{position:absolute;opacity:0;pointer-events:none}
.layer-switch span{position:absolute;inset:0;border-radius:999px;background:#cbd5e1;transition:background .15s}
.layer-switch span::after{content:"";position:absolute;left:2px;top:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(15,23,42,.24);transition:transform .15s}
.layer-switch input:checked+span{background:var(--layer-accent)}
.layer-switch input:checked+span::after{transform:translateX(14px)}
.layer-style-empty{font-size:10px;color:#64748b;padding:4px 0}
.tool-drawer .btn{background:var(--ui-surface);border-color:var(--ui-line);color:#334155}
.tool-drawer .btn:hover{background:var(--ui-surface-subtle);border-color:var(--ui-line-strong);color:var(--ui-text)}
.tool-drawer .btn.primary{background:var(--ui-accent);border-color:var(--ui-accent);color:#fff}
.tool-drawer input,.tool-drawer select{background:var(--ui-surface)!important;border-color:var(--ui-line)!important;color:var(--ui-text)!important}

.scene-mode-control{position:fixed;right:10px;bottom:10px;z-index:35;display:flex;align-items:center;gap:2px;padding:3px;
  border:1px solid rgba(15,23,42,.12);border-radius:10px;background:var(--ui-surface-glass);
  backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);box-shadow:var(--ui-shadow)}
.scene-mode-btn{width:38px;height:28px;min-height:28px;padding:0;border:0;border-radius:7px;background:transparent;
  color:var(--ui-text-muted);font-size:10.5px;font-weight:700;cursor:pointer}
.scene-mode-btn:hover{background:var(--ui-hover);color:var(--ui-text)}
.scene-mode-btn.active{background:var(--ui-accent);color:#fff}
.scene-mode-btn:disabled{opacity:.55;cursor:wait}

.brand,.pill,.panel,.toggle{display:none!important}
#auth{top:60px;right:10px;width:min(320px,calc(100vw - 20px))}
.coordbar{left:10px;bottom:30px;padding:5px 9px;font-size:10px}
.shot{right:10px;bottom:54px;width:min(300px,calc(100vw - 20px))}
.layers{max-height:260px}
.result{max-height:180px;overflow-y:auto}

@media (max-width:680px){
  .topbar{gap:5px;padding-left:6px}
  .top-brand-name{display:none}
  .top-brand{padding-right:5px}
  .top-status{max-width:62px;overflow:hidden;text-overflow:ellipsis}
  .tool-btn{width:30px;padding:0;justify-content:center}
  .tool-btn .ui-btn-label,.tool-btn .tool-caret-icon{display:none}
  .tool-drawer{width:min(280px,calc(100vw - 20px));max-height:min(54vh,420px)}
  .tool-drawer.select-mode{width:220px}
  .compact-fields{grid-template-columns:1fr}
  .coordbar{max-width:calc(100vw - 20px)}
  .interaction-hint{top:58px;max-width:calc(100vw - 76px);font-size:10.5px}
  .layer-control{top:62px;right:8px}
  .layer-popover{top:116px;right:8px;width:calc(100vw - 16px);max-height:min(66vh,560px)}
  .layer-style-field{grid-template-columns:minmax(82px,.9fr) minmax(132px,1.35fr)}
}
`
