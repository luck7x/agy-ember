---
name: anchor-pivot
description: 当用户中途推翻既有工作流、架构路线或审美方向时启用。执行单一真相源 SOP 热替换、Epoch 代次递增、Tombstone 物理分栏、冲突旧条 [superseded:E(N+1)] 降权，并强制同步后台常驻 pi-bridge（--interrupt 或 [EPOCH-PIVOT] 首行头），彻底消除新旧记忆打架与推理固着。
---

# `anchor-pivot`：流程推翻热替换与跨 Agent 代次同步协议

当用户在会话中途明确否决、推翻或切换原有方案/工作流时，**严禁只追加新指令而放任旧方案留在活跃上下文或后台 `pi-bridge` 会话中**（避免 MemTrapBench 推理固着导致新旧规则冲突）。请严格按以下 4 步当场落盘（压缩前必须完成）：

## 1. 流程 SOP 单一真相源热替换（Plane 2）
- 若推翻的是可复用多步业务流程（如 `academic-survey-review-zh` 等 `SKILL.md`），**直接用 `edit_file` 原地修改对应 `SKILL.md`**（或将彻底废弃的旧参考文档移入 `_archive/`）。
- **严禁**把多步业务 SOP 正文写进 `anchor.md` 或 Track `memory.md` 充当“第二份流程图”。

## 2. 本会话 `anchor.md` 代次递增与墓碑物理分栏（Plane 4）
使用 `edit_file` 更新 `<artifactDirectoryPath>/scratch/anchor.md`（保持总长 ≤ 2.5 KB）：
1. **递增代次**：将 Frontmatter `epoch: N` 更新为 `epoch: N + 1`（如 `1 -> 2`）。
2. **写入负向墓碑**：在 `## 2. 🚫 Tombstones & Rejected Paths (DO NOT REVERT)` 新增显式墓碑条：
   ```markdown
   - [E2] ~~旧方案/已废弃流程~~ → 现行新方案 `∵` 推翻原因或实测失败信号
   ```
3. **清理冲突旧决策**：在 `## 3. Active Decisions (Latest-Wins)` 中写入 `[E2]` 新决策，并将与之冲突的 `[E1]` 旧决策直接替换或打上 `[superseded:E2]`（钩子在恢复时会自动剔除含 `[superseded:*]` 的行）。

## 3. 已挂载可写记忆槽（Named Track）同步淘汰（Plane 3，仅限 `rw` 模式）
- 若当前 `anchor.md` 挂载了**可写**记忆槽（如 `tracks: [my-track]`，**不含** `:ro` 只读槽）：
  1. 将 `<PLUGIN_DATA>/anchor/tracks/<name>/memory.md` Frontmatter 的 `current_epoch` 递增至 `N + 1`；
  2. 在 `## 🚫 Workflow Tombstones` 记录一条带日期与 `[E<N+1>]` 的墓碑；
  3. 对 `## ⚡ Verified Gotchas` 中已被新路线推翻的冲突旧条，保留原行留痕并在标签处追加 `[superseded:E<N+1>]`（**读侧自动剔出热池，同时保留审计历史**）。
- 若记忆槽为 `:ro` 或属于 `borrow_sessions`，**严禁写回修改**。

## 4. 强制同步后台常驻 `pi-bridge`（本机 Pi / 远端 VPS Claude Code）
由于 `pi-bridge` 与当前 Antigravity `Conversation ID` 一对一持久绑定热复用，主会话推翻方案后**必须同步刷新后台执行器上下文**：

1. **后台正在按旧方案执行任务中** → 立即发送 `--interrupt` 强行掐断旧任务并注入新代次指令：
   ```powershell
   # 本机 Pi
   node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --session <Conversation-ID> --interrupt "[EPOCH-PIVOT E<N+1>] 旧方案已作废：~~<旧方案>~~ → 改用 <新方案>（原因：<原因>）。请立即丢弃旧路线中间假设，按新方案执行：..."

   # 远端 VPS Claude Code
   node "$HOME/.gemini/config/plugins/pi-bridge/bin/pi-send.mjs" --claude --session <Conversation-ID> --interrupt "[EPOCH-PIVOT E<N+1>] 旧方案已作废：~~<旧方案>~~ → 改用 <新方案>（原因：<原因>）。请立即按新方案执行：..."
   ```
2. **后台当前空闲、准备下一次派单时** → 必须在下一次 `pi-send.mjs` 消息的**第一行**携带 `[EPOCH-PIVOT E<N+1>]` 声明头：
   ```text
   [EPOCH-PIVOT E<N+1>] 路线变更声明：已彻底废弃 ~~<旧方案>~~，现行唯一标准为 <新方案>（∵ <原因>），严禁沿用此前会话中的旧计划或旧路径。
   任务目标：...
   ```
3. 同步更新 `anchor.md` Frontmatter 的 `delegated_to` 与 `delegated_paths`，确保多 AI 读写边界与新代次一致。
