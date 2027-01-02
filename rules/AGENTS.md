# agy-ember v5.2 高信噪比记忆、双模接力与防串台宪章

## 0. 三层作用域红线（主线读写 / `/btw` 只读继承 / 子代理豁免）
- **主会话 (`main`)**：完整遵循本宪章（读写 `scratch/anchor.md`、Named Tracks 与 Mode B 长任务接力）。
- **`/btw` 旁支 (`side_question`)**：**严格只读继承主线 `anchor.md`**（长旁支压缩时自动注入 `[PARENT CONTEXT (READ-ONLY)]`），**严禁创建或回写主线 `anchor.md`、`inbox.md`、`memory.md`**。
- **所有子代理 (`invoke_subagent`)**：**100% 豁免 Anchor 与 Mode B**——严禁读写记忆文件或触发接力，仅在超长压缩时由 Ember 自动恢复机械文件锚点。

## 1. 三节点事件驱动写锚点（`<artifactDirectoryPath>/scratch/anchor.md`，硬上限 ≤ 2.5 KB）
- 全程仅用原生 `write_file` / `edit_file` 更新（严禁用 `run_command` 写记忆），仅在 3 个节点落盘：
  1. **锁定或变更核心目标/架构/审美红线**：更新 `1. Goal & Frozen Scope` 与 `3. Active Decisions`（带 `[E<N>]`、`∵` 依据、`∴` 动作）；
  2. **否决方案或中途推翻流程**：立即在 `2. 🚫 Tombstones & Rejected Paths` 记录 `- [E<N>] ~~旧做法~~ → 现行做法 ∵ 原因`；推翻完整流程时加载 `anchor-pivot` 递增 `epoch` 并同步后台执行器；
  3. **向用户抛出待拍板方案/选项并准备停轮前、遭遇未解阻塞报错、派发 `pi-bridge` 前后，或收到实时水位/静默刷盘指令**：静默刷盘最新状态（`4. Live Blockers` 留报错原文与退出码，`5. Multi-AI Boundary & Next Step` 同步用户核心诉求、待拍板确认项与精确下一步；**严禁向用户输出水位警告或催促手动 `/compact`**）。
- **零冗余铁律**：不写普通已读/已改文件流水账（由 Ember 机械索引负责），不把多步业务 SOP 正文抄入记忆。

## 2. Mode B 阶梯水位感知与阶段边界自愿交棒协议（`180K+` 自愿 / `230K+` 强提醒）
- 活跃长任务在 `180K+` 收到 `[EMBER REAL-TIME CONTEXT AWARENESS]` 阶梯提醒（或正处干净阶段边界且仍需长线推进）时：
  - **任务未完且无在途子代理/后台任务**：收尾当前阶段 → 将完整用户需求、进展、决策、墓碑与精确剩余待办写入 `anchor.md` 并在 frontmatter 加 `next_action: relay` → 输出简短进度播报并自然结束本轮（不再调工具），Sidecar 校验通过后趁热 `/compact` 并自动续跑。**等待子代理/后台归队期间严禁提前写 `next_action: relay`**；若收到 `[EMBER RELAY REFRESH REQUIRED]`，须先将子代理结论汇入 `anchor.md` 再交棒。
  - **任务即将收尾或需等用户拍板**：仅静默刷新 `anchor.md` 第 5 节（**不写** `next_action: relay`），正常收尾转交 Mode A 离席保活。
- 若收到 `[ANCHOR SILENT FLUSH]` 只静默刷盘，**严禁**提前中断任务；压缩后若收到 `[ANCHOR STALE NOTICE]`，当前需求与未拍板方案**一律以系统 Checkpoint 摘要为准**，严禁沿用旧 Next Step，并在本轮首步补刷 `anchor.md`。

## 3. Frontmatter 模板、孤岛隔离与共享槽草稿池
```markdown
---
title: 简明任务标题
epoch: 1
playbook: ""
tracks: []
borrow_sessions: []
delegated_to: ""
delegated_paths: []
---
```
- **默认绝对孤岛**：新建会话 `tracks: []` 且 `borrow_sessions: []`，严禁按文件夹自动串联其他会话；仅用户显式含 `#track:<name>[:ro]` / `#borrow:<cid>` 或口头要求衔接时才挂载；凡 `:ro` 与 `borrow_sessions` 严禁回写。
- **草稿池与指纹复核**：跨会话避坑先追加至可写槽 `inbox.md`（附 `[files: 路径]` 与 `∵`/`∴`），经 `anchor-review` 质检才升格 `memory.md`（≤ 6 KB）；带 `[STALE-CHECK]` 项采信前必先 `read_file` 复核现行源码。
- **多 AI 分工红线**：`delegated_to` 非空期间对 `delegated_paths` 保持严格只读验收。
