# 工作树专用 RPC v1

本文记录 `worktree-helper rpc` 的既有接口。新版 Web 插件的项目覆写使用[通用提供者协议](provider.md)，对应 `worktree-helper provider`。下文的 Web 调用约定适用于采用此专用 RPC 的客户端。

宿主每次请求都用固定参数启动一次可信程序。参考实现为 `worktree-helper rpc`。提供者可用任意语言实现相同的 JSON 接口。

## 创建与清理分开授权

**Web 创建只建树，绝不处理旧队列。** 宿主通过 `hello` 确认 `actions` 支持 `create`，且 `createWithoutDrain` 和 `createRoots` 均为 `true`。这项操作无需跨会话互斥，也无需枚举其他会话。宿主仍须检查调用权限、当前会话身份和空闲状态，使用可信的程序及目录登记，并在进入前复核 Git 注册信息。

提供者缺少 `createWithoutDrain` 时禁用创建，禁止自动回退到可能清理旧树的终端 `add`。`create` 拒绝 `protectedRoots` 和 `drainAllowlist`，即使传空数组也会报错。

Web 客户端按工作树单独授权删除、排队和清理。宿主须确认 `actions` 含 `previewRemove` 和本次操作，且 `singleTargetRemoval`、`protectedRoots`、`drainAllowlist` 均为 `true`。Web 的三种请求都传 `drainAllowlist: []`，不会顺带清理其他工作树。任何操作都不接受 `force`。

## 传输与信任

在本机为各仓库登记规范化的 Git 公共目录、可执行程序、固定参数、启动目录、允许创建和允许删除的根目录。`cwd` 来自当前会话，可指向工作树内的子目录。程序应从独立可信副本加载，禁止从会话目录自动发现。Git 可能运行钩子和过滤器，须同时确认仓库和程序可信。

宿主直接启动进程，不经 Shell，清除可能改变解释器或 Git 定位的环境变量。限制运行时间、输出和诊断信息的大小。释放写入保护前回收进程及其子进程。

向标准输入写入一个 UTF-8 JSON 对象后关闭输入。参考实现接受最多 1 MiB，拒绝重复键和意外字段。请求包含整数 `version`（值为 1）、`action`、`cwd` 和 `gitCommonDir`。路径须为规范化绝对路径。标准输出仅含一个 JSON 对象，即使进程返回非零也应解析。标准错误只用于诊断。响应含 `version`、`ok`、`data` 和字符串数组 `warnings`，成功时退出码为 0。调用方可忽略新增的响应字段。

```json
{"version":1,"ok":false,"data":{},"warnings":[],"error":{"code":"busy","message":"Repository busy, retry later"}}
```

## 调用顺序

[请求示例](examples/requests.json)含七个独立模板。将 `/src/app` 换成实际检出路径，用前序响应中的 JSON 值替换三个 `$` 占位值。运行 `uv run --locked pytest tests/test_rpc.py::test_shared_examples` 可在临时仓中验证整套示例。每次删除、排队或清理前重新执行 `list` 和 `previewRemove`。排队会改变分支名和目标身份，清理时必须重新预览。

| 操作 | 额外请求字段 | 成功响应 `data` |
| --- | --- | --- |
| `hello` | 无 | `actions`，布尔能力 `createWithoutDrain`、`createRoots`、`protectedRoots`、`drainAllowlist`、`singleTargetRemoval` |
| `list` | 无 | 主树 `main`、当前树 `root`、工作树数组 `trees` |
| `create` | 来源身份 `source`、明确的 `branch`、`createRoots` | `created`、`path`、`branch` |
| `previewRemove` | 目标身份 `target` | `snapshot` 和 `digest` |
| `queue` | `target`、完整的预览 `data` 作为 `preview`、`protectedRoots`、`drainAllowlist` | `path`、原 `branch`、`renamed`、`queued`、`alreadyQueued` 和清理结果 |
| `remove` | 与 `queue` 相同，`drainAllowlist` 必须为 `[]` | `path`、删除前的 `branch`、`removed: true` |
| `drain` | 与 `queue` 相同，`drainAllowlist` 必须为 `[]` | `path`、清理前的 `branch`（含 `dropped/` 前缀）、`removed: true` |

### 列表与身份

每棵树含绝对路径 `path`、`gitDir`、`branch`（分离时为 null）、`head`、`main`、`locked`、可空的 `lockReason`、`detached`、`unavailable`、`queued` 和字符串数组 `identity`。身份绑定检出目录、Git 目录、分支和预期 HEAD。请求时原样回传整个数组。宿主在展示和进入前应与本地 Git 核对。

`dirty`、`modifiedCount`（含未跟踪路径）和 `untrackedCount` 在状态未知时均为 null，含 Git 成功退出但输出诊断信息的情况。重命名计一次，忽略文件不计。`statusDigest` 只覆盖 Git 状态记录和路径名，文件内容变化不一定改变摘要。

修改、锁定、占用可同时存在。只有宿主掌握会话占用信息。`queued` 也包括中断后留下的移除标记。`markerValid` 表示标记是否符合 HEAD 和分支，无从判断或不适用时为 null。禁止进入已排队或不可用的树。

### 创建并进入

`source` 取当前树的身份。新分支从来源 HEAD 创建，已有本地分支保留原提交。参考实现依次查找 Git 配置 `worktrees.dir`、`gtr.worktrees.dir`，两者均未设置时使用主工作树下的 `.agents/worktrees`。相对路径以主工作树为基准。

目标必须位于 `createRoots` 中某个规范化绝对路径之下。宿主从本机登记读取允许创建的根目录。提供者检查检出目录和 Git 元数据的路径长度，不提示、不生成名称、不启动 Shell 或助手。已占用的目标路径直接报错。

创建成功后，宿主重新核对仓库、目标路径、分支及可进入状态，再切换当前会话。进入失败时显示保留路径，允许重试进入。检出失败时检查 `created`，即使注册失败也可能留下新分支。`observedBranchTip` 仅表示观察到的分支提交，无法证明归属。继承文件失败时保留并显示已建路径，修复后可进入。

### 预览与确认

`previewRemove` 只读 Git，既不清理也不刷新磁盘索引。快照含目标树、来源身份、主树 HEAD、拟改分支名 `renamed`、是否已合入主树 `merged`（未知为 null）和旧队列 `candidates`。确认前提示可能丢失忽略文件和未合并提交。宿主将一次性预览 ID 绑定到会话、仓库、程序登记、操作、目标和完整响应。取消、过期、切换目录或变更配置后使其失效。

确认时提供者在仓库写锁内重算快照与 SHA-256 摘要，逐项核对预览值及其 JSON 类型。摘要只能发现过期状态，不能授予权限。预览后新增的队列项留到后续请求，已展示的候选变化时须重新预览。

- `remove` 直接移除未排队的工作树及本地分支。只有目标提交已合入主工作树的 HEAD（`merged: true`）时才允许删除。
- `queue` 将分支改名为 `dropped/<原分支>` 并保留工作目录。当前会话独占的工作树可以自行排队，也允许有未提交修改。**以后运行命令行 `add`、`remove` 或 `drain` 时，未合并的分支也可能随工作树一起删除。** 非 Web 调用方仍可用非空 `drainAllowlist` 授权在排队前清理已预览的旧项。
- `drain` 只清理 `target` 指定的已排队工作树和对应的本地分支，要求排队标记与分支及提交一致。`merged: false` 时须明确提示并确认未合并提交的丢失风险。RPC 不会像命令行 `drain` 那样处理整条队列。

`remove` 和 `drain` 均拒绝主树、当前树、其他会话占用的树、已锁定或分离 HEAD 的树、排队标记异常的树，以及工作区不干净、Git 状态或合并状态未知的树。提供者检查索引中可能隐藏修改的标记，删除目录前再次核对主树 HEAD、目标提交和工作区。忽略文件不会使工作树显示为不干净，删除目录时仍会丢失。

### 跨会话保护

`queue`、`remove` 和 `drain` 都需要以下保护。

1. 宿主阻止同一 Host 的所有入口进入相关工作树，覆盖创建和恢复会话。再次检查权限、会话和空闲状态，并在保护期间枚举已加载和未加载的会话，包括可直接恢复的归档会话。仅凭某一时刻的列表无法保证安全。
2. 由宿主填写 `protectedRoots`，列出其他会话占用的规范化树根，包含其他会话也在使用的当前树。`drainAllowlist` 只能列入已预览且本次已保护的旧项身份，空数组表示不额外清理旧项。前端不能自行指定这两个数组。目标受保护则拒绝，旧候选受保护则保留。排队时来源与目标均不参与旧项清理。
3. 保护持续到程序退出，随后复核 Git 状态。能力缺失、占用不明、权限不足或任一入口无法协调时禁用相应操作。提供者和本地 CLI 共用 Git 公共目录中的写锁，外部 Git 和其他宿主不受该锁约束。

## 错误处理

失败返回非零退出码及 `error.code`、`error.message`。`unsupported` 表示版本、操作或仓库不支持，`busy` 表示写锁被占用，`protected` 表示权限或安全条件不足，`stale` 要求重新列举或预览，`invalid-target` 表示请求不合法或目标不可用，`config`、`git` 分别表示配置和 Git 错误。`partial` 表示部分操作已生效或恢复需要人工检查。

无论错误码为何，始终检查 `data` 中已有的 `created`、`path`、`drained` 和 `kept`。排队前清理失败会中止改名，返回 `partial`。`drained` 列出已清理路径，`failed` 和 `kept` 条目含 `path` 与 `reason`。分别核查 Git 注册、分支引用和残留文件。恢复分支无法恢复本地文件。超时、断线、响应异常或结果不明时先从 Git 刷新，切勿盲目重试写请求。
