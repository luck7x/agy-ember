# agy-ember

**按时间预算给 Antigravity 对话的 KV 缓存保温，趁缓存还热时压缩，冬眠前落盘一份无损的
文件/命令断点索引。**

一个 Node sidecar + 一个 20 行的生命周期 hook。不用 CDP、不碰 DOM、不注入 CSS、不开 MCP、
不做 Web UI，**普通一轮对话给 system prompt 增加 0 字节**。

```
ember status        # 谁在保温、谁在冬眠、谁被熔断
ember warm 45       # 唯一需要你设的数字：时间预算（分钟）
```

---

## 为什么做这个

长对话每轮都要把整个前缀重新发给模型。服务商缓存这个前缀，所以 30 秒前说过的对话比 1 小时前
说过的便宜一个数量级。两件事会毁掉它：

1. 你离开的时候缓存过期了，下一句话付一次全量冷读；
2. 压缩发生在缓存死掉**之后**，于是压缩本身又付一次全量冷读。

agy-ember 用时钟而不是次数来修这两件事：在缓存窗口内追加一条极短消息、读真实 token 用量、再把
它回滚。等预算窗口快结束时，趁缓存**还热**就压缩，然后写断点索引、进入休眠。

## 它明确不做的事

| 不做 | 原因 |
| :-- | :-- |
| DOM / CSS / 渲染层注入 | 需要 CDP，与其它插件抢资源，每次 UI 更新都可能失效 |
| MCP server | 会给每个请求增加工具定义——正是本项目要省掉的那部分开销 |
| `has_web_ui: true` / iframe | 占掉别的插件要用的 aux pane；`ember status` 够用 |
| 改 `~/.gemini/config/config.json` | 启用插件是用户在 UI 里的动作 |
| 你正在打字时 ping | 对话处于 `RUNNING`，ping 会和模型抢同一轮 |
| 窗口关闭后压缩 | 缓存已死，压缩比不压缩更贵 |
| 多账号 / SSH / 代理 / i18n / 记忆 / 子代理 | 与缓存经济学无关 |

## 工作原理

```
        ┌─────────────────────────── 同一时间只保温一个对话 ───────────────────────────────┐
        │                                                                                  │
  ACTIVE ──你停止输入且 ctx ≥ 120k──▶ WARM ──每 ttl×0.85──▶ ping ─▶ revert ──▶ WARM
        │                              │                                               │
        │                              └── 窗口最后 15% ──▶ PREHEAT_COMPACT ──▶ HIBERNATING
        │                                   （ctx ≥ 180k 且缓存仍热）                     │
        └── 熔断 ──▶ TRIPPED   （清除前不再花钱）                                          │
                                                                                          ▼
                                                                  handoff/<cid>.json + .md
                                                                  一次性 systemMessage
```

1. **廉价观测**：`GetAllCascadeTrajectories` 全库约 5 KB，带 `stepCount`/`status`/
   `lastUserInputTime`。完整 trajectory（132 步约 1.6 MB）只在"接入对话"时读一次，绝不进循环。
2. **ping**：追加一条固定短句（`Reply OK only. Do not call any tools.`），并带上该对话自己的
   `cascadeConfig`。只在尾部追加，不可能让前缀失效。
3. **回滚**：`RevertToCascadeStep` 回到 ping 前的步号，再核对 `stepCount`。回滚失败是卫生问题、
   不是缓存问题，所以重试 2 次后记 `dirtyTail` 收工，不升级处理。
4. **读用量**：`GetCascadeTrajectorySteps` 只取尾部（约 6 KB），拿
   `metadata.modelUsage` 的 `inputTokens` / `cacheReadTokens`——ping 的真实成本。
5. **熔断**：三档从硬到软——月度额度地板（25%）、单次边际成本（占剩余额度 0.2%）、缓存命中率
   （<50%）。额度差值只在间隔 25 秒的两次读数一致时才采信。
6. **压缩**：这个版本没有 `CompactConversation` RPC，唯一路径是系统 slash command，按输入框
   的原始形状发送。成功必须有 `CHECKPOINT` 步骤——否则如实报失败，绝不盲目重试。
7. **断点索引**：`VIEW_FILE` / `RUN_COMMAND` / 编辑步骤里带路径、行号、cwd、退出码。它在压缩**之前**
   就写盘（将来 LS 若在 checkpoint 后裁剪旧 steps，压缩前的行号也 100% 拿得到），渲染成 ≤300 字的
   `systemMessage`，通过 `PreInvocation` hook **只注入一次**，另附一条只有你能看到的
   `metadata.user_markdown`。
8. **空闲计时起点**：用户发消息不启动窗口——长工具链运行期间缓存是 Agent 自己在刷新，所以窗口从
   Agent 真正落定 IDLE 那一刻起算。落定时从尾部重新读一次上下文规模、模型与 cascadeConfig
   （约 6 KB + 一条 generator 记录），因为对话可能已经长过保温阈值，或者用户中途换了模型。
9. **按模型分桶 TTL**：每个模型独立一份学习器（`state.learners[model]`），给 Carbon 保温不会把
   Neon 的估计拉低。首次观测前各用各的初值——Carbon 120 s、Neon 204 s、其余 300 s，档位最高到
   1 小时以支持显式缓存模型。

## 可视化：悬浮胶囊 + 原生面板

两个界面，共用同一份视图模型（`src/ui-state.mjs`），所以永远不会不同步。

**悬浮胶囊**跑在聊天页面里：只有 `<div id="ember-capsule-host">` 加一个
`attachShadow({mode:'open'})` 根节点，别的什么都没有。不注入全局样式、不占宿主类名、不动
React 树、不改 `.lnk`。只在检测到 `DevToolsActivePort` 且存在聊天页面时被动附着，页面刷新后靠
`Page.addScriptToEvaluateOnNewDocument` 自动重挂。

```
● 保温 38分 · 235K · 99%   +1      ← 这个会话在保活，后台还有 1 个
● 27K · 余温 3:40                 ← 小会话，缓存还热，什么都不用做
● 27K · 免保                      ← 小且已冷却
● 27K · 🔥后台1                   ← 小、冷，但后台有一个长会话在保活
● 已暂停 · 额度 11%               ← 熔断
● 保活已关                        ← 已关闭
```

- 视图**跟着窗口走**：hook `history.pushState`/`replaceState` + 监听 `popstate` + 每 350ms 巡检
  pathname，侧边栏切会话后不到 1 秒胶囊就变——sidecar 收到 `view` 会立刻轻量拉一次该会话尾部，
  返回它真实的 K 数与缓存余温
- 可拖到任意位置（坐标存 `localStorage`），点击原地展开，可折叠成迷你火苗圆点
- 倒计时每秒本地跳动，sidecar 每约 3 秒推送真实状态

**原生面板**是同一份内容的 Aux Pane 视图（`has_web_ui: true`，
`SIDECAR_UI_ENTRYPOINT_AUX_PANE`），由 sidecar 自己的端口提供。CDP 不可用、远程会话或加固构建
下它就是兜底。

两个界面都提供：

- **主视图**：本窗这条会话——标题、`Neon High · 额度 59%`，以及三个大数字：当前上下文（带
  `已压缩 · 免保活` / `已达标 · 保活中`）、缓存状态（`热 · 3:42后过期` / `98%命中 · 2:10后续命` /
  `已冷却`）、保活剩余（`38:15 / 45分` 或 `无需保活`）；下方 1~2 个真正有用的按钮
  （立即趁热压缩休眠 / 暂停此会话 / 强制保活此会话 / ⚡ 解除暂停恢复保活），以及后台保活池
  `正在保活的会话 (N/3)`（每行可单独停止）
- **⚙ 设置**：保活时长（15/30/45/60/90分 + 输入）、自动起跳门槛（K）、同时保活上限（1–5）、
  到期趁热压缩（琥珀拨动开关 + K）、最低额度底线（滑块 + 联动数字框）、高级阈值、胶囊开关，
  以及最近 5 条**花钱或保护**动作（只有续命 / 压缩 / 冬眠 / 熔断，不再有内部流水账）
- 浮窗固定 352px 宽、`overflow-x: hidden`、所有 flex/grid 子项 `min-width: 0`、极细暗金滚动条：
  结构上就不可能出现横向滚动

### 为什么用 CDP 绑定而不是 HTTP

渲染页是 `https://127.0.0.1:50812`。本机实测它的 CSP 只有 `frame-ancestors 'self' …`，没有
`connect-src`/`default-src`，因此回环地址的 HTTP 调用其实不会被拦（回环也免于混合内容拦截）。
我们仍然用 `Runtime.addBinding` + `Runtime.evaluate`，因为它严格更优：一条 WebSocket、页面零轮询、
零 CSP 面，而且注入 UI 本来就要用这条通道。

```bash
node bin/ember.mjs ui            # CDP 发现 + 每个聊天页的胶囊健康状态
node bin/ember.mjs ui --serve    # 纯 HTTP 提供面板（不需要 Antigravity）
```

## 安装

```bash
node bin/ember.mjs install          # 部署到 ~/.gemini/config/plugins/agy-ember
```

然后在 Antigravity → Plugins 里启用 **agy-ember**，并手动武装一次：

```bash
node bin/ember.mjs warm 45          # 武装 ember 并设置时间预算
```

**装好不等于武装。** 插件目录一存在，Antigravity 就会把 sidecar 拉起来，所以未武装的 ember 完全
不碰 language server——它只是空转并打一行日志提醒你去武装。你不开口，它不花一分额度。
`ember off` 会重新解除武装。

本项目永不修改 `config.json`。

环境要求：Node ≥ 22、Antigravity 2.38.0（`docs/PROTOCOL.md` 里每条契约都是这个版本实测的）。
零运行时依赖。

## 命令行

```
ember status [--json]                 谁在保温 / 冬眠 / 被熔断
ember warm [分钟] [--conversation]     设置时间预算并重新武装窗口
ember hibernate [--conversation]      立即停止并写断点索引
ember handoff [id] [--refresh]        打印或重新生成断点索引
ember daemon [--once]                 在当前终端跑调度器
ember on | off                        开启 / 关闭全部付费动作
ember config [key=value ...]          查看或修改配置
ember clear-trip                      解除熔断
ember audit [-n 20]                   最近的付费动作（只有 id 和数字）
ember install [--dry-run]             部署插件
ember ui [--json]                    实时聊天页上的胶囊健康检查（CDP，只读）
ember ui --serve [--port 17381]      纯 HTTP 提供面板
```

sidecar 与 `ember daemon` 共用同一把文件锁，两个同时跑也不会重复花钱。

## 配置

| 键 | 默认 | 含义 |
| :-- | :-- | :-- |
| `targetWarmMinutes` | `45` | 保温的额度预算上限，不是承诺 |
| `warmMinTokens` | `120000` | 比这更小的对话不值得保温 |
| `hotCompactEnabled` | `true` | 在窗口末段趁热压缩 |
| `hotCompactMinTokens` | `180000` | 且上下文达到这个规模才压缩 |
| `maxConcurrentSessions` | `0` | 同时保活多少个对话——`0` = 不限（所有达标且活跃的会话），`1`–`10` 才限制数量 |
| `minQuotaPercent` | `25` | 月度地板，低于它一律不 ping |

> 地板看的是**当前对话模型自己的** `clientModelConfigs[].quotaInfo.remainingFraction`。
> `planStatus.availablePromptCredits` 那一对在 Antigravity 2.0 上是静态占位值，只有所有模型都不报
> 比例时才会回退到它。模型可读名取自 `clientModelConfigs[].label`——轨迹里只有
> `MODEL_PLACEHOLDER_M532` 这类枚举名。

熔断不是"一碰就死"：`budget_floor` 在模型真实额度回到地板以上时自动解除（换号或调低滑块），
`cache_miss` 在你下一句话后自动解除，只有 `marginal_cost` 需要手动清理。**切换账号**会自动清掉旧号
造成的熔断，并暂停 ping 直到你亲自发出第一句话把新缓存热起来；上下文超过 ~300K 且连你自己的连续
发言都命中不了缓存时，会提示 `建议 /compact` 而不再盲发 ping。
| `costPerPingThreshold` | `0.002` | 单次 ping 花掉剩余额度 0.2% 以上 = 被按全价计费 |
| `hitRateThreshold` | `0.5` | 缓存命中率低于它说明这次 ping 什么也没热到 |
| `quotaSettleMs` | `25000` | 额度结算延迟，两次读数一致才采信 |
| `ttlFallbackMs` | `300000` | 无观测模型的起始 TTL（Carbon 120 s、Neon 204 s 已内置） |

| `showCapsule` | `true` | 是否在聊天页显示悬浮胶囊 |

`EMBER_LOG_LEVEL=silent|error|warn|info|debug` 控制 stderr。所有日志走 stderr，stdout 留给
hook 和 CLI。

## 自己验证

```bash
node --test "tests/*.test.mjs"     # 259 个离线单测，不联网、不花额度
node bin/probe-ls.mjs              # 对本机 language server 的契约自检
node bin/ember.mjs status          # 调度器此刻的判断
node scripts/check-upstream.mjs    # 同行项目有没有学到新东西
```

Antigravity 升级后第一个该跑的是 `bin/probe-ls.mjs`：只读，按条列出 ember 依赖的每个契约。
`--write <对话ID>` 会真的走一次 ping+revert，因为要花额度，默认不跑。

## 隐私

任何内容都不离开本机。插件只访问 `localhost`，每次 ping 只发一句固定文本，审计日志只记 id、
token 数和决策，不记 prompt、文件正文或命令输出。细节见 `docs/SAFETY.md`。

## 许可证

MIT。借鉴同行的思路与阈值在 `NOTICE` 里逐文件标注。
