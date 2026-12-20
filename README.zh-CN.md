# agy-ember

[English](README.md) | 简体中文

面向 Antigravity 的上下文 KV 缓存保活、趁热压缩与断点续传插件。

长对话每一轮都会重发完整上下文前缀。只要还在服务商的缓存窗口内，命中的前缀只按缓存价计费；一旦离开几十秒到几分钟再回来，缓存冷却，下一句就会触发全量冷读。如果此时再执行 `/compact`，压缩本身也会按全价重算一遍。

`agy-ember` 按**时间预算**处理这件事：在你停止操作后于缓存窗口内用极短的回滚请求维持热度，在预算快结束时趁缓存仍热触发一次压缩，并在压缩前把文件路径、行号和命令输出摘要落盘，下次回来时通过一次性 `systemMessage` 恢复工作现场。

- 零外部依赖：纯 Node.js（>= 22）ESM，不引入 npm 包，不启动 MCP server
- 常规对话零前缀开销：不塞入规则文件或冗余工具定义，仅在冬眠恢复后首轮注入一次紧凑索引
- 明确的用户主权：从不修改 `~/.gemini/config/config.json`，安装后需显式启用并武装才开始工作

---

## 目录

- [安装与上手](#安装与上手)
- [自动更新](#自动更新)
- [核心机制](#核心机制)
- [悬浮胶囊与原生面板](#悬浮胶囊与原生面板)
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

部署完成后：

1. 打开 **Antigravity → Plugins**，启用 **agy-ember**。
2. 设置默认保活时间预算并武装插件：

```bash
node bin/ember.mjs warm 45
```

> **说明**：只要插件目录出现在 `~/.gemini/config/plugins/agy-ember`，Antigravity 就会拉起 sidecar 进程。为避免刚装完就消耗额度，新状态默认 `armed: false`——在收到 `warm`、`on` 或面板「开启」指令前，调度器不会向 language server 发送任何付费请求。

---

## 自动更新

`agy-ember` 内置轻量级 GitHub 版本检测与就地更新机制：

- **后台检查**：sidecar 每 6 小时静默查询一次 `luck7x/agy-ember` 公开 Release / Tag 元数据（可在设置中关闭 `autoUpdateCheck`）。
- **界面提示与一键更新**：发现新版本后，悬浮胶囊会显示 `可更新` 角标，展开卡片顶部会出现更新条；点击 **「立即更新」** 后会自动拉取新版本、覆盖部署到插件目录，并重启 sidecar（页面内的胶囊随后自动热替换，无需重启 Antigravity）。
- **命令行更新**：

```bash
node bin/ember.mjs update --check   # 仅检查是否有新版本
node bin/ember.mjs update           # 拉取并更新本地插件
node bin/ember.mjs update --force   # 强制从 GitHub 归档包覆盖部署
```

更新器会区分安装来源：若 `.ember-install.json` 指向干净的本地 Git 仓库，优先执行 `git pull --ff-only` 后同步部署；若为压缩包下载或无 `.git` 目录，则直接拉取官方 `.tar.gz` 归档包在内存中校验解压后写入插件目录（保留 `plugin_data/agy-ember/` 下的个人配置与历史记录）。

---

## 核心机制

```text
  ACTIVE ──(停止输入且 ctx >= 120K)──▶ WARM ──(每 ttl * 0.85)──▶ ping ─▶ revert
    │                                   │
    │                                   └──(窗口末段且 ctx >= 180K、缓存仍热)──▶ PREHEAT_COMPACT ──▶ HIBERNATING
    └──(触发熔断)──▶ TRIPPED                                                                           │
                                                                                                      ▼
                                                                                     handoff/<cid>.json + .md
                                                                                   (恢复对话时一次性注入索引)
```

1. **按时间而非次数保活**：用户发完消息、Agent 真正进入 `IDLE`（以服务端 `finishedGeneratingAt` 为锚点）才开始计算空闲时长，默认为 **45 分钟**，并支持在主卡片上针对左/右分屏窗口单独设置时长。
2. **模型独立 TTL 学习与请求模板重放**：每个模型维护独立的学习桶（`state.learners[model]`），内置不同模型家族的起步值、下限地板与上限，避免单次冷副本抖动把长窗口模型拖垮；同时捕获页面真实请求模板并在保活请求时原样重放，保证系统前缀、工具列表与思考档位字节级一致。
3. **三层熔断保护**：
   - **额度底线**（`minQuotaPercent`，默认 25%）：优先取模型自身、5 小时桶与 7 天桶的最低可用额度；对无明细读数的 Workspace / Team 托管账号不误判旧版占位额度，仅在真实触发上游 `429` 限流时介入保护。
   - **单次边际成本**（`costPerPingThreshold`，默认 0.2%）：在额度读数沉降稳定（双采样一致）后再判断是否发生按全价计费的冷读，高命中低新增请求不会被同账号下其它对话的额度波动误伤。
   - **命中率下限**（`hitRateThreshold`，默认 50%）：低于阈值判定保活失效，停止继续消费并保留现场。
4. **趁热压缩与断点交接**：预算窗口即将关闭且上下文达到门槛时，趁缓存还热执行 `/compact`（需观测到 `CHECKPOINT` 步骤才算完成）；若上下文超过 `320K` 且静置 6 分钟也会提前快压。压缩前生成不超过 300 字符的断点索引，由 `PreInvocation` hook 严格注入一次。

---

## 悬浮胶囊与原生面板

两套前端共享 `src/ui-state.mjs` 视图模型，状态完全同步：

- **悬浮胶囊（Shadow DOM）**：通过 DevTools 协议被动附着在聊天页面中，与宿主样式隔离，支持拖拽、四角吸附定位（跨端口重启自动恢复位置与展开状态），并随当前聚焦的分屏窗口实时切换。
- **原生侧边面板（Aux Pane）**：由 sidecar 本地 HTTP 端口直接提供（`ember ui --serve` 可独立调试），在未开启 DevTools 端口或远程会话场景下作为兜底。

常见胶囊状态：

| 胶囊显示 | 含义 |
| :--- | :--- |
| `保温 38分 · 235K · 99%` | 当前会话处于保活窗口内，附带最近一次缓存命中率 |
| `27K · 余温 03:40` | 未达保活门槛，但缓存仍在自然热期内 |
| `27K · 🔥后台1` | 本窗无需保活，后台仍有 1 个长会话正在保温 |
| `已暂停 · 额度 11%` | 触发熔断保护，需人工解除或等待新对话恢复 |
| `可更新` 角标 | 检测到 GitHub 有更高版本，点击展开即可一键更新 |

---

## 命令行参考

`sidecar` 与命令行调度器共用 `ember.lock` 文件锁，不会重复发送请求。

```text
ember status [--json]                  查看当前保活池、断点与更新状态
ember warm [分钟] [--conversation id]   设置默认时长并武装调度器
ember hibernate [--conversation id]    立即保存断点并进入休眠
ember handoff [id] [--refresh]         查看或重新提取断点索引
ember daemon [--once]                  在前台运行调度循环
ember on | off                         开启或关闭所有付费保活动作
ember config [key=value ...]           读取或修改持久化配置
ember clear-trip                       清除当前挂起的熔断标记
ember audit [-n 20]                    查看最近的付费与保护审计记录
ember install [--dry-run]              部署文件到 Antigravity 插件目录
ember update [--check] [--force]       检查更新并升级插件
ember ui [--json]                      探测页面胶囊挂载健康度
ember ui --serve [--port 17381]        通过纯 HTTP 预览控制台面板
```

---

## 配置项归档

所有常用设置均可直接在 UI 右上角「⚙ 设置」中调整，也可通过 `ember config` 修改：

### 保活与压缩

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `targetWarmMinutes` | `45` | 全局默认保活时长预算（分钟） |
| `warmMinTokens` | `120000` | 上下文低于该 token 数不自动保活 |
| `maxConcurrentSessions` | `0` | 同时保活会话数上限（`0` 表示不限制，全部守护） |
| `hotCompactEnabled` | `true` | 是否启用到期趁热压缩 |
| `hotCompactMinTokens` | `180000` | 到期压缩的最小上下文门槛 |
| `heavyCompactMinTokens` | `320000` | 超大上下文提前快压门槛 |
| `heavyCompactIdleMinutes` | `6` | 触发超大上下文快压前的静置时间（分钟） |

### 额度与熔断

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `minQuotaPercent` | `25` | 最低剩余额度保护线（百分比） |
| `costPerPingThreshold` | `0.002` | 单次 ping 扣费占剩余额度比例上限 |
| `hitRateThreshold` | `0.5` | 最低可接受缓存命中率 |
| `quotaSettleMs` | `25000` | 额度变动采信前的沉降等待时间（毫秒） |

### 界面与更新

| 配置键 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `showCapsule` | `true` | 是否在聊天页显示悬浮胶囊 |
| `autoUpdateCheck` | `true` | 是否每 6 小时自动检查 GitHub 新版本 |

环境变量 `EMBER_LOG_LEVEL=silent|error|warn|info|debug` 可控制 `stderr` 日志输出级别。

---

## 验证与隐私说明

```bash
node --test "tests/*.test.mjs"   # 350+ 离线单测（不联网、不消耗额度）
node bin/probe-ls.mjs            # Antigravity 客户端升级后校验本地 RPC 契约
```

- **本地对话隐私**：插件主调度只连接 `127.0.0.1` 的本地 language server，每次保活仅追加固定短句 `Reply OK only. Do not call any tools.` 并在读取用量后回滚。`state.json` 与 `audit.jsonl` 不记录提示词正文、文件内容、命令输出或账号凭据。
- **网络访问边界**：唯一出站请求是 `src/update.mjs` 向 GitHub 公开接口拉取版本号与发布包，请求中不携带任何机器指纹、会话 ID 或额度信息；设为 `autoUpdateCheck=false` 后可彻底禁用自动外联。

---

## 仓库结构与文档索引

```text
agy-ember/
├── assets/          # 悬浮胶囊前端 (capsule.js) 与图标
├── bin/             # CLI 入口 (ember.mjs) 与本地契约探针 (probe-ls.mjs)
├── docs/            # 设计与协议文档
│   ├── ARCHITECTURE.md   # 状态机与数据流细节
│   ├── PROTOCOL.md       # 实测本地 RPC 与额度结构记录
│   └── SAFETY.md         # 资金与隐私安全矩阵
├── hooks/           # PreInvocation 断点注入钩子
├── scripts/         # 上游基线比对脚本
├── sidecars/        # Antigravity sidecar 守护进程封装
├── src/             # 核心调度、TTL 学习、额度、更新与 UI 视图模型
├── tests/           # 全量离线单元测试
└── CHANGELOG.md     # 版本更新日志
```

---

## 维护者与许可

- **作者与维护**：[luck7x](https://github.com/luck7x)
- **开源许可**：[MIT License](LICENSE)
- **致谢说明**：本项目在缓存失效窗口估计与熔断思路上参考了公开同行仓库，具体归属与版权保留逐项列于 [NOTICE](NOTICE)。欢迎提交 Issue 或 Pull Request 一起改进。
