---
name: anchor-review
description: 审阅命名记忆槽（Named Track）草稿池 inbox.md 中的待审经验，执行“错题三问”质检升格至 memory.md（≤ 6 KB），或对超限/含 [STALE-CHECK] 的 Track 记忆进行反过度剪枝瘦身。
---

# `anchor-review`：草稿池错题三问质检升格与 Track 记忆瘦身协议

为防止一次性报错、临时状态或个人局部习惯腐化跨会话共享记忆槽（`PLUGIN_DATA/anchor/tracks/<track-name>/memory.md`，硬上限 ≤ 6 KB），所有候选经验均须通过本技能质检并经用户拍板后方可转正。

## 1. 读取待审状态
使用原生 `read_file` 并行读取目标记忆槽（`<PLUGIN_DATA>/anchor/tracks/<track-name>/`）：
- `inbox.md`（待审草稿池）
- `memory.md`（现行正式记忆，检查当前字节数、是否有 `[STALE-CHECK]` 变动项或累积的 `[superseded:*]` 旧条）

## 2. “错题三问”硬质检标准（逐条判定 `转正 / 驳回 / 改归 Skill`）
对 `inbox.md` 中的每一条候选记录逐一核验以下 3 个问题（**任一不通过即禁止进入 `memory.md`**）：

1. **问复发性（非一次性噪声）**：
   - 该问题是否会在未来新会话中重复踩坑？（拼写笔误、偶发网络抖动、单次任务的临时进度一律**驳回**）。
2. **问可验证锚点（带 `[files: ...]` 与因果链）**：
   - 是否明确标出关联代码/配置文件 `[files: relative/or/abs/path]`（供钩子 `.fingerprints.json` 做 `statSync -> sha1` 读侧校验），且完整具备 **结论 + `∵` 根因 + `∴` 规避动作**？
3. **问职责边界（零 SOP 混入、零过度泛化）**：
   - 若本质属于多步业务操作流程（SOP），应**改归对应 `SKILL.md`**，绝不塞进记忆槽；若属于全局不可违背红线，应建议写入项目或全局 `AGENTS.md`。

## 3. 向用户汇报拍板清单
以精炼表格列出每条草稿的审阅结论（`建议转正` / `建议清理` / `建议迁入某 Skill`）及拟写入的标准化单行条目，格式如下：

```markdown
- `[YYYY-MM-DD]` `[P0|E<N>][files: path/to/file.mjs]` **核心避坑结论** `∵` 触发根因/反证 `∴` 确定性正确做法
```

## 4. 落盘转正与反过度剪枝瘦身（用户确认后执行）
1. **转正入槽**：用 `edit_file` 将获批条目写入 `anchor/tracks/<track-name>/memory.md` 的 `## ⚡ Verified Gotchas` 或 `## 🚫 Workflow Tombstones`，并从 `inbox.md` 移除已处理项。
2. **核查 `[STALE-CHECK]` 过期项**：对 `memory.md` 中关联文件已变更的条目，先 `read_file` 核对现行源码：
   - 仍成立但细节微调 → 原地编辑更新措辞（钩子下次读取会自动以新行哈希重置 `.fingerprints.json` 基线并清除告警）；
   - 已因架构重构失效 → 标 `[superseded:E<N>]` 或移出热区。
3. **6 KB 容量守恒与反过度剪枝底线**：
   - 当 `memory.md` 接近 `6 KB` 时，优先清理已标 `[superseded:*]` 的历史废条与完全重复项；
   - **反过度剪枝底线**：严禁为了追求极短字数而删掉活跃避坑条中的 `∵` 触发前提或 `∴` 边界条件（实证表明剔除条件子句会令模型误套规则导致表现下降）。
