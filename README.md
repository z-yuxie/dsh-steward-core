# @local/dsh-steward-core

极简零依赖的 DeepSeek Harness（`0.3.0-rc.4`）跨会话记忆、无工具 One-Shot 后台异步抽取（`ctx.llm.stream()`）、只读记忆验真/整理子代理与独立跨家族剥离 CoT 审查插件（`v0.4.2`）。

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

### 升级说明（`v0.3.1` → `v0.3.2`）

> **重要**：`v0.3.2` 在 `cordis.patch.yml` 的两个只读预设（`steward-memory-agent` 与 `steward-blind-reviewer`）中放行了 DSH `outputSchema` 必需的 **`structured_output`** 工具并补充了调用指令。升级后请重新应用插件补丁并重启 Desktop。

- **SQLite 数据库**：无需删库；缺 `entries_fts` 的旧库首次打开时会自动回填既有行。
- **CLI**：改用 Node 24 原生 `node:util` `parseArgs`；支持 `curate-packet`/`apply-plan` 使用 `--scope global --allow-global`。

## v0.4.2 架构：1 确定性内核 + 无工具 One-Shot 抽取 + 2 专职只读子代理 + 1 独立盲审

插件采用**两层正交作用域** + **直调 DSH `ctx.llm.stream()` 的无工具 Write-Behind 抽取** + **保守默认的三级准入治理**：

- **`global`（只读共享层）**：存放由人类通过离线 CLI 维护的通用技能与时间线骨架，默认对所有工作区**只读可见，严禁任何前台 Agent 或后台抽取直接写入/修改**；
- **`ws:<basename>-<hash8>`（工作区私有层）**：基于 `workingDirectory` 向上查找 `.git` 根并规范化计算（与 CLI `scope --cwd` 共用同一函数），项目 A 与项目 B 严格读写隔离；无 `cwd` 时退化为 `session:<id>`。调度时同步锁定 `{ scope, workspaceRoot, snapshot }`，防止防抖期间切换目录导致跨项目串写。
- **Write-Behind 无工具 One-Shot 抽取（`ctx.llm.stream()`）**：对齐 DSH `compaction-basic/src/summarizer.ts` 及 Mem0 / Mastra 做法——后台抽取**不 spawn 子代理、不建持久子会话、不挂任何工具**（物理杜绝翻源码超时与提示注入读宿主文件），天然忽略 `reasoning-delta` 思考流，默认 `45s` 硬超时；代码锚点真伪由确定性内核 O(1) 校验。超长对话按头部顺序完整分片，冷却期触发自动延后重试。
- **`steward-memory-agent` 专职验真与整理**：仅低频、需读盘核对的 `memory-verifier` 和 `memory-curator` 使用只读文件子代理预设。
- **严格 `trustLevel` 语义**：`'human'` 仅由人类离线 CLI（`approve` / `import-skills` / `apply-plan --promote-trust`）产生；`steward_propose` 与后台抽取写入一律标记为 `'auto'`。
- **三级准入治理（默认 `'candidate-only'`）**：
  - **默认 `'candidate-only'`**：所有自动抽取条目均先落入当前工作区 `candidate` 队列，人工审核后生效。
  - **显式开启 `'tiered-auto'` 时**：
    - **Tier 3（丢弃）**：空内容、凭据泄漏、边界标签伪造、`confidence: 'low'`、精确/高相似重复。
    - **Tier 2（低权重自动生效 `status: 'active', trustLevel: 'auto'`）**：必须同时满足全部 8 道硬门控——`ws:` 合法工作区、无外部/父会话污点、`scopeHint: 'workspace'`、`kind ∈ fact | pitfall | preference`、`confidence: 'high'`、代码类主张带已校验 `fresh` 的 `citedFiles`、**非代码偏好/坑点必须附带来自人类 `user/message` 原文的 `evidenceQuote`**、与存量 `active`/`candidate`/`disputed`/`archived` 及 `global` `active` 无冲突或拒绝记录。召回权重 ×`0.65`、标注 `[auto]`、正常衰减。
    - **Tier 1（人工候选 `status: 'candidate'`）**：其余所有情况（含命中已 `archived` 拒绝记录并打 `previously-rejected` 标签），一律留在工作区 `candidate` 队列。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enablePreStepRecall` | `true` | 无状态单回合召回：仅在人类新消息（`source.kind === 'user'`）命中时当轮附带 `<steward-memory trust="reference-only">` 参考消息，无缓存、绝不黏滞到下一轮 |
| `allowGlobalRead` | `true` | 工作区会话默认只读叠加 `global` 技能与骨架（`steward_propose` 与后台抽取均严格禁止写入 `global`）；设为 `false` 则完全屏蔽 `global` |
| `enableAutoExtract` | `true` | 启用旁路 Write-Behind 后台 `memory-extractor`；自动跳过 `origin: 'subagent'` 与内部预设会话 |
| `autoExtractAdmission` | `'candidate-only'` | 自动抽取准入策略：默认 `'candidate-only'`（全部落 `candidate` 等人工审核）；确认质量后可显式改为 `'tiered-auto'`（8 道硬门控通过则低权重自动生效） |
| `extractIdleDebounceMs` | `45000` | `running → idle` 后等待防抖毫秒数（`500..300000`），期间用户追问自动取消重置 |
| `extractCooldownMs` | `30000` | 抽取失败/超时后的会话冷却毫秒数（`0..300000`），期间不推进游标 |
| `extractBatchTurns` | `6` | 单次累积人类轮次上限（`1..20`），超过则立即后台切片抽取 |
| `extractBatchChars` | `8000` | 单次累积有效字符上限（`1000..30000`），超过则立即后台切片抽取 |
| `extractTimeoutMs` | `45000` | 后台 One-Shot `ctx.llm.stream()` 抽取硬超时（`1000..120000` ms） |
| `extractMaxTokens` | `undefined` | 可选的后台抽取 `maxTokens` 上限（`512..65536`）；默认不传以兼容推理模型适配器默认值 |
| `reviewerPreset` | `'steward-blind-reviewer'` | 内置零写、零 Shell、零网络只读子代理预设（由 `cordis.patch.yml` 注册）；若未注册，审查 fail-closed 返回 `verdict: 'ERROR'` |
| `reviewerModels` | `[]` | 异构审校模型列表（如 `['anthropic/claude-sonnet-4', 'openai/gpt-5']`）；未配置跨家族模型时返回 `verdict: 'INCONCLUSIVE'` |
| `allowedModels` | `[]` | 可选审校模型白名单；非空时仅允许白名单内模型参与审查，过滤为空直接返回 `ERROR` |
| `allowSameFamilyAdvisory` | `false` | **仅限宿主配置的人类豁免开关**（已从模型工具参数中移除 `allowSameFamily`）。开启后无跨家族模型时允许同家族运行，但成功结果强制返回 **`verdict: 'ADVISORY_PASS'`**（绝不与跨家族 `PASS` 同名） |
| `memoryAgentPreset` | `'steward-memory-agent'` | 内置只读文件子代理预设（由 `cordis.patch.yml` 注册，挂载 `dsh-tool-fs` 只读模式 + `dsh-tool-fs-search` 并由 `tool-registry-native` 限定 `read` / `glob` / `grep`，禁写禁 Shell 禁网），供出库验真与入库/离线整理复用 |
| `memoryAgentModel` | `null` | 可选的记忆子代理模型（如 `'anthropic/claude-haiku-4'`）；当 `allowedModels` 非空时受白名单强校验 |
| `verifyMode` | `'on-drift'` | 前置召回核验策略：`'off'`（纯零 LLM）、`'on-drift'`（默认，仅代码锚点漂移时拉起 `memory-verifier`）、`'always'`（工作区/带锚点候选每次出库都核验） |
| `verifyTimeoutMs` | `15000` | 记忆子代理硬超时（`1000..60000` ms）；超时/异常严格 Fail-Safe，不注入脏正文，仅保留无正文 `[SUSPECT id=...]` 路标指针 |
| `curateAutoApply` | `false` | **仅限宿主配置的人类授权开关**：设为 `true` 时才允许 `steward_curate({ apply: true })` 直接落库；默认只返回校验后的变更计划 |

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
| `steward_search` | 混合检索本地记忆与技能（FTS5 + bigram + 2 跳标签传播）；工作区可只读检索本工作区与 `global`，跨项目查询返回 `denied: true`；对带代码锚点条目自动执行 O(1) SHA-256 校验，漂移条目降权并自动标 `stale` |
| `steward_load` | 按 `id` 读取单条完整记忆或技能；跨项目条目返回 `{ found: false, entry: null, denied: true }`；附带只读 `anchorVerification` |
| `steward_propose` | 用户显式口令入口（如“帮我记住…”）向**当前工作区**提交候选条目（**强制 `status: 'candidate'`**，禁止直写 `active`、禁止写 `global` 或其他项目）；日常经验由后台异步抽取负责，主 Agent 无需主动调用。支持 `kind` 含 `preference` 及 `citedFiles` 绑定 SHA-256 与 Git HEAD |
| `steward_blind_review` | **独立结构化审查工具（非不可绕过的写操作硬门控）**。通过只读 `spawn` 子代理执行无父历史审查；模型无法自传 `allowSameFamily` 豁免。无跨家族模型且宿主未开 `allowSameFamilyAdvisory` 返回 `INCONCLUSIVE`；同家族降级无缺陷时返回 `ADVISORY_PASS` |
| `steward_verify_recall` | 确定性召回 + 无状态只读 `memory-verifier` 出库验真：查前核对代码文件，剔除过期/无关条目（过期自动标 `stale`），返回干净简报与无正文 `[SUSPECT id=...]` 路标指针 |
| `steward_curate` | 无状态只读 `memory-curator` 候选审校与存量整理（`mode: 'candidates' \| 'consolidate'`）：返回经确定性校验的变更计划；仅在宿主 `curateAutoApply: true` 且 `apply: true` 时执行落库 |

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

# 检索（支持 --cwd 自动叠加 global 并只读校验代码锚点，或 --scope 指定单一 scope）
steward-core search "sqlite wal" --cwd /path/to/repo --top-k 5

# 校验工作区代码锚点（默认只读预览，加 --apply 将漂移条目降为 stale）
steward-core verify --cwd /path/to/repo --apply

# 离线睡眠维护（衰减/归档 + 标签残差重算；传 --cwd 同步执行锚点失效降级）
steward-core sleep --cwd /path/to/repo --days-stale 30 --days-archive 90

# 候选审批（也支持将 active 的 auto 条目晋升为 human；严禁复活 archived/superseded）
steward-core pending --cwd /path/to/repo
steward-core approve <id> --eval eval.json --require-eval
steward-core reject <id>
# 恢复误判或代码已改回的 stale 条目（若带代码锚点且传 --cwd，默认校验 fresh；可用 --force 跳过）
steward-core restore <id> --cwd /path/to/repo

# 原子覆写旧规则（不传 --scope / --cwd 时自动继承旧条目原 scope 与 kind；可选 --cited-files 重绑锚点）
steward-core supersede <oldId> --title "新规则" --content "新内容" --cwd /path/to/repo --cited-files src/store.js,src/retrieval.js

# 导出工作区或全局候选审校 / 存量整理数据包（供离线/外部 agent 生成 plan.json）
steward-core curate-packet --cwd /path/to/repo --mode candidates --limit 20

# 以确定性单线程写者校验并执行 curation plan（全局层须显式传 --scope global --allow-global）
steward-core apply-plan ./plan.json --cwd /path/to/repo

# 写入稳定时间线骨架摘要（global 骨架对所有工作区只读可见）
steward-core add-digest --period 2026-W51 --summary "本周核心架构决策..."

# 生成物理剥离 <think>/CoT 的盲审包 JSON
steward-core review --goal "核验 SQLite WAL 改动" --git-diff --rubric "安全;并发;最小改动"
```

## 设计边界与刻意不做

1. **移除前台原始命令行采集（`capturePitfalls`）**：正则黑名单脱敏永远无法彻底杜绝业务 token/私有 URL 泄漏，且 DSH 本身已记录完整会话日志。`v0.2.1` 直接移除 `tools/result` 前台报错采集监听，踩坑经验改由主动 `steward_propose` 或离线 CLI 录入。
2. **审查工具 ≠ 强制安全门控**：宿主内 tool 无法阻止未调用它的写操作；需要硬门控请绑定 Git hook / CI 或独立外层控制面。
3. **无状态单回合召回 + 双真理源边界**：基于 DSH `MessageSourceMap` 原生可扩展 `source.kind` 语义，使用 `source: { kind: 'steward-core:recall', form: 'recall' }`，不再仿造 `agent-loop` 内部 `runtime-context` 私有格式，也不维护跨轮内存缓存，天然零黏滞；所有召回均包裹 `<steward-memory trust="reference-only">...</steward-memory>`，显式区分两类记忆：
   - **有代码锚点的现状事实/坑点（`codeAnchors` 非空）**：视为易失二级缓存，与当前仓库代码或测试冲突时一律以当前代码为准；
   - **无锚点的偏好、C 端个人背景与未来计划/目标（`codeAnchors` 为空）**：不参与文件哈希失活，作为用户意图/偏好记忆优先保留，直到被用户显式更新或 `supersede`。
4. **代码锚定与读取时哈希失效（零子进程）**：需要跟随代码演进的工程记忆可绑定 repo 相对路径 `codeAnchors`（全文件 SHA-256 + 可选 symbol）与纯 `node:fs` 读取的 `gitRev`。召回前做 O(1) 同库作用域校验：文件修改/缺失/越界时，非锁定 `active` 条目自动降为 `stale`、打分 ×0.35、不刷新命中计数，并显式标注 `STALE:code-changed(...)`（`locked` 条目保持 `active` 并标注 `CODE-CHANGED(...)`）。无锚点条目不受代码改动影响。
5. **严格纵深隔离**：盲审子代理同时受 `steward-blind-reviewer`（`complete: true`, `includeRuntimeContext: false`, `allow: []`）与真实 `SubagentActivation.childId` 追踪（`blindReviewSessions`）双重隔离，零共享记忆注入。
6. **精确版本锁定与 LIFO 卸载**：`engines.dsh` 精确锁定已验证版本 `0.3.0-rc.4`；所有资源注册折叠于单个 Cordis generator `ctx.effect` 内。

## 测试

```bash
node --test
```

*(注：`test/dsh-contract.test.js` 是对齐 DSH `0.3.0-rc.4` 真实类型契约的本地模拟测试，并非真实 DSH 进程集成测试。)*
