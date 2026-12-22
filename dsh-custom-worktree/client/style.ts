export const css = `
.dwt{--paper:var(--dsw-alias-bg-layer-1);--ink:var(--dsw-alias-label-primary);--dim:var(--dsw-alias-label-secondary);--line:var(--dsw-alias-border-l1);--tint:var(--dsw-alias-bg-layer-2);--brand:var(--dsw-alias-brand-primary);--active:color-mix(in srgb,var(--brand) 13%,var(--paper));--danger:var(--dsw-alias-state-error-primary);color:var(--ink);font:13px/1.5 system-ui,sans-serif}
.dwt,.dwt *{box-sizing:border-box}
.dwt :is(button,select,input,summary){font:inherit;color:inherit;padding:6px 9px;background:transparent;border:0;border-radius:8px;cursor:pointer}
.dwt :is(button,select,input,summary):focus-visible{outline:2px solid var(--brand);outline-offset:-2px}
.dwt :is(button,select,input):disabled{opacity:.5;cursor:default}
.dwt :is(button:hover:enabled,summary:hover){background:var(--tint)}
.dwt :is(button.primary,button[aria-pressed=true]){background:var(--active);color:var(--ink);font-weight:600}
.dwt button.primary{border:1px solid var(--brand)}
.dwt button.danger,.dwt.sheet [role=alert]{color:var(--danger)}
.dwt.sheet .warn{color:var(--dsw-alias-state-warn-primary)}
.dwt.sheet output{display:block;margin:5px 0}
.dwt.trigger,.dwt :is(label,header,button,.actions){display:flex;align-items:center;gap:6px;min-width:0}
.dwt .clip{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dwt.trigger :is(label,button){cursor:pointer;white-space:nowrap;padding:3px 4px}
.dwt.trigger button{max-width:min(168px,22vw)}
.dwt.trigger[data-narrow=true],.dwt.trigger[data-narrow=true] :is(label,button){font-size:12px;gap:3px;padding:1px}
.dwt.trigger[data-narrow=true] button{max-width:65px}
.dwt.trigger svg{flex-shrink:0}
.dwt input[type=checkbox]{appearance:auto;width:15px;height:15px;margin:0;padding:0;accent-color:var(--brand)}
.dwt.sheet{position:fixed;pointer-events:auto;z-index:250;max-width:none;margin:0;padding:0 14px 14px;background:var(--paper);border:1px solid var(--line);border-radius:16px;box-shadow:0 12px 42px color-mix(in srgb,var(--ink) 12%,transparent);overflow:auto;overscroll-behavior:contain;overflow-wrap:anywhere}
[data-conversation-content][data-conversation-variant=main]:has(.dwt-dock > .dwt.sheet[data-layout=drawer]){padding-right:350px}
.dwt.sheet[data-layout=drawer]{position:absolute;inset:12px 10px 12px auto;width:330px;height:calc(100% - 24px);max-height:none}
.dwt.sheet[data-layout=picker]{inset:auto 0 8px;margin:auto;padding:0 10px 10px;width:min(440px,calc(100vw - 16px));max-height:calc(100dvh - 24px)}
.dwt.sheet::backdrop{background:color-mix(in srgb,var(--ink) 12%,transparent)}
.dwt.sheet header{position:sticky;top:0;padding:9px 0 5px;background:var(--paper);z-index:1}
.dwt.sheet header b{font-size:15px;flex-shrink:0}
.dwt.sheet header button{flex-shrink:0}
.dwt.sheet header small{margin-right:auto}
.dwt.sheet [data-wt=close]{font-size:19px;padding:2px 10px}
.dwt.sheet :is(.group,small,p,code){color:var(--dim);font-size:12px}
.dwt.sheet .group{margin:10px 5px 6px}
.dwt.sheet :is(p,code){display:block;margin:5px 0}
.dwt.sheet .rows{max-height:32dvh;overflow:auto}
.dwt.sheet [data-wt=row]{justify-content:space-between;width:100%;min-height:37px;text-align:left}
.dwt.sheet [data-wt=row] small{flex-shrink:0;max-width:50%;text-align:right;font-weight:400}
.dwt.sheet .actions{justify-content:flex-end;flex-wrap:wrap;margin-top:8px}
.dwt.sheet .note{padding:10px 12px;margin-top:8px;border:1px solid var(--line);border-radius:12px}
.dwt.sheet progress{display:block;width:100%;height:3px;accent-color:var(--brand)}
.dwt.sheet :is(input,select,option){appearance:auto;color:var(--ink);background:var(--tint);min-width:0;max-width:100%}
.dwt.sheet :is(input,select){flex:1}
.dwt.sheet input{width:100%;cursor:text}
.dwt.sheet label{margin:6px 0}
.dwt.sheet fieldset{border:none;min-width:0;margin:0;padding:0 6px}
.dwt.sheet details{margin-top:10px}
.dwt.sheet[data-layout=picker] :is(button,select,input){min-height:42px}
`;
