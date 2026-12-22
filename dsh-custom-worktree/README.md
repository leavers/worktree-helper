# DSH Web 项目工作树

在新会话中勾选「新建工作树」，发送第一条任务时自动建分支，在新目录中执行任务。也可以点分支名，搜索并选择已有工作树。插件直接使用 Git，默认无需 Python，也无需逐仓登记。

## 安装与升级

适用于 Linux、Git、DSH Web 0.3.0-rc.4 和宿主所有者。从可信的 Git 检出根目录运行以下命令。需要 just、uv、Node.js 24 或更新版本和 pnpm 12。uv 负责选择 Python 3.15 运行安装脚本，插件本身可以独立使用 Git。

```sh
just plugin::install
just plugin::status
```

首次安装时，在 DSH Web 的「插件 → 添加插件」中粘贴安装命令最后输出的绝对路径，安装并立即启用，然后刷新。默认目录为 `~/.local/share/dsh-plugins/dsh-custom-worktree`，设置 `XDG_DATA_HOME` 后使用该数据根目录。若之前注册了其他路径，先卸载旧插件并重启 DSH Web 服务，再添加新路径。`status` 显示源码提交、安装版本、上一个版本、CLI 和 `DSH_HOME` 下 Web 配置的实际链接目标。进程仍可能使用重启前的代码。

**升级前先处理未发送成功的任务。** 更新源码后再运行 `just plugin::install`，然后重启 DSH Web 服务并刷新浏览器。若链接指向上述稳定目录，无需重新注册。安装器检查打包内容，在同一文件系统内原子替换目录。构建失败时旧版继续可用。升级和回退均保留当前 `cordis.patch.yml`，包括手动指定的程序版本。其他文件如有额外改动，安装器会拒绝替换。重复安装相同产物保留上一次不同的版本。

| 仓库根目录命令 | 用途 |
| --- | --- |
| `just plugin::build` | 安装锁定依赖，检查类型和格式，编译插件 |
| `just plugin::test` | 构建并测试插件，使用本次检出的 CLI |
| `just plugin::rollback` | 交换当前和上一版插件，然后重启服务并刷新 |
| `just plugin::uninstall` | 在 DSH 中卸载后移除插件和回退副本，保留本地配置供重装 |
| `just cli::install` | 从当前源码构建独立 Python 环境，更新 `~/.local/bin/worktree-helper` 链接 |
| `just install` | 同时安装或升级 CLI 和插件，保留现有提供者配置 |

首次安装默认未授权任何外部程序。CLI 版本保存在数据根目录的 `worktree-helper/cli` 下，供固定路径的调用方继续使用。插件回退和卸载不影响 CLI 或 Git 数据。**启用插件后，宿主所有者可以在写权限范围内创建和删除工作树**。停用并刷新可恢复 Forge 的入口。

## 使用

- **首次发送**默认在当前目录执行。勾选新建后，默认从当前 `HEAD` 开始，点分支可改选本地起点。插件将任务文本发给当前会话模型建议分支名，可能产生模型费用。超时或名称冲突时会尝试随机短名。创建失败时先核对提示和已建目录，再重试或选「在原目录继续」。结果不明时请先检查 Git，避免重复创建。
- **选择**只改变本会话后续操作的目录及工作区范围。原进程和修改留在原地。点顶部或侧栏的分支可查看详情、选择工作树或逐级返回。首发前切换到已有工作树会取消「新建工作树」的勾选。已有会话还可手填新分支名。忙碌时只读。
- **删除**前请核对分支、路径和操作说明。默认移除目录并保留本地分支，未合并的干净工作树也能删除。**先备份忽略文件，它们可能随目录一起消失。** 主树、当前树、分离 HEAD、锁定、占用、有修改或状态不明的目标无法删除。确认会复查同一宿主的其他会话，保护范围不包括其他实例和外部进程。
- **归档**时逐棵检查本会话通过插件创建的工作树。默认仅回收身份可核实、干净、无忽略文件且无其他会话占用的目录，保留分支。仅选择过的工作树不受影响。恢复时若原目录已消失，请先选择已有工作树。

新目录依次采用 Git 的 `worktrees.dir`、`gtr.worktrees.dir` 和主树下的 `.agents/worktrees`。相对路径以主树为准。使用外部目录时，Git 公共目录和目标都需要在宿主允许写入的范围内。只在可信仓库中操作，Git 和项目程序可能运行过滤器或钩子。

## 可选的项目行为

例如，要在创建时继承本地文件，可运行 `just install`。在 Web 中注册前，仅在稳定目录内的 `cordis.patch.yml` 中将 `providers: []` 替换为以下内容，保留原缩进层次，路径改为自己的绝对路径。要跟随 CLI 升级，使用 `~/.local/bin/worktree-helper` 展开后的绝对路径，并把 `launchDir` 设为可信的固定目录。要固定版本，使用 `just plugin::status` 显示的 CLI 实际路径。

```yaml
providers:
  - alias: helper
    program: /opt/tools/.venv/bin/worktree-helper
    args: [provider]
    launchDir: /opt/tools
```

在项目中按需执行其中一行或两行。每个操作只接受一个本地别名。未设置的操作使用默认行为，已设置但不可用时会停止。

```sh
git config --local worktrees.createProvider helper
git config --local worktrees.deleteProvider helper
```

**使用 helper 删除时，分支会改名，目录暂时保留。** 后续独立运行 CLI 可能删除该目录和本地分支。再次选择不会撤销请求。helper 不提供归档回收，因此覆写删除后归档保留工作树。可用 `git config --local --unset worktrees.deleteProvider` 恢复默认删除，创建对应 `worktrees.createProvider`。其他程序可实现[项目提供者协议](../docs/provider.md)。

## 测试与帮助

构建后运行 `pnpm test`。完整测试可指定 `WORKTREE_HELPER` 为 helper 可执行文件、`DSH_INSTALL_DIR` 为带 Forge 的 DSH 包目录、`WORKTREE_CHROMIUM` 为无头 Chromium 可执行文件，均用绝对路径。Web 测试使用临时 Git 仓、独立配置与测试模型。

问题请提交到 [GitHub Issues](https://github.com/leavers/worktree-helper/issues)。本项目采用 [MIT 许可](../LICENSE)。
