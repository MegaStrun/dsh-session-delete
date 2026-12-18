/**
 * dsh-session-delete —— 浏览器半侧（客户端插件 bundle）。
 *
 * 手写 ModuleLoader bundle（与 dsh-balance-today 同一套写法）：外壳注册 factory，
 * 首次物化时执行。只 require 平台种子表里的 react，不依赖宿主 UI 包。
 *
 * 界面：
 *  1. 会话行「...」菜单末尾一行「删除对话」（红色垃圾桶图标）；
 *  2. 点击后经由 shell.overlay 弹出确认对话框（不可恢复警示 + 会话标题），
 *     确认后 POST 宿主端点执行删除，失败原因就地展示。
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    // 自己声明 exports/module：依赖环境注入会让 Node 把它误判成 CJS。
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    /** 与宿主 lib/index.js 的 ROUTE_PATH 一致。 */
    const ENDPOINT = '/plugins/dsh-session-delete/delete'

    const CSS = `
.sd-menu-row{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 10px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:30px;cursor:pointer;text-align:left;white-space:nowrap;box-sizing:border-box}
.sd-menu-row:hover,.sd-menu-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-state-error-primary);outline:none}
.sd-menu-row svg{flex:none}
.sd-backdrop{position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}
.sd-modal{width:min(400px,100%);box-sizing:border-box;padding:18px 20px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));box-shadow:0 18px 50px rgba(0,0,0,.28);color:var(--dsw-alias-label-primary);font-size:12.5px;text-align:left}
.sd-title{display:flex;align-items:center;gap:8px;font-size:14px;font-weight:600}
.sd-title svg{color:var(--dsw-alias-state-error-primary)}
.sd-desc{margin-top:8px;line-height:19px;color:var(--dsw-alias-label-secondary)}
.sd-name{color:var(--dsw-alias-label-primary);font-weight:600;word-break:break-all}
.sd-note{margin-top:8px;font-size:11.5px;line-height:17px;color:var(--dsw-alias-state-warn-primary)}
.sd-error{margin-top:10px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:17px;word-break:break-all}
.sd-busy{margin-top:10px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.sd-foot{display:flex;justify-content:flex-end;gap:8px;margin-top:16px}
.sd-btn{height:30px;padding:0 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;cursor:pointer}
.sd-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.sd-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.sd-btn:disabled{opacity:.55;cursor:default}
.sd-btn.danger{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.sd-btn.danger:hover:not(:disabled){background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1))}
`

    /** 垃圾桶图标（原创绘制）。 */
    function TrashIcon({ size = 14 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
        h('path', { d: 'M6.6 1.8h2.8M3.4 4.2h9.2', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
        h('path', { d: 'M4.2 4.2l.5 8.6a1.4 1.4 0 0 0 1.4 1.3h3.8a1.4 1.4 0 0 0 1.4-1.3l.5-8.6', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('path', { d: 'M6.5 7v4.4M9.5 7v4.4', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }))
    }

    // ── 待删除请求的迷你 store（菜单行 → 弹层） ──────────────────────────

    const requestSubscribers = new Set()
    let pendingRequest = null

    function setPendingRequest(next) {
      pendingRequest = next
      for (const notify of requestSubscribers) notify(next)
    }

    // ── 菜单行 ────────────────────────────────────────────────────────────

    /**
     * 「...」菜单里的「删除对话」行。
     * @param props - 槽位注入 { sessionId, displayTitle }；框架自动补 useMenuOpenState。
     */
    function DeleteMenuItem(props) {
      const sessionId = props?.sessionId
      const displayTitle = typeof props?.displayTitle === 'string' ? props.displayTitle : ''
      const closeMenu = () => {
        // 槽位声明的 menuOpenState 钩子：拿 [open, setOpen] 关掉菜单；拿不到就算了。
        try {
          const state = typeof props?.useMenuOpenState === 'function' ? props.useMenuOpenState() : undefined
          if (Array.isArray(state) && typeof state[1] === 'function') state[1](false)
        } catch { /* 菜单由指针离开自行关闭 */ }
      }
      return h('button', {
        type: 'button',
        className: 'sd-menu-row',
        onClick: (event) => {
          event.stopPropagation()
          closeMenu()
          setPendingRequest({ sessionId, displayTitle })
        },
      },
      h(TrashIcon),
      h('span', null, '删除对话'))
    }

    // ── 确认弹层（shell.overlay 条目） ────────────────────────────────────

    /** shell.overlay 条目：没有待删除请求时渲染 null。 */
    function DeleteConfirmOverlay() {
      const [request, setRequest] = useState(pendingRequest)
      useEffect(() => {
        requestSubscribers.add(setRequest)
        return () => requestSubscribers.delete(setRequest)
      }, [])
      if (request === null) return null
      return h(DeleteDialog, { key: request.sessionId, request, onClose: () => setPendingRequest(null) })
    }

    /** 单次删除确认对话框：Escape/遮罩关闭、焦点圈定、就地报错。 */
    function DeleteDialog({ request, onClose }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [done, setDone] = useState(null)
      const cardRef = useRef(null)
      const confirmRef = useRef(null)

      useEffect(() => {
        confirmRef.current?.focus()
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !busy) {
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab') return
          // 简易焦点圈定：Tab 在对话框内的可聚焦元素间循环。
          const card = cardRef.current
          if (card === null) return
          const focusable = card.querySelectorAll('button:not(:disabled)')
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [busy, onClose])

      async function confirm() {
        setBusy(true)
        setError(null)
        try {
          const response = await fetch(ENDPOINT, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: request.sessionId }),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok !== true) {
            throw new Error(payload?.message ?? `删除失败（HTTP ${response.status}）`)
          }
          if (payload?.deferred === true) {
            // 打开过的会话：已立即移除，磁盘数据登记待删，下次重启自动清除。
            setDone('已从列表移除；其磁盘数据将在下次重启 DeepSeek Harness 时自动清除')
            setTimeout(() => setPendingRequest(null), 1600)
          } else {
            setPendingRequest(null)
          }
        } catch (reason) {
          setBusy(false)
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      }

      const name = request.displayTitle === '' ? request.sessionId : request.displayTitle

      return h('div', {
        className: 'sd-backdrop',
        onMouseDown: (event) => {
          if (!busy && event.target === event.currentTarget) onClose()
        },
      },
      h('div', { className: 'sd-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '删除对话', ref: cardRef },
        h('div', { className: 'sd-title' }, h(TrashIcon, { size: 16 }), '删除对话'),
        h('div', { className: 'sd-desc' },
          '即将永久删除 ', h('span', { className: 'sd-name' }, name), ' 的完整本地记录，包括对话日志与缓存。'),
        h('div', { className: 'sd-note' }, '此操作不可恢复，也不会进入回收站。运行中的对话请先停止；已打开过的对话会立即从列表移除，其磁盘数据将在下次重启时自动清除。'),
        busy ? h('div', { className: 'sd-busy', role: 'status' }, '正在删除…') : null,
        done !== null ? h('div', { className: 'sd-busy', role: 'status' }, done) : null,
        error !== null ? h('div', { className: 'sd-error', role: 'alert' }, error) : null,
        h('div', { className: 'sd-foot' },
          h('button', { type: 'button', className: 'sd-btn', disabled: busy || done !== null, onClick: onClose }, done !== null ? '关闭' : '取消'),
          h('button', { type: 'button', className: 'sd-btn danger', ref: confirmRef, disabled: busy || done !== null, onClick: () => { void confirm() } }, '删除'))))
    }

    const inject = ['slots']

    /**
     * 注册菜单行与确认弹层。
     * @param ctx - 客户端插件上下文。
     */
    function apply(ctx) {
      const style = document.createElement('style')
      style.setAttribute('data-plugin', 'dsh-session-delete')
      style.textContent = CSS
      document.head.appendChild(style)
      ctx.effect(() => () => style.remove(), 'session-delete: styles')
      ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
        name: 'sidebar.workspaces.session.menu.item',
        id: 'delete',
        order: 500,
        label: '删除对话',
      }, DeleteMenuItem))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'session-delete-confirm',
        order: 50,
        label: '删除对话确认',
      }, DeleteConfirmOverlay))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
