# @local/dsh-steward-core

极简零依赖的 DeepSeek Harness（`0.3.0-rc.4`）跨会话记忆、离线沉淀与独立跨家族剥离 CoT 审查插件（`v0.2.1`）。

- **零外部运行时依赖**：纯现代 ESM `.js` + `// @ts-check` JSDoc，直接使用 Node `v24.22.x` 原生 `node:sqlite`。
- **单库双态、克制边界**：宿主插件只做零 LLM 的**无状态单回合召回**、只读 `global` 共享骨架与严格隔离的工作区提案；所有生命周期收敛、评估审批与通用技能导入均在离线 CLI 完成。

## 安装

> **前置要求**：使用 `--profile desktop` 安装前，必须**先启动一次 DeepSeek Harness Desktop 完成 profile 初始化，然后完全退出 Desktop**，再执行安装命令（Windows 下使用 DSH 安装目录 `resources\runtime\cli\bin\dsh.cmd`）。

```bash
# 方式一：直接从 GitHub 安装
dsh plugin --profile desktop add github:z-yuxie/dsh-steward-core

# 方式二：从本地克隆路径安装（需使用绝对路径）
dsh plugin --profile desktop add /path/to/dsh-steward-core
```

默认数据库位置：

- 环境变量 `DSH_STEWARD_DB` 优先；
- 否则为 `<DSH_HOME || ~/.dsh>/steward/memory.db`。

## v0.2.1 核心配置与两层作用域模型

插件采用**两层正交作用域**：

- **`global`（只读共享层）**：存放由人类通过离线 CLI 维护的通用技能与时间线骨架，默认对所有工作区**只读可见，严禁任何前台 Agent 工具写入或修改**；
- **`ws:<basename>-<hash8>`（工作区私有层）**：基于 `workingDirectory` 向上查找 `.git` 根并规范化计算（与 CLI `scope --cwd` 共用同一函数），项目 A 与项目 B 严格读写隔离；无 `cwd` 时退化为 `session:<id>`。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enablePreStepRecall` | `true` | 无状态单回合召回：仅在人类新消息（`source.kind === 'user'`）命中时当轮附带 `<steward-memory trust="reference-only">` 参考消息，无缓存、绝不黏滞到下一轮 |
| `allowGlobalRead` | `true` | 工作区会话默认只读叠加 `global` 技能与骨架（`steward_propose` 仍严格禁止写入 `global`）；设为 `false` 则完全屏蔽 `global` |
| `reviewerPreset` | `'steward-blind-reviewer'` | 内置零写、零 Shell、零网络只读子代理预设（由 `cordis.patch.yml` 注册）；若未注册，审查 fail-closed 返回 `verdict: 'ERROR'` |
| `reviewerModels` | `[]` | 异构审校模型列表（如 `['anthropic/claude-sonnet-4', 'openai/gpt-5']`）；未配置跨家族模型时返回 `verdict: 'INCONCLUSIVE'` |
| `allowedModels` | `[]` | 可选审校模型白名单；非空时仅允许白名单内模型参与审查，过滤为空直接返回 `ERROR` |
| `allowSameFamilyAdvisory` | `false` | **仅限宿主配置的人类豁免开关**（已从模型工具参数中移除 `allowSameFamily`）。开启后无跨家族模型时允许同家族运行，但成功结果强制返回 **`verdict: 'ADVISORY_PASS'`**（绝不与跨家族 `PASS` 同名） |

```yaml
config:
  enablePreStepRecall: true
  allowGlobalRead: true
  allowSameFamilyAdvisory: false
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
| `steward_search` | 混合检索本地记忆与技能（FTS5 + bigram + 2 跳标签传播）；工作区可只读检索本工作区与 `global`，跨项目查询返回 `denied: true` |
| `steward_load` | 按 `id` 读取单条完整记忆或技能；跨项目条目返回 `{ found: false, entry: null, denied: true }` |
| `steward_propose` | 向**当前工作区**提交候选条目（**强制 `status: 'candidate'`**，禁止直写 `active`、禁止写 `global` 或其他项目）；已有非 `candidate` 条目直接拒绝降级且零元数据改动 |
| `steward_blind_review` | **独立结构化审查工具（非不可绕过的写操作硬门控）**。通过只读 `spawn` 子代理执行无父历史审查；模型无法自传 `allowSameFamily` 豁免。无跨家族模型且宿主未开 `allowSameFamilyAdvisory` 返回 `INCONCLUSIVE`；同家族降级无缺陷时返回 `ADVISORY_PASS` |

## 离线复盘 CLI（`steward-core`）

可直接通过 `node src/cli.js` 或链接后的 `steward-core` 运行，支持全局 `--db <path>` 覆盖数据库路径：

```bash
# 查看当前目录（或指定仓库）对应的精确工作区 scope
steward-core scope --cwd /path/to/repo

# 查看健康状态、FTS 模式与条目统计
steward-core status

# 批量导入通用技能（默认 global，所有工作区只读立即可搜）
steward-core import-skills ./.agents/skills --status active

# 或导入到指定工作区私有层
steward-core import-skills ./.agents/skills --cwd /path/to/repo --status active

# 检索（支持 --cwd 自动叠加 global，或 --scope 指定单一 scope）
steward-core search "sqlite wal" --cwd /path/to/repo --top-k 5

# 离线睡眠维护（衰减/归档 + 标签残差重算）
steward-core sleep --days-stale 30 --days-archive 90

# 候选审批（仅允许 candidate，或 --force 配合 disputed；严禁复活 archived/superseded）
steward-core pending --cwd /path/to/repo
steward-core approve <id> --eval eval.json --require-eval
steward-core reject <id>

# 原子覆写旧规则（不传 --scope / --cwd 时自动继承旧条目原 scope 与 kind）
steward-core supersede <oldId> --title "新规则" --content "新内容"

# 写入稳定时间线骨架摘要（global 骨架对所有工作区只读可见）
steward-core add-digest --period 2026-W51 --summary "本周核心架构决策..."

# 生成物理剥离 <think>/CoT 的盲审包 JSON
steward-core review --goal "核验 SQLite WAL 改动" --git-diff --rubric "安全;并发;最小改动"
```

## 设计边界与刻意不做

1. **移除前台原始命令行采集（`capturePitfalls`）**：正则黑名单脱敏永远无法彻底杜绝业务 token/私有 URL 泄漏，且 DSH 本身已记录完整会话日志。`v0.2.1` 直接移除 `tools/result` 前台报错采集监听，踩坑经验改由主动 `steward_propose` 或离线 CLI 录入。
2. **审查工具 ≠ 强制安全门控**：宿主内 tool 无法阻止未调用它的写操作；需要硬门控请绑定 Git hook / CI 或独立外层控制面。
3. **无状态单回合召回**：基于 DSH `MessageSourceMap` 原生可扩展 `source.kind` 语义，使用 `source: { kind: 'steward-core:recall', form: 'recall' }`，不再仿造 `agent-loop` 内部 `runtime-context` 私有格式，也不维护跨轮内存缓存，天然零黏滞；所有召回均包裹 `<steward-memory trust="reference-only">...</steward-memory>`。
4. **严格纵深隔离**：盲审子代理同时受 `steward-blind-reviewer`（`complete: true`, `includeRuntimeContext: false`, `allow: []`）与真实 `SubagentActivation.childId` 追踪（`blindReviewSessions`）双重隔离，零共享记忆注入。
5. **精确版本锁定与 LIFO 卸载**：`engines.dsh` 精确锁定已验证版本 `0.3.0-rc.4`；所有资源注册折叠于单个 Cordis generator `ctx.effect` 内。

## 测试

```bash
node --test
```

*(注：`test/dsh-contract.test.js` 是对齐 DSH `0.3.0-rc.4` 真实类型契约的本地模拟测试，并非真实 DSH 进程集成测试。)*
