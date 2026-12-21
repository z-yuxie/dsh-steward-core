# @local/dsh-steward-core

极简零依赖的 DeepSeek Harness（`~0.3.0-rc.4`）跨会话记忆、踩坑沉淀与跨家族剥离 CoT 盲审门控插件（`v0.2.0`）。

- **零外部运行时依赖**：纯现代 ESM `.js` + `// @ts-check` JSDoc，直接使用 Node `v24.22.x` 原生 `node:sqlite`。
- **单库双态**：宿主插件仅做零 LLM 轻量注入与严格隔离的候选采集；所有生命周期收敛、评估审批与盲审包生成均在离线 CLI 完成。

## 安装（Windows Desktop）

> **前置要求**：使用 `--profile desktop` 安装前，必须**先启动一次 DeepSeek Harness Desktop 完成 profile 初始化，然后完全退出 Desktop**，再执行安装命令。

```powershell
D:\DevTools\DSH\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add D:\Projects\Local\dsh-steward-core
```

默认数据库位置：

- 环境变量 `DSH_STEWARD_DB` 优先；
- 否则为 `<DSH_HOME || ~/.dsh>/steward/memory.db`。

## v0.2.0 安全默认配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `capturePitfalls` | `false` | 默认关闭自动工具报错采集。开启后仍先经 `redactSecrets` 对 Bearer/Basic/URL 凭据/query token/CLI 标志/环境变量/`sk-`/JWT/PEM 私钥脱敏后再落盘 |
| `allowGlobalRead` | `false` | 默认严格按工作区（`ws:<basename>-<hash8>`，基于向上查找 `.git` 根并统一小写与正斜杠规范化）或会话（`session:<id>`）隔离，禁止跨项目读写与隐式共享 `'global'` |
| `reviewerPreset` | `'steward-blind-reviewer'` | 内置零写、零 Shell、零网络只读子代理预设（由 `cordis.patch.yml` 注册）；若预设未注册，盲审直接 fail-closed 返回 `verdict: 'ERROR'` |
| `reviewerModels` | `[]` | 异构审校模型列表（如 `['anthropic/claude-sonnet-4', 'openai/gpt-5']`）；未配置跨家族模型且未显式传 `allowSameFamily: true` 时返回 `verdict: 'INCONCLUSIVE'` |
| `allowedModels` | `[]` | 可选审校模型白名单；非空时仅允许白名单内的 `reviewerModels` 参与盲审 |

配置示例（在 Cordis 配置或 `cordis.patch.yml` 中覆盖）：

```yaml
config:
  capturePitfalls: false
  allowGlobalRead: false
  reviewerPreset: steward-blind-reviewer
  reviewerModels:
    - anthropic/claude-sonnet-4
    - google/gemini-2.5-pro
  allowedModels:
    - anthropic/claude-sonnet-4
    - google/gemini-2.5-pro
```

## 宿主插件暴露工具

所有工具均设置 `deferLoading: true`，按需加载：

| 工具 | 作用 |
| --- | --- |
| `steward_search` | 深度混合检索本地记忆与技能（FTS5 + bigram + 2 跳标签传播）；严格受 `allowedScopesFor(callerScope)` 约束，跨 scope 查询返回 `denied: true` |
| `steward_load` | 按 `id` 读取单条完整记忆或技能；若目标条目不在允许的 scope 内返回 `{ found: false, entry: null, denied: true }` |
| `steward_propose` | 向当前 `callerScope` 提交候选条目（**强制 `status: 'candidate'`**，禁止直写 `active` 与跨项目写入）；已有非 `candidate` 条目直接拒绝降级且零元数据改动 |
| `steward_blind_review` | 通过只读 `spawn` 子代理（绝不使用 `acp`）执行无父历史跨家族盲审；缺失只读预设返回 `ERROR`，无跨家族模型且未传 `allowSameFamily: true` 返回 `INCONCLUSIVE`；无 `subagents` 服务则返回脱敏审查包 |

## 离线复盘 CLI（`steward-core`）

可直接通过 `node src/cli.js` 或链接后的 `steward-core` 运行，支持全局 `--db <path>` 覆盖数据库路径：

```powershell
# 查看健康状态、FTS 模式与条目统计
steward-core status

# 实测检索与退化层级
steward-core search "sqlite wal" --scope global --top-k 5

# 批量导入 SKILL.md 目录
steward-core import-skills D:\Projects\GitHub\deepseek-harness\.agents\skills --scope global --status active

# 离线睡眠维护（衰减/归档 + 标签残差重算）
steward-core sleep --days-stale 30 --days-archive 90

# 候选审批（仅允许 candidate，或 --force 配合 disputed；严禁复活 archived/superseded）
steward-core pending
steward-core approve <id> --eval eval.json --require-eval
steward-core reject <id>

# 原子覆写旧规则
steward-core supersede <oldId> --kind rule --title "新规则" --content "新内容"

# 写入稳定时间线骨架摘要
steward-core add-digest --scope global --period 2026-W51 --summary "本周核心架构决策..."

# 生成物理剥离 <think>/CoT 的盲审包 JSON
steward-core review --goal "核验 SQLite WAL 改动" --git-diff --rubric "安全;并发;最小改动"
```

`approve <id> --eval <jsonFile> [--require-eval] [--force]` 规则：

- 仅允许审批 `candidate` 条目（或配合 `--force` 审批 `disputed`）；**严禁复活 `archived`/`superseded`**。
- 使用 `--require-eval` 时必传 `--eval`，且 JSON 中必须至少绑定 `entryId` 或 `sha256` 之一并与目标条目精确匹配。
- `eval` JSON 必须包含 `passed: true` 或 `candidateScore >= baselineScore` 且无 `passed: false`，否则以非零退出码拒绝。

## 设计边界

1. **绝不修改 `tools/pre-execute` 参数**：`tools/result` 监听默认关闭且严格只读，开启后仅在 `isError === true` 时记录经脱敏去重的 `candidate` 踩坑。
2. **严格工作区/会话隔离**：基于 `workingDirectory`（向上查找 `.git` 根并规范化）生成 `ws:<name>-<hash>`，无 `cwd` 时退化为 `session:<id>`，盲审子代理返回 `null`（零记忆注入），绝不跨项目隐式共享 `'global'`。
3. **官方 `runtime-context` 注入与不可信边界**：仅从 `agent/pre-step` 的 `payload.messages` 中提取 `source.kind === 'user'` 的人类查询（屏蔽 `runtime-context` 等非人类消息），通过官方 `source: { kind: 'runtime-context', form: 'snapshot', sections }` 合并或创建快照并做跨轮持久化去重；所有召回内容均包裹 `<steward-memory trust="reference-only">...</steward-memory>`。
4. **跨家族 fail-closed 盲审**：物理剥离 `<think>`/`<thinking>`/`<reasoning>`、reasoning 代码块、`rawTranscript`、`authorCoT`、`selfDefense` 等字段；任一 finder/verifier 异常或 JSON 解析失败返回 `ERROR`；任何未获 verifier 明确证伪（`grounded: false` + 非空 `reason`）或锚点不符的 finding 归入 `unverified` 并触发 `INCONCLUSIVE`（绝不静默 `PASS`）。
5. **严格 LIFO 卸载**：打开 SQLite、注册 `systemPrompt.section`/`systemPrompt.context`、事件钩子与 4 个工具折叠在单个 Cordis generator `ctx.effect` 内，每一步 cleanup 均独立容错隔离。

## 测试

```powershell
node --test test/plugin-review.test.js test/dsh-host.integration.test.js
```
