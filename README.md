# dsh-project-mcp

适用于 DeepSeek Harness（DSH）的项目 MCP 桥接插件（v0.4.0）：按项目共享底层 MCP 连接与子进程，每个会话独立按需加载工具列表，全项目闲置 10 分钟自动释放连接并支持用时无感唤醒，附带可视化状态面板。

## 获取与安装

```sh
git clone https://github.com/iuuuuuuuu/dsh-project-mcp.git
```

在 DSH 插件管理中添加克隆得到的 `dsh-project-mcp` 本地目录。安装后请保留该目录，插件通过 `link:` 引用其中的源码。

仓库已从 `magpie-project-mcp` 更名为 `dsh-project-mcp`，插件包名和配置标识仍为 `magpie-project-mcp`，已有安装无需迁移。npm 上的 `dsh-project-mcp` 是另一个项目，请勿用它安装本插件。

## 功能

- **自动读取并跟随配置文件**：默认读取项目目录（从会话工作目录向上查找到 git 根目录）下的 `.mcp.json`。Magpie 每次同步重写文件后自动增量对齐，无需手动刷新、无需重启、无需改插件配置。
- **同项目共享一份底层连接与子进程**：共享池键为 `配置文件路径 + 服务名 + 完整配置签名`。同一个项目下无论同时开多少个对话，只要 `.mcp.json` 配置一致，同一服务在整个 DSH 进程内**只维护一条共享连接、一份 `stdio` 子进程**。不同项目的同名服务（不同 `.mcp.json` 或不同启动参数）池键不同，互不共享、互不串台。
- **每个会话的已加载工具列表各自独立**：每个会话在自己的作用域里注册自己的 `mcp__<服务器>__load_tools` 和按需加载的业务工具。对话 A 调 `load_tools` 加载了 `project_list`，只进入对话 A 的模型工具列表，对话 B 的 `loadedToolCount` 不受影响。
- **共享池闲置自动释放、用时自动唤醒（默认 10 分钟）**：
  - 释放计时按**整个共享池**计算：该项目所有订阅它的会话都无工具调用、且没有正在执行中的调用（`inFlight === 0`），持续满 10 分钟才断开共享连接并终止 `stdio` 子进程。任何一个对话在用，全池都保持热连接，其他对话直接用热的、不用等冷启动。
  - 休眠时缓存工具目录与说明，**各会话的 `load_tools` 和已加载业务工具均保持注册**（面板显示蓝色「闲置休眠」徽标，业务工具仍标记 `已加载`）。业务工具内部通过动态查找共享池当前连接发起调用，因此休眠后**直接调用已加载业务工具或调用 `load_tools` 都会自动唤醒重连**；`load_tools` 唤醒后也会保留本会话此前已加载的工具列表。
  - `eager`（全量挂载）服务永不自动休眠；正在执行工具（`inFlight > 0`）的池永不休眠。
- **会话退出与清理**：会话销毁时仅注销它自己注册的 `load_tools` 与已加载工具，并从共享池移除订阅；当共享池订阅数降为 0（最后一个使用它的会话离开）时立即关闭连接并释放池。插件禁用/热重载时清理所有池连接与子进程。
- **Windows 命令脚本兼容**：Windows 下非 `.exe` 命令（如 `wechatide`、`npx`、`.cmd`）自动包装为 `cmd.exe /d /s /c ...`；子进程环境变量沿用官方清洗规则（剔除 `KEY|PASSWORD|SECRET|TOKEN` 与 `DSH_*` 变量后合并 `.mcp.json` 显式 `env`）。
- **多文件与字段兼容**：同时支持 `mcpServers` 标准结构、`serverUrl` / `httpUrl` 地址字段、按文件优先级去重。
- **面板状态按会话一致，不因切换对话显示 0**：按 `sessionId` 查询状态时，若宿主已实例化该会话的 agent 则返回会话精确状态（含已加载工具数）；若切到某会话时宿主 agent 尚未异步恢复完成，则直接从持久化会话记录解析该会话 `cwd`，只读复用该项目共享池的实时状态返回同一份服务清单，不再返回空列表。前端切换 `sessionId` 时同步丢弃上一个会话的旧数据并显示加载态，不会短暂闪现别的会话内容。

## 默认行为

- 挂载位置：业务工具定义通过官方 `createMcpToolDefinition` 构建（保持官方参数/结果校验、图片投影与文本渲染一致），注册在各会话的 `agent.ctx` 工具作用域；共享底层连接使用与官方 `dsh-mcp-client` 相同的宿主内置 `@modelcontextprotocol/client` SDK。
- 差异对齐：只有配置内容实际变化或增删的服务器才会改变订阅；池键签名不变的连接在文件重写时保持不动。
- 文件半写入保护：任一目标文件 JSON 解析失败时跳过本轮更新，保留已有可用连接。
- 断线自愈：连接意外断开时自动进入 `reconnecting` 并指数退避重连（上限约 30 秒间隔）；工具调用途中遇到连接/会话失效会自动重连一次并重试；HTTP 服务进入终态 `failed` 后每轮兜底扫描会用无凭据 `HEAD` 探测端口可达后再拉起，点击面板「刷新」（`?retryFailed=1`）立即触发。

## 可选配置（在 profile 的 `cordis.patch.yml` 中该行 config 下，通常无需配置）

| 字段 | 默认值 | 说明 |
|---|---|---|
| `files` | `['.mcp.json']` | 要读取的相对配置文件名数组（也可加 `.agents/mcp_config.json`，前面的文件优先） |
| `searchParents` | `true` | 从会话工作目录向上查找到 git 根目录 |
| `defaultToolLoading` | `'on-demand'` | 默认加载方式，可改为 `'eager'`（eager 服务在会话内全量注册且不休眠） |
| `eagerServers` | `[]` | 指定某些服务器（按原始名或清洗后名字）全量常驻挂载 |
| `watchDebounceMs` | `300` | 文件事件防抖毫秒数 |
| `rescanIntervalMs` | `10000` | 兜底轮询间隔毫秒数 |
| `failedRetryMs` | `60000` | HTTP 失败服务自动探测重连的最小间隔毫秒数 |
| `catalogDescriptionMaxLength` | `0`（用官方默认 160） | 按需目录单条描述最大字符数 |
| `idleReleaseMs` | `600000`（10 分钟） | 共享池无工具调用的闲置释放阈值（毫秒），小于 10000 的非 0 值按 10000 处理，设为 `0` 关闭闲置自动释放 |

## 可视化面板

- 会话标题栏操作区会出现一个 `MCP` 小胶囊按钮（带连接状态色点），点击弹出完整面板：可切换「当前会话 / 全部会话」、按名称或描述搜索、筛选「全部 / 已连接 / 异常重连中」、手动刷新（弹窗内每 3 秒自动刷新）。
- 右侧会话面板也会新增可折叠的「MCP 服务」区块，内嵌显示各服务器状态（含蓝色「闲置休眠」）、连接目标、服务说明（instructions）、配置文件来源、全部工具的名称与描述，以及每个工具当前是否已被本会话加载（`已加载` / `按需待载`）。
- 数据接口：插件通过宿主 `ctx.webServer` 暴露只读接口 `GET /magpie-project-mcp/api/status`（仅允许回环地址访问，支持 GET/HEAD，支持 `sessionId` 过滤与 `retryFailed=1`），返回 `sessions` 及当前进程共享池数量 `pools`；所有输出字段经 `redactSecretText` / `summarizeTarget` 脱敏，不返回 `env`、token 或 URL query 参数。

## 注意

- `package.json` 的 `peerDependencies` 必须保留 `@deepseek-ai/dsh-mcp-client`、`@deepseek-ai/dsh-tools`（DSH 链接包模块解析路由据此把官方包映射到宿主自带版本）；`@modelcontextprotocol/client` 在 `getSdk()` 中优先通过与 `dsh-mcp-client` 同处 `node_modules` 目录的相对 URL 加载，确保与宿主官方客户端使用同一份物理模块实例。
- 服务说明与按需工具目录通过 `load_tools` 工具定义的 `guidance`（`mcp:<server>:tools` 段）注入各会话系统提示，天然按会话隔离，不会串入 `default-workspace` 或其他项目的会话。
