# dsh-session-delete

DeepSeek Harness 插件：在侧边栏会话行「...」菜单添加「删除对话」，确认后按
session 永久删除该对话的本地记录。

## 功能

- 会话行「...」菜单末尾新增「删除对话」（红色垃圾桶图标）。
- 点击后弹出确认对话框（显示会话标题 + 不可恢复警示）。
- 确认后宿主端执行删除：
  1. 从工作区登记中除名（`workspace.detachSession`，侧边栏实时刷新）；
  2. 清理归档 / 置顶集合中的残留；
  3. 删除投影缓存 `$DSH_HOME/storages/session_projcache/sessions/<id>.json`；
  4. 删除会话日志目录 `$DSH_HOME/sessions/<项目>/<id>/`；
  5. 广播 `api-session/removed`，所有已连接的浏览器端立即把该行从
     「未分组」等会话列表移除（v0.1.0 及之前要重启才消失，v0.1.1 起即时）。

## 对「打开过的对话」的处理（v0.2.0 起）

DSH 会把本次运行中打开过的对话一直保留在内存里（Agent 的销毁能力归
session-controller 独占，且会话始终持有日志文件的写句柄），当场物理删除既
不安全也会失败。本插件对此采用「立即移除 + 延迟清除」：

- 删除时立即完成工作区除名、缓存清理，并广播移除事件——所有列表立刻消失；
- 日志目录登记进 `$DSH_HOME/storages/dsh-session-delete/pending-deletions.json`；
- 每次插件启动时清单里的会话已无句柄占用，自动一次性物理删除；
- 若内存中的会话在此之前被销毁（如 session-controller 插件行重载），
  监听 `session/disposed` 立即补删；
- 清除失败的条目保留在清单里，随每次启动重试，不会丢。

正打开并正在运行中的对话仍会拒绝删除（HTTP 409），请先停止运行。

## 保护

- 会话 id 先做形状校验，杜绝路径注入。
- 正在运行的对话拒绝删除（HTTP 409），请先停止运行。
- 删除只通过 UI 暴露，不注册模型工具——不可逆操作留在用户手里。

## 刻意不动

- `cost-meter` 用量总账：聚合费用数据，不含对话内容。
- 子代理（subagent）会话是独立会话，各自在列表中单独删除；本插件 v1 不做级联。
- 会话关联的提醒（schedule）：如引用了被删会话，到期投递会自然失效。

## 安装

在 DeepSeek Harness 的 **插件 → 添加插件** 中填入本仓库的 Git 地址即可：

```
https://github.com/MegaStrun/dsh-session-delete
```

也可以用命令行：`dsh plugin --profile <profile> add https://github.com/MegaStrun/dsh-session-delete`。

从本地目录安装时，直接把上面的地址换成本目录的绝对路径。

## 结构

```
lib/index.js   宿主半侧：唯一删除实现 + POST /plugins/dsh-session-delete/delete
lib/client.js  浏览器半侧：菜单行 + shell.overlay 确认弹层
locale/        插件市场标题与描述（en / zh）
icon.svg       原创图标
```
