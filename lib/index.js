/**
 * dsh-session-delete —— 「删除对话」插件的宿主半侧。
 *
 * 职责：
 *  1. 提供唯一的删除实现 deleteSessionRecord(ctx, sessionId)：
 *     - 会话必须存在（sessionPersistence.stat）；
 *     - 正在运行中的一律拒绝（请先停止）；
 *     - 从工作区登记除名（workspace entity.detachSession），并清理归档/置顶集合；
 *     - 删除投影缓存 $DSH_HOME/storages/session_projcache/sessions/<id>.json；
 *     - 删除会话日志目录 $DSH_HOME/sessions/<项目目录>/<sessionId>/；
 *     - 广播 api-session/removed(sessionId)，已连接的浏览器端立即把该行从
 *       「未分组」等会话列表移除；
 *     - 冷会话一次删净；本次运行中打开过的会话（Agent/Session 仍在内存、
 *       持有日志写句柄）登记进待删清单，随下次启动自动物理清除；
 *  2. 注册 POST /plugins/dsh-session-delete/delete 端点给浏览器半侧调用。
 *
 * 设计说明：
 *  - DSH 的 sessionPersistence 是 append-only 的（没有删除 API），因此物理删除
 *    只能落在文件系统层；工作区除名走官方 registry 实体方法，宿主会立即发出
 *    工作区变更事件，侧边栏实时刷新，无需重启。
 *  - 会话列表（含「未分组」）由浏览器端的 sessions store 维护：初始来自
 *    session.list（宿主每次实时扫描持久化目录，删除后的会话不会再返回），
 *    之后仅靠 api-session/added / api-session/removed 增量更新。宿主只在
 *    内存 Session dispose 时自然发出 removed，而本插件删除的是冷会话，
 *    因此删除成功后必须代为发布 api-session/removed，行才会立即消失；
 *    否则要等到重启（重新 session.list）后才不见。
 *  - 打开过的会话无法当场物理删除：Agent 由 session-controller 创建并独占
 *    AgentHandle（disposer 是创建者的能力，插件无法代为释放），会话在内存
 *    保留到重启，且始终持有日志文件的写句柄（Windows 上删除会因句柄占用
 *    直接失败）。插件对此采取「立即移除 + 延迟清除」：登记进
 *    storages/dsh-session-delete/pending-deletions.json，apply() 启动时
 *    句柄已全部释放，一次性删净；监听 session/disposed，内存会话一旦被
 *    销毁（如 session-controller 行重载）也立即补删。
 *  - 删除是不可逆操作且属于用户权限行为，只通过 UI 暴露，不注册模型工具。
 *  - 用量/费用总账（cost-meter）是聚合数据，不含对话内容，刻意不动。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'session-delete'

/** 需要 webServer（端点）与三个会话/工作区服务。 */
export const inject = ['webServer', 'sessions', 'sessionPersistence', 'workspaceRegistry']

/** 浏览器半侧调用的端点路径（与 lib/client.js 保持一致）。 */
export const ROUTE_PATH = '/plugins/dsh-session-delete/delete'

/** 会话 id 形状（session-<uuid> 或裸 uuid）；先于任何文件系统操作校验，杜绝路径注入。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/

/** 请求体上限。 */
const MAX_BODY_BYTES = 64 * 1024

/** 删除请求的业务错误：code 决定 HTTP 状态码。 */
export class SessionDeleteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// ── 纯函数（可离线自检） ────────────────────────────────────────────────────

/** $DSH_HOME（桌面端一定设置了；缺失时退回 ~/.dsh）。 */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return path.join(os.homedir(), '.dsh')
}

/** 会话日志根目录。 */
export function sessionsRoot(home = dshHome()) {
  return path.join(home, 'sessions')
}

/** 某会话的投影缓存文件。 */
export function projectionCacheFile(sessionId, home = dshHome()) {
  return path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

/**
 * 扫描会话根目录，找到属于该会话 id 的日志目录（按布局 sessions/<项目>/<id>/）。
 * @returns 目录绝对路径数组；没有找到时为空数组。
 */
export function findSessionDirs(sessionId, home = dshHome()) {
  const root = sessionsRoot(home)
  let projects
  try {
    projects = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const dirs = []
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(root, entry.name, sessionId)
    try {
      if (fs.statSync(candidate).isDirectory()) dirs.push(candidate)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  return dirs
}

/**
 * 供路由使用的校验：非法 id 直接抛 SessionDeleteError('invalid-id')。
 * @param {unknown} sessionId
 */
export function requireSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new SessionDeleteError('invalid-id', '会话 id 不合法')
  }
  return sessionId
}

// ── 待删清单（重启后物理清除） ────────────────────────────────────────────

/** 待删清单文件路径。 */
export function pendingDeletionsFile(home = dshHome()) {
  return path.join(home, 'storages', 'dsh-session-delete', 'pending-deletions.json')
}

/** 进程内清单缓存；首次读取时从磁盘装载并过滤非法 id。 */
let pendingCache = null

function loadPending(home = dshHome()) {
  if (pendingCache !== null) return pendingCache
  const set = new Set()
  try {
    const parsed = JSON.parse(fs.readFileSync(pendingDeletionsFile(home), 'utf8'))
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const id = typeof entry === 'string' ? entry : entry?.sessionId
        if (typeof id === 'string' && SESSION_ID_PATTERN.test(id)) set.add(id)
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.warn(`[dsh-session-delete] 读取待删清单失败：${error?.message ?? error}`)
    }
  }
  pendingCache = set
  return set
}

function savePending(set, home = dshHome()) {
  pendingCache = set
  try {
    fs.mkdirSync(path.dirname(pendingDeletionsFile(home)), { recursive: true })
    fs.writeFileSync(pendingDeletionsFile(home), `${JSON.stringify([...set], null, 2)}\n`, 'utf8')
  } catch (error) {
    console.warn(`[dsh-session-delete] 写入待删清单失败：${error?.message ?? error}`)
  }
}

/** 登记一个待删会话（幂等）。 */
export function addPendingDeletion(sessionId, home = dshHome()) {
  const set = loadPending(home)
  if (set.has(sessionId)) return false
  set.add(sessionId)
  savePending(set, home)
  return true
}

/** 从待删清单移除一个已清完的会话。 */
export function removePendingDeletion(sessionId, home = dshHome()) {
  const set = loadPending(home)
  if (!set.has(sessionId)) return false
  set.delete(sessionId)
  savePending(set, home)
  return true
}

/**
 * 物理清除一个会话：日志目录 + 投影缓存。
 * @returns 是否全部成功（没有剩余痕迹也算成功）。
 */
export function purgePendingSession(sessionId, home = dshHome()) {
  try {
    for (const dir of findSessionDirs(sessionId, home)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    const cacheFile = projectionCacheFile(sessionId, home)
    if (fs.existsSync(cacheFile)) fs.rmSync(cacheFile, { force: true })
    return true
  } catch (error) {
    console.warn(`[dsh-session-delete] 清除待删会话 ${sessionId} 失败，保留清单下次重试：${error?.message ?? error}`)
    return false
  }
}

/**
 * 清空待删清单：仅供启动时调用——此刻上一轮的所有写句柄都已释放，
 * 是唯一能保证物理删除成功的时机。失败的条目保留在清单里下次再试。
 */
export function processPendingDeletions(home = dshHome()) {
  const set = loadPending(home)
  if (set.size === 0) return
  for (const id of [...set]) {
    if (purgePendingSession(id, home)) {
      set.delete(id)
      console.log(`[dsh-session-delete] 已清除上轮待删会话 ${id}`)
    }
  }
  savePending(set, home)
}

// ── 唯一删除实现 ──────────────────────────────────────────────────────────

/**
 * 永久删除一个会话的全部本地记录。
 *
 * 冷会话一次删净；本次运行中打开过的会话立即完成除名/缓存清理并从列表
 * 移除（deferred: true），日志目录登记进待删清单，随下次启动自动物理清除
 * ——那时它的写句柄已随进程退出释放，删除必然成功。
 *
 * @param ctx - 宿主上下文（sessions / sessionPersistence / workspaceRegistry 已注入）。
 * @param sessionId - 目标会话 id。
 * @returns 删除摘要 { sessionId, workspaces, logDirs, projectionCache, deferred }。
 */
export async function deleteSessionRecord(ctx, sessionId) {
  requireSessionId(sessionId)

  // 1) 必须是已知的持久化会话。
  let snapshot
  try {
    snapshot = await ctx.sessionPersistence.stat(sessionId)
  } catch (error) {
    throw new SessionDeleteError('stat-failed', `读取会话信息失败：${error?.message ?? error}`)
  }
  const dirs = findSessionDirs(sessionId)
  if (snapshot === undefined && dirs.length === 0) {
    throw new SessionDeleteError('not-found', `会话 ${sessionId} 不存在（可能已被删除）`)
  }

  // 2) 正在运行中的一律拒绝：数据正在写入，删除语义不成立。
  //    （DSH 的 Agent 由 session-controller 独占 AgentHandle，插件无法代为
  //    停止/释放；停止运行的入口在对话界面的停止按钮。）
  const agents = ctx.get('agents')
  const liveAgent = agents?.get(sessionId)
  if (liveAgent !== undefined && liveAgent.status === 'running') {
    throw new SessionDeleteError('active', '该对话正在运行中，请先停止运行后再删除')
  }
  // 打开过（内存中仍有 Session/Agent）：走「立即移除 + 延迟物理清除」。
  const attached = ctx.sessions?.get(sessionId) !== undefined || liveAgent !== undefined

  // 3) 工作区除名 + 归档/置顶集合清理（attach 态同样可用）。detach 走
  //    registry 实体方法，宿主会立即发出工作区变更事件，侧边栏实时移除该行。
  const removedFrom = []
  try {
    for (const workspace of ctx.workspaceRegistry.list()) {
      const accounted = Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)
      if (accounted && typeof workspace.detachSession === 'function') {
        await workspace.detachSession(sessionId)
        removedFrom.push(workspace.title || workspace.path)
      }
    }
    // 幂等：不在集合里时是 no-op。
    await ctx.workspaceRegistry.unarchiveSession(sessionId)
    await ctx.workspaceRegistry.unpinSession(sessionId)
  } catch (error) {
    throw new SessionDeleteError('accounting-failed', `工作区除名失败：${error?.message ?? error}`)
  }

  // 4) 删除投影缓存（存在才删；attach 态失败也不致命，启动时随清单补删）。
  let projectionCache = false
  const cacheFile = projectionCacheFile(sessionId)
  try {
    if (fs.existsSync(cacheFile)) {
      fs.rmSync(cacheFile, { force: true })
      projectionCache = true
    }
  } catch (error) {
    console.warn(`[dsh-session-delete] 删除投影缓存失败（重启后随清单补删）：${error?.message ?? error}`)
  }

  // 5) 删除会话日志目录（持久化对话本体）。attach 态的会话持有写句柄，
  //    删除多半失败——失败不报错，登记进待删清单，下次启动物理清除；
  //    届时句柄已随进程退出释放，删除必然成功。
  let logDeleted = false
  try {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
    logDeleted = true
  } catch (error) {
    console.warn(`[dsh-session-delete] 删除会话日志失败（已登记，重启后自动清除）：${error?.message ?? error}`)
  }
  let deferred = false
  if (!logDeleted) {
    addPendingDeletion(sessionId)
    deferred = true
  } else if (attached) {
    // attach 但日志居然删干净了（句柄已释放的特殊情形）：顺手清掉旧登记。
    removePendingDeletion(sessionId)
  }

  // 6) 广播移除：让已连接的浏览器端立即从「未分组」等会话列表删掉这一行。
  //    与 session-controller 在内存 Session dispose 时的发布完全同构
  //    （事件按名字全局转发，ctx.emit 从本插件上下文冒泡到根）。
  //    发布失败不影响删除本身——重连/重启后 session.list 重新扫描，行为仍一致。
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch { /* 事件无监听者或序列化异常都不应让已完成的删除报错 */ }

  return {
    sessionId,
    workspaces: removedFrom,
    logDirs: logDeleted ? dirs : [],
    projectionCache,
    deferred,
  }
}

// ── 端点 ──────────────────────────────────────────────────────────────────

/** 读取请求体（带大小上限）。 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new SessionDeleteError('body-too-large', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 业务错误码 → HTTP 状态码。 */
function statusOf(code) {
  if (code === 'invalid-id' || code === 'body-too-large') return 400
  if (code === 'not-found') return 404
  if (code === 'active') return 409
  return 500
}

// ── 插件入口 ──────────────────────────────────────────────────────────────

/**
 * 插件入口：启动清场 + 注册删除端点。
 * @param ctx - 宿主上下文（webServer / sessions / sessionPersistence / workspaceRegistry 已注入）。
 */
export function apply(ctx) {
  // 启动清场：上一轮登记的待删会话此刻没有任何句柄占用，物理删除一次成功。
  processPendingDeletions()

  // 内存中的会话一旦被销毁（如 session-controller 行重载），立即补删登记中的会话。
  ctx.effect(() => {
    const dispose = ctx.on('session/disposed', (session) => {
      const id = session?.id
      if (typeof id === 'string' && loadPending().has(id) && purgePendingSession(id)) {
        removePendingDeletion(id)
        console.log(`[dsh-session-delete] 会话 ${id} 已从内存销毁，完成物理删除`)
      }
    })
    return () => dispose()
  }, 'session-delete: pending purge on dispose')

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      handler: (req, res) => {
        void (async () => {
          const fail = (code, message) => {
            const body = JSON.stringify({ ok: false, code, message })
            res.writeHead(statusOf(code), { 'content-type': 'application/json; charset=utf-8' })
            res.end(body)
          }
          try {
            if (req.method !== 'POST') {
              res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', allow: 'POST' })
              res.end(JSON.stringify({ ok: false, code: 'method', message: '只接受 POST' }))
              return
            }
            const raw = await readBody(req)
            let parsed
            try {
              parsed = raw === '' ? {} : JSON.parse(raw)
            } catch {
              fail('invalid-id', '请求体不是合法 JSON')
              return
            }
            const result = await deleteSessionRecord(ctx, requireSessionId(parsed?.sessionId))
            res.writeHead(200, {
              'content-type': 'application/json; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(JSON.stringify({ ok: true, ...result }))
          } catch (error) {
            if (error instanceof SessionDeleteError) {
              fail(error.code, error.message)
              return
            }
            fail('internal', error?.message ?? String(error))
          }
        })()
      },
    })
    return () => dispose()
  }, 'session-delete: delete route')

  console.log(`[dsh-session-delete] 已加载，端点 POST ${ROUTE_PATH}`)
}
