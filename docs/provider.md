# 工作树项目提供者协议 `worktree-provider/1`

宿主用 Git 列出和选择工作树。项目可以分别指定创建和删除程序。`worktree-helper provider` 实现了创建、删除预览和延迟删除。旧的 [`worktree-helper rpc`](protocol-v1.md) 仍使用独立的 v1 接口，两套协议不能混用。

## 绑定与信任

在宿主上把别名 `helper` 绑定到可信的 `worktree-helper` 可执行文件、固定参数数组 `["provider"]` 和可信启动目录。随后按需在项目中执行以下命令。每一行只影响一个动作。

```sh
git config --local worktrees.createProvider helper
git config --local worktrees.deleteProvider helper
```

未配置的动作使用宿主默认实现。配置了别名时，若绑定无效、协议不匹配或能力不足，宿主停止相应操作。不要从工作树中加载程序路径、脚本或启动参数。宿主直接启动进程，清除可改变 Git 定位和解释器加载的环境变量，并限制执行时间及输出量。Git 可能执行钩子和过滤器，使用前还要确认仓库可信。

## 一次调用

每次请求启动一个进程。标准输入写入一个 UTF-8 JSON 对象及换行符后关闭。标准输出只写一个 JSON 对象，诊断信息写入标准错误。helper 限制输入为 1 MiB，拒绝重复键、缺失或额外的请求字段。

每个请求都有 `protocol`、`action`、`source` 和 `commonDir`。`source` 是当前检出的根目录，`commonDir` 是 Git 公共目录，所有路径都使用规范化绝对路径。以下示例以 `/src/app` 为检出根目录。

```json
{"protocol":"worktree-provider/1","action":"capabilities","source":"/src/app","commonDir":"/src/app/.git"}
```

成功时退出码为 0，响应在顶层给出具体操作的结果。

```json
{"protocol":"worktree-provider/1","ok":true,"actions":["create","previewDelete","delete"]}
```

失败时退出码非零，`error` 为可显示的字符串。

```json
{"protocol":"worktree-provider/1","ok":false,"error":"stale: Target worktree changed"}
```

## 操作和身份

| `action` | 除公共字段外的请求字段 | 成功响应中除 `protocol`、`ok` 外的字段 |
| --- | --- | --- |
| `capabilities` | 无 | `actions`，支持的操作名数组 |
| `create` | `sourceIdentity`、`branch`、`base`、`path` | `path`、`branch` |
| `previewDelete` | `sourceIdentity`、`path`、`branch`、`head`、`gitDir`、`stamp` | `effect`，向用户展示实际影响的文字 |
| `delete` | 与 `previewDelete` 相同 | `status`、`path`、`branch` |
| `archive`（可选） | 与 `previewDelete` 相同 | `status`、`path`、`branch` |

`sourceIdentity` 是按顺序排列的六个字符串，分别为来源根路径、当前分支短名（分离 HEAD 时为空串）、完整提交 ID、来源的 Git 管理目录绝对路径、来源根目录标识和该管理目录标识。目录标识以十进制设备号和 inode 号拼成 `dev:ino`，读取时须保留整数精度。关联工作树的管理目录通常在 Git 公共目录的 `worktrees` 下。

删除和归档请求中，`path` 是目标检出根，`branch` 是目标本地分支短名，`head` 是该树的完整提交 ID，`gitDir` 是该树的 Git 管理目录绝对路径。`stamp` 是两个字符串，依次为目标根目录和 `gitDir` 的目录标识。宿主从刚核实的 Git 登记和文件系统读取这些字段。提供者再次校验来源和目标，任何身份不符均须停止。

### 创建

宿主将当前 HEAD 或用户选定的本地分支解析为完整提交 ID `base`，确定全新的 `branch` 和准确授权的目标 `path`。提供者只能按该提交创建新分支，不能复用同名分支、改用其他路径或顺便清理其他工作树。成功后宿主重新核对路径、分支、提交及登记身份，再进入新树。

helper 只接受仓库当前对象格式的完整小写十六进制提交 ID。目标须为配置目录的直接子目录，配置按 `worktrees.dir`、`gtr.worktrees.dir`、主工作树下的 `.agents/worktrees` 依次解析。相对路径从主工作树计算。helper 保留自己的分支名限制，按来源的 `.worktreeinclude` 继承本地文件。继承失败会保留已创建的目录和分支。

仅当 `create` 在写入前拒绝请求时，失败响应可带 `"notStarted":true`，例如 helper 无法取得仓库写锁。该字段和 `created` 互斥。宿主重新检查目录、登记和分支均未创建后才允许手动重试。调用超时、输出损坏或结果不明时不重建。

### 预览和删除

宿主先核实权限、身份、占用及工作区状态，提示忽略文件风险，再向用户展示 `effect`。确认时须防止其他会话进入目标，重新检查这些条件和预览内容，校验通过后才发送 `delete`。提供者只处理指定工作树。成功响应中，`accepted` 表示项目已受理，`removed` 表示目录已移除，原分支仍指向原提交。若原分支消失或提交发生变化，宿主将结果标为无法核实。宿主重新从 Git 核实结果，目录仍在时显示实际分支名。

**helper 会将分支改名为 `dropped/<原名>` 并保留目录，返回 `status: "accepted"` 和改名后的 `branch`。** 已经有效排队的目标保持原状。主树、当前树、被锁定、分离 HEAD、有未提交或未跟踪内容、索引可能隐藏改动、排队标记异常等情况均拒绝操作。无需事先合并。预览和删除都不会清理旧队列。

以后独立运行 `worktree-helper add`、`remove` 或 `drain` 时，**已排队的目录和本地分支都可能被删除，忽略文件和未合并提交可能丢失**。选择该树不会撤销排队。宿主的会话保护无法约束外部命令。helper 与自己的 CLI、RPC v1 共用仓库写锁，其他提供者无需实现这套队列、改名或锁机制。

### 归档和异常

归档只允许回收归属于该会话、身份未变、无占用、无修改且无忽略文件的工作树，必须保留分支。项目覆写删除时，只有提供者明确支持这些约束并声明 `archive`，宿主才可调用专用操作。**helper 不支持 `archive`**，配置其负责删除时，归档须保留目录，禁止用 `delete` 代替。派发项目删除或归档请求前，宿主持久记录委托。即使响应丢失，之后取消覆写也不会在归档时自动补删。只覆写创建时，归档沿用宿主默认规则。

遇到失败、超时、返回值异常或结果无法核实时，先检查 Git 登记、分支和目录。helper 的 `partial:` 提示操作可能已部分生效。不要自动重试写请求、改走默认实现或删除遗留分支。

仅当提供者已成功检出并核实身份，随后初始化失败时，`create` 的失败响应可附带 `"created":{"path":"/src/app/.agents/worktrees/topic","branch":"topic"}`。宿主仍须独立核对路径、分支、提交及登记。核对成功后首发暂停，用户重试时只选择已有目录，不会重新创建或重新执行初始化。此类目录留给用户手动检查，不自动回收。

在工具仓执行 `uv run --locked pytest tests/test_provider.py` 可用临时 Git 仓验证参考实现。
