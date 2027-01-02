# agy-ember

[English](README.md) | 简体中文

面向 Antigravity 的零空闲 I/O KV 缓存保活、长任务趁热压缩接力（Mode B）与高信噪比记忆锚点插件。

长对话每一轮都会重发完整上下文前缀。只要前缀还在模型的缓存窗口内，命中的部分只按缓存价计费；一旦离开几分钟让缓存冷却，下一句对话或冷态 `/compact` 都会触发全价重读。与此同时，持续推进的长线任务在跨过 `200K–300K` 后容易面临上下文膨胀与压缩后“失忆”两难。

`agy-ember` 将**离席保活**与**在途长任务接力**拆成两条互不干扰的确定性链路：

- **Mode A（离席时间预算保活）**：在 Agent 真正结束生成并进入 `IDLE` 后才启动保活倒计时（默认 **45 分钟**）。期间按各模型实测学习的 TTL 重放页面原始请求模板发送极短回滚探测，并在时间窗口末段趁缓存仍热完成一次压缩后进入休眠。
- **Mode B（活跃长任务趁热压缩与自动续跑）**：仅针对主会话实时追踪上下文阶梯水位（`180K+` 阶段自愿交棒 / `230K+` 强提醒）。当模型在无后台任务/子代理挂起的干净阶段边界将进展与待办写入 `scratch/anchor.md`（标记 `next_action: relay`）并自然停轮后，Sidecar 校验签名与热态通过即自动执行 `/compact`、无损注入锚点并唤醒续跑。
- **高信噪比记忆锚点与命名记忆槽**：结合单会话 `scratch/anchor.md`（`<= 2.5 KB`，支持代次 `Epoch`、负向墓碑与过期自动降权）、按需挂载的跨会话记忆槽 `Named Tracks`（`memory.md <= 6 KB`，带源码行哈希 `[STALE-CHECK]` 校验）以及机械文件行号索引，压缩恢复只注入有效结论而非流水账。
- **极简纯净运行时**：纯 Node.js（`>= 22`）ESM，零运行时 npm 依赖，零常驻 MCP server，空闲期零磁盘轮询写入，后台零外网请求，从不修改 `~/.gemini/config/config.json`。

---

## 目录

- [安装与上手](#安装与上手)
- [版本更新](#版本更新)
- [核心机制](#核心机制)
- [双模悬浮控制台与作用域隔离](#双模悬浮控制台与作用域隔离)
- [命令行参考](#命令行参考)
- [配置项归档](#配置项归档)
- [验证与隐私说明](#验证与隐私说明)
- [仓库结构与文档索引](#仓库结构与文档索引)
- [维护者与许可](#维护者与许可)

---

## 安装与上手

环境要求：**Node.js >= 22**，本地已安装 Antigravity。

```bash
git clone https://github.com/luck7x/agy-ember.git
cd agy-ember
node bin/ember.mjs install
```

部署完成后只需两步：

1. 打开 **Antigravity → Plugins**，启用 **agy-ember**。
2. 设置默认保活时间预算（分钟）并武装调度器：

```bash
node bin/ember.mjs warm 45
```

> **说明**：只要插件目录存在于 `~/.gemini/config/plugins/agy-ember`，Antigravity 就会拉起 sidecar 进程。为避免刚安装就消耗额度，初始状态默认 `armed: false`——在执行 `warm`、`on` 或点击悬浮面板「开启」前，调度器保持完全休眠，不向 language server 发送任何请求。

---

## 版本更新

`agy-ember` 后台不做任何定时外网轮询，需要升级时在本地仓库按需拉取并同步即可：

```bash
node bin/ember.mjs update              # 执行 git pull --ff-only 并同步到插件目录
node bin/ember.mjs update --no-pull    # 不拉取远端，仅将当前本地工作区同步至插件目录
node bin/ember.mjs update --dry-run    # 预览将同步的文件列表，不实际写入
```

同步完成后重启 sidecar（或在 Antigravity 插件页开关一次），已打开聊天页中的 Shadow DOM 悬浮控制台会自动热替换至新版本；`plugin_data/agy-ember/` 下的个人配置、审计记录与记忆槽数据完整保留。

---

## 核心机制

```text
  Mode A（离席保活）：
  ACTIVE ──(停轮稳态 & ctx >= 120K)──▶ WARM ──(每 ttl * 0.85)──▶ ping ─▶ revert
    │                                    └──(窗口末段最后热槽 & ctx >= 180K)──▶ 趁热压缩 ──▶ HIBERNATING
    └──(触发熔断)──▶ TRIPPED

  Mode B（活跃长任务接力，仅限主会话 main）：
  RUNNING (180K+ / 230K+) ──▶ 阶梯水位提醒 ──▶ 阶段收尾写 anchor.md (next_action: relay)
                                                    │
         自动唤醒续跑 ◀── PreInvocation 无损恢复 ◀── 趁热 /compact（校验完全空闲且缓存仍热）
```

1. **零轮询事件唤醒与发送防撞栅栏**：`Stop` 钩子通过本地鉴权命名管道（Named Pipe / Unix Socket）毫秒级唤醒 Sidecar，空闲态 `Infinity` 挂起零刷盘。内置进队列前同步 `lastClientSendAt` 发送栅栏、回滚宽限期、同索引重试因果检测以及严格限制在本轮边界内的 `turnUsage` 提取，杜绝用户刚发消息就被续期请求撞车。
2. **分模型独立 TTL 学习与模板原样重放**：每个模型家族拥有独立的 TTL 学习桶（`state.learners[model]`）与上下限包络；前端被动捕获真实 `SendUserCascadeMessage` 请求结构并在保活/压缩时原样重放（切换 `thinkingLevel` 时自动刷新模板），确保系统前缀与工具定义字节级一致。
3. **前置连通性门禁与三层熔断保护**：
   - **前置连通性门禁**：实际写入轨迹前先走零 token 的 `GetLoadCodeAssist({ forceRefresh: true })` 探针；遇断网或代理异常立即置位离线标志，主动取消卡死重试（`CancelCascadeInvocation`，保留全部后台任务与子代理）并干净回滚。
   - **额度底线**（`minQuotaPercent`，默认 `25%`）：取模型自身、5 小时窗口与 7 天窗口中的最低剩余比例；针对 Team 账号混合配额池自动隔离按量托管模型，不误借 Gemini 窗口额度。
   - **单次边际成本**（`costPerPingThreshold`，默认 `0.2%`）：双采样沉降一致后才归因扣费，避免多窗并发对话误伤高命中保活。
   - **命中率下限**（`hitRateThreshold`，默认 `50%`）：单窗口最多容忍一次孤立副本冷驱逐，连续低命中立即熔断止损。
4. **原子信箱一次性压缩恢复**：无论 Mode A 到期快压、Mode B 自动接力还是手动 `/compact`，均通过原子信箱在 `PreInvocation` 钩子中严格消费一次：恢复 `scratch/anchor.md`（若用户压缩前改了口而锚点未刷盘，自动触发过期降权防旧指令劫持）、已挂载记忆槽（校验关联源码行哈希，变动处自动标 `[STALE-CHECK]`）以及最近读写的文件行号索引。

---

## 双模悬浮控制台与作用域隔离

前端以单根节点开放 Shadow DOM 被动挂载至所有打开的 Antigravity 聊天窗口（`has_web_ui: false`，不占用本地 HTTP 端口，彻底移除旧版 Aux Pane）：

- **双形态无缝切换**：收起时为支持拖拽与四角吸附的状态胶囊（收起态纯内存推流，`0` 次锚点磁盘读取）；展开支持紧凑浮层与宽屏双栏主控台（左侧保活与单窗时长覆盖，右侧记忆锚点、墓碑与命名记忆槽管理）。
- **分屏、`/btw` 支线与滚动锁定**：实时跟随左/右分屏及右侧 `/btw` 支线面板焦点，同时在后台保活收发期间锁定 `AutoScroll` 视口偏移，翻阅历史消息时不会被续期请求拽回底部。
- **三层作用域边界**：
  - `main`（主会话）：完整支持 Mode A 保活、Mode B 自动热压接力、`anchor.md` 读写与记忆槽挂载。
  - `side_question`（`/btw` 支线）：支持分屏保活展示并**只读继承**父会话 `anchor.md`，严禁回写父锚点或触发接力。
  - `subagent`（子代理）：永久豁免空闲保活探测、水位提醒与语义锚点读写。

常见胶囊读数：

| 胶囊显示 | 含义 |
| :--- | :--- |
| `保温 38分 · 235K · 99%` | 当前会话处于保活窗口内，附带最近一次缓存命中率 |
| `对话中 · 192K · 98%` | 当前会话正在生成或执行工具调用 |
| `27K · 余温 03:40` | 上下文未达保活门槛，缓存仍处于自然余温期 |
| `27K · 后台1` | 当前聚焦窗无需保活，后台另有 1 个长会话正在保温 |
| `已暂停 · 额度 11%` | 触发熔断或人工暂停，等待额度恢复或手动清除 |

---

## 命令行参考

CLI 优先通过命名管道与运行中的 Sidecar 同步交互；Antigravity 未运行时自动退回带 `ember.lock` 互斥锁的本地安全读写。

```text
ember status [--json]                       查看当前保活池、各模型 TTL 学习值与会话状态
ember warm [分钟] [--conversation id]        设置默认保活时长并武装调度器
ember on | off                              开启并武装 / 关闭并解除所有付费保活动作
ember check [--conversation id] [--json]    校验 rules/AGENTS.md 行数及锚点/记忆槽字节上限
ember config [key=value ...]                查看或修改持久化配置项
ember hibernate [--conversation id]         立即提取断点索引并将会话置为休眠
ember handoff [id] [--refresh]              查看或重建机械文件/命令断点索引
ember clear-trip                            清除所有挂起的熔断状态
ember audit [-n 20] [--json]                查看最近的保活、压缩与熔断审计日志
ember ui [--json]                           通过本地 CDP 探测各聊天窗口胶囊挂载健康度
ember install [--dry-run] [--json]          将插件文件部署至 Antigravity 插件目录
ember update [--no-pull] [--force]          拉取本地 Git 仓库最新提交并重新同步部署
ember daemon [--once]                       在前台独立运行调度循环
```

---

## 配置项归档

可在悬浮控制台右上角 **⚙ 设置** 中直接调整，也可通过 `ember config key=value` 修改：

### 保活、压缩与 Mode B 接力

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `targetWarmMinutes` | `45` | 全局默认离席保活预算时长（分钟） |
| `warmMinTokens` | `120000` | 自动启动离席保活的最小上下文 token 门槛 |
| `maxConcurrentSessions` | `0` | 同时保活会话数上限（`0` 为不限制，按活跃池全部守护） |
| `hotCompactEnabled` | `true` | 是否在保活预算末段趁缓存仍热自动压缩 |
| `hotCompactMinTokens` | `180000` | 到期热压与 Mode B 阶段自愿交棒的最小上下文门槛 |
| `heavyCompactMinTokens` | `230000` | Mode B 活跃长任务强交棒提醒门槛（`140000–275000`） |
| `autoRelayEnabled` | `true` | 是否启用 Mode B 长任务趁热压缩与自动续跑接力 |
| `maxAutoResumesPerUserTurn` | `3` | 单次用户发言允许连续自动接力续跑的最大轮数 |

### 额度、熔断与界面

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `minQuotaPercent` | `25` | 最低剩余额度保护底线（百分比） |
| `costPerPingThreshold` | `0.002` | 单次保活消耗占当前剩余额度比例上限 |
| `hitRateThreshold` | `0.5` | 最低可接受缓存命中率 |
| `quotaSettleMs` | `25000` | 额度变动采信前的双采样沉降等待时间（毫秒） |
| `showCapsule` | `true` | 是否在聊天窗口挂载 Shadow DOM 悬浮控制台 |

环境变量 `EMBER_LOG_LEVEL=silent|error|warn|info|debug` 可控制 `stderr` 日志级别。

---

## 验证与隐私说明

```bash
npm test                     # 运行全量 350 项离线单测与 8 道性能/正确性门禁（零联网、零扣费）
node bin/ember.mjs check     # 校验规则文件行数预算（<= 50 行）与锚点/记忆槽容量上限
```

- **纯本地通信边界**：Sidecar 与生命周期钩子仅访问 `127.0.0.1`（本地 language server 与本地 `DevToolsActivePort`）及本机鉴权命名管道，运行时**零遥测、零后台外网请求**。
- **最小化落盘原则**：每次保活仅发送固定短句 `Reply OK only. Do not call any tools.` 并在读取用量后立即回滚；`state.json` 与 `audit.jsonl` 只记录脱敏计数、时间戳与去重模型配置，绝不写入提示词正文、代码内容、命令输出或账号凭据。

---

## 仓库结构与文档索引

```text
agy-ember/
├── assets/          # 双模 Shadow DOM 悬浮控制台前端 (capsule.js) 与图标
├── bin/             # IPC 优先的 CLI 入口 (ember.mjs)
├── docs/            # 架构说明、本地 RPC 实测协议与安全矩阵
├── hooks/           # PreInvocation 信箱恢复钩子与 Stop 命名管道唤醒钩子
├── rules/           # 精简记忆锚点与双模接力宪章 (AGENTS.md <= 50 行)
├── scripts/         # 清单校验基线
├── sidecars/        # Antigravity 无头常驻 sidecar 入口与配置
├── skills/          # 按需加载技能 (anchor-pivot 路线切换 / anchor-review 错题质检)
├── src/             # 调度器、TTL 学习、额度、原子信箱、语义记忆、IPC、CDP 与视图模型
├── tests/           # 离线单测、锚点集成测试与 8 道性能门禁套件
└── CHANGELOG.md     # 版本演进记录
```

---

## 维护者与许可

- **作者与维护**：[luck7x](https://github.com/luck7x)
- **开源许可**：[MIT License](LICENSE)
- **致谢说明**：本项目在缓存失效窗口估计与沉降额度熔断上参考的同行开源工作均逐项记载于 [NOTICE](NOTICE)。欢迎提交 Issue 或 Pull Request。
