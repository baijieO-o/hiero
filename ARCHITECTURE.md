# Hiero 终局架构

版本：v2.0
状态：目标架构。已实现能力和使用边界见 [功能说明](./docs/FEATURES.md) 与 [README](./README.md)。

### 零号目录职责与分发边界

- `src/` 是 Node 后端：`server.ts` 启动服务，`runtime-server.ts` 管 WebSocket，`hiero-runtime.ts` 接聊天和任务；`agent-workflow`、`agent-executor`、`state-machine`、`plan-dag`、`verification` 管计划到验收。`model-*`、`llm-env` 管模型调用和配置；`chat-tool-*`、`tool-gateway`、`permission-policy`、`approval-broker` 管工具调用与权限；`capability-*`、`skill-*`、`mcp-*`、`hot-plug-*` 管能力接入。`organization-*` 和 `collaboration` 是组织策略、调度、资源绑定与回放，`read-only-subagent` 是普通聊天的只读子代理。`instance-data` 和各 `*-store` 管实例持久化，`workspace-*`、`worktree`、`git-service` 管项目边界和 Git。
- `frontend/src/` 是工作台：`main.tsx` 和 `App.tsx` 负责启动、布局和会话，`runtime-*` 连后端，各 `*-panel` 展示资源、运行和历史，`settings*`、`permission-mode`、`*-dialog` 负责设置和审批。`frontend/public/` 是随包发布的静态资源。前端会在构建时读取 README、架构、功能和开发指南，不能当成过期资料删除。
- `test/` 是回归与验收入口；`examples/` 是自定义工具、动态组织和真实 API 示例，不是默认业务角色。`docs/` 保存规范、操作说明与样例配置。根目录的 `start.bat` 是唯一的 Windows 批处理入口；Vite 开发和本地模型配置不需要独立批处理。分发范围按 README 的净副本清单。
- `.git/` 归版本管理；`dist/`、`node_modules/` 及前端同名目录可重建，不进入净副本；实例用过的 `.env`、`.env.bak`、`.hiero/`、`.agent/` 和日志同样不进入净副本。不是所有 `.hiero/` 项都是垃圾：项目配置、MCP、开关、长回复和工作树可能在其中，不批量清除。聊天正文、后端轨迹和诊断日志分别存在哪、哪些位置可以改，见 [README 的数据边界](./README.md#零号实例的数据边界)。

## 1. 定位

Hiero 是个人使用的、开源的、本地优先的 Agent 工作台。它是用户的数字合伙人和个人驾驶舱，目标是在长任务、多工具、高频人机协同的场景下，提供可靠的执行、可视化的过程和可控的边界。

它不是企业级产品，不做多租户。但它的终局能力对标成熟 Agent 产品（Claude Code、Codex CLI、Cursor 等），并在可观察性、可回退、可定制三方面做得更深。

## 2. 设计原则

1. **可靠性由外部保证。** 状态流转、工具执行、权限判定由确定性代码完成。模型只提出动作，不裁决动作是否被允许。
2. **证据由工具网关产生。** 执行结果、写入的文件、审批记录由网关记录。模型的文字声明不作为完成依据。
3. **状态独立于对话。** 任务进度以状态机快照和工作区交接文件为准，不解析对话文本。
4. **上下文是预算。** 信息渐进披露、按需加载，超出预算时自动交接。
5. **权限在 Agent 外部。** 策略执行点位于网关，模型无法绕过。
6. **所有失败可诊断。** 每个错误都有结构化错误码、等级和可操作建议，并展示在诊断视图中。

## 3. 系统分层

系统分为四个责任域，由横切的治理规则约束。

### 3.1 交互域（前端驾驶舱）

技术：React + Vite + Tailwind + Zustand，Dockview 面板化布局。零号使用本地 Web 工作台，不提供桌面壳。

- **面板工作台。** 所有功能为面板，支持拖拽、停靠、缩放，布局可保存并命名（如"开发""审查"）。
- **任务启动面板。** 输入框加四个选择器：模型、权限级别、工作区绑定、上下文模式（流式 / 持久化 Markdown）。
- **澄清向导。** 输入模糊时，结合记忆预填，依据 JSON Schema 动态渲染表单逐项澄清。澄清次数有上限（ORG-004）。
- **多模态。** 语音转写（ASR）、图像理解（VLM）。输入可转为文本，或直接以多模态方式送入模型。
- **共享浏览器。** 通过 CDP + Playwright 推送画面流。
  - 右键菜单：永久过滤某 DOM 区域；AI 总结（流式输出）；将选中内容注入上下文。
  - 人机接管：人工操作时挂起 Agent 的浏览器控制权，操作完成后可交还。
- **信源展示。** 普通信息以脚注呈现；代码、文档等高权重内容以富文本或代码卡片呈现，支持一键导入 GitHub 仓库。
- **代码审查。** Monaco Editor 展示 Diff（左旧右新），高亮人工与 Agent 的冲突修改。Xterm.js 展示终端输出。
- **命令与快捷键。** 命令注册中心，支持作用域（全局、面板、状态机）与冲突检测（WEB-002）。
- **进度绑定。** 待办面板只依据 WebSocket 广播的状态机事件更新，不解析模型文本。

### 3.2 编排与能力域（后端状态机）

- **显式状态机。** 节点：`Plan`、`Exec`、`Verify`、`WaitApproval`、`Handoff`、`CapabilityDiscovery`、`Rewind`。每次流转写入快照。
- **执行循环（ReAct）。** `Exec` 中模型输出函数调用，由工具网关执行，结果以证据形式回填。
- **交接。** Token 估算达到阈值（默认 80%）时触发。生成 `HandoffDocument`，包含任务目标、已完成步骤、决策及理由、下一步、人工修改文件、激活的 MCP 服务。持久化后，新上下文读取文档并恢复执行。
- **能力路由。**
  - Skill：名称与描述常驻；`SKILL.md` 全文按需读取，同时加载上限 3 个（SKL-002）。无匹配时明确报错（SKL-001）。
  - MCP：`search_tools` 按需发现；工具 Schema 延迟加载；工具定义超出预算时报错（MCP-002）。
- **子代理。** 主状态机可委托子执行器。子代理权限只能递减，不能超过父代理。最大深度与并发数可配置。

### 3.3 运行域（执行边界与资源）

- **模型网关。**
  - 适配官方 API 与兼容中转 API（OpenAI 兼容格式）。
  - 多令牌池：429 冷却，401 废弃，5xx 与网络错误重试。
  - 环境感知路由与 Fallback 链。全部不可用时明确报错（MOD-001、MOD-002、MOD-003）。
- **工具执行网关。** 模型与工具之间的唯一出口。
  - Zod 参数校验；路径限定在工作区内；权限策略判定。
  - 不可逆操作在 `strict` 模式下进入 `WaitApproval`，未经批准不执行（GOV-002）。
  - 副作用登记；结构化结果回填；证据记录。
- **系统代理（SystemAgent）。** 独立子进程，JSONL 分帧通信，超时与防假死。
  - 接收 GitHub 链接后拉取、构建、生成 MCP 配置。构建在隔离环境（Docker、uv、nvm）中进行，使用 `--ignore-scripts`。
  - 失败只向主进程抛出 `SYS` 或 `IMP` 错误码，不阻塞主对话。
- **沙箱。** 文件系统与网络权限可配置。命令执行在受限环境中进行（RUN-001）。
- **回退（Rewind）。** 工作区快照加状态机节点回退。若回退点之后文件被人工修改，跳过该文件并报 RBK-006，不覆盖人工内容。补偿动作失败时报 RBK-003。

### 3.4 记忆与自检域

- **三层记忆。** 第 0、1 层已实现（聊天与任务规划均注入）。
  - 第 0 层（全局准则）：跨项目常驻，类似 `CLAUDE.md`，有 Token 上限（MEM-001）。
  - 第 1 层（项目记忆）：工作区级，随项目加载。
  - 第 2 层（深层记忆）：本地 JSONL（`src/deep-memory.ts`），聊天与规划时注入相关条目；模型可通过 `memory_remember` / `memory_recall` 读写，`memory_append` 仅追加第 0/1 层。检索为混合模式：关键词重合始终生效；配置 `HIERO_EMBED_ENDPOINT` + `HIERO_EMBED_MODEL`（OpenAI 兼容 `/v1/embeddings`，可选 `HIERO_EMBED_TOKENS`）后，新条目写入时保存向量，检索时以余弦相似度（阈值 0.5）补充召回。未配置或嵌入调用失败时自动退回纯关键词，旧条目无向量时仍可按关键词命中。向量不发送给前端。由 `test/deep-memory.test.ts` 覆盖。
  - 记忆规则冲突时报 MEM-002。
- **评估与回归。** 评估用例校验结果与预期错误码。所有变更须通过回归测试。

## 4. 数据契约

以下为基准 Schema，实现时以此为准。

```typescript
interface TaskContract {
  task_id: string;
  workspace_path: string;
  model_config: { preferred_model: string; fallback_chain: string[] };
  permission_mode: 'strict' | 'standard' | 'auto';
  context_mode: 'ephemeral' | 'persistent_md';
  acceptance_criteria: string[];
  budget_envelope: { max_tokens: number; max_time_ms: number };
}

interface HandoffDocument {
  checkpoint_id: string;
  task_goal: string;
  completed_steps: string[];
  current_state: string;
  decisions_and_rationale: { decision: string; reason: string }[];
  next_steps: string[];
  active_mcp_servers: string[];
  deferred_tool_subset: string[];
  human_modified_files: string[];
}

interface ErrorRecord {
  code: string;                 // 例如 'CTX-001'
  level: 'blocker' | 'degradation' | 'warning';
  message: string;
  suggestion: string;           // 界面直接展示的可执行建议
  evidence_id?: string;
}
```

说明：`HandoffDocument` 的 MCP 相关字段依赖 MCP 延迟加载的实现细节。在该机制落地前，这两个字段可以为空，但保留在契约中，以保证交接格式向前兼容。

## 5. 错误码

所有错误以结构化形式展示在诊断视图中。

| 前缀 | 领域 | 示例与含义 |
| :--- | :--- | :--- |
| `CTX` | 上下文 | `CTX-001` 交接节点未触发；`CTX-002` 交接文档校验失败 |
| `MCP` | 工具接入 | `MCP-001` Server 发现失败；`MCP-002` 工具定义超出预算 |
| `SKL` | 技能 | `SKL-001` 路由无匹配；`SKL-002` 加载数量超限；`SKL-003` 全文召回为空 |
| `GOV` | 治理与安全 | `GOV-001` 调用被策略拦截；`GOV-002` 未审批调用不可逆工具 |
| `RUN` | 运行沙箱 | `RUN-001` 沙箱拒绝执行 |
| `ORG` | 编排状态机 | `ORG-001` 节点超时；`ORG-002` 模型声称成功但节点失败；`ORG-004` 澄清达上限 |
| `MOD` | 模型网关 | `MOD-001` 无可用模型；`MOD-002` 通道不可用且无 Fallback；`MOD-003` 令牌池耗尽 |
| `MEM` | 记忆 | `MEM-001` 全局记忆超限；`MEM-002` 规则冲突；`MEM-005` 检索置信度低 |
| `RBK` | 回退 | `RBK-001` 检查点损坏；`RBK-003` 补偿失败；`RBK-006` 文件被人工修改，已跳过 |
| `IMP` | 导入 | `IMP-001` 拉取失败；`IMP-003` Wrapper 沙箱启动失败 |
| `ENV` | 环境 | `ENV-001` 构建失败；`ENV-003` 插件越权被拦截 |
| `SYS` | 系统代理 | `SYS-001` 安装插件失败；`SYS-002` 热重载失败已回滚 |
| `CFG` | 配置 | `CFG-001` 工作区不可访问；`CFG-002` 模型无可用令牌 |
| `WEB` | 前端 | `WEB-002` 快捷键冲突；`WEB-004` 命令当前不可用 |
| `TOOL` | 工具执行 | 参数校验失败、路径越界、工具执行异常 |

## 6. 配置体系

分层合并顺序：Hardcoded → Org → User → Preset → Session，后者覆盖前者。

- **设置域。** 模型与网关、沙箱与审批、能力（Skill、MCP）、子代理、界面偏好、日志与遥测。
- **Schema 驱动。** 设置面板依据 Schema 生成，并附带搜索与恢复默认。
- **生效时机。** 每个设置项声明 `immediate`、`new_session`、`hot_reload` 或 `restart_required`，界面明确标注。
- **敏感信息。** 令牌写入 `.env`，不回传界面，不写入任何文档或提交。

当前已实现：模型与网关设置，界面偏好第一版。

## 9. 开发红线

以下情形视为缺陷，必须返工：

1. 待办面板通过解析模型文本更新状态。
2. 系统代理的安装报错堆栈进入主对话上下文。
3. 回退覆盖了人工修改的代码。
4. 安装大量 Skill 后，首轮提示词显著变长。
5. 工具调用或文件写入未经校验，或不可逆操作未经审批。

## 10. 排除范围

以下内容不做：

1. 多租户与企业级策略引擎。
2. 固定拓扑的多 Agent 编排框架（中心化子代理与去中心化协作按 3.2 节的子代理设计推进，不属于排除范围）。
3. 全量对话向量化作为记忆。
4. 以模型自验证作为可靠性主路径。
5. 独立的提示词管理平台。
6. 完整分布式事务。
