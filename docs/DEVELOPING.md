# 基于 Hiero 开发

本文面向想扩展 Hiero 的开发者。架构总览见 [ARCHITECTURE.md](../ARCHITECTURE.md)，功能清单见 [FEATURES.md](FEATURES.md)。

## 1. 环境与测试

```bash
npm install
npm test            # 后端测试（node --test），同时重新构建 dist/
npm run build       # 后端 + 前端构建
cd frontend && npm run build
```

修改后端代码后需要 `npm test` 或 `npm run build`，再重启服务（`npm start`）。

## 2. 添加一个工具（最常见的扩展方式）

工具通过 `ToolGateway` 注册。每个工具是一个 `RegisteredTool`：

```ts
interface RegisteredTool<TInput, TResult> {
  name: string;
  inputSchema: ZodSchema<TInput>;   // 输入先经 Zod 校验，非法输入直接拒绝
  execute(input: TInput): Promise<TResult> | TResult;
  effect?: 'read' | 'workspace' | 'external';
  irreversible?: boolean;
  networkAccess?: boolean;
}
```

完整示例见 [examples/custom-tool/word-count-tool.ts](../examples/custom-tool/word-count-tool.ts)，对应测试见 [test/custom-tool-example.test.ts](../test/custom-tool-example.test.ts)。

### 审批规则（由 `ToolGateway.execute` 强制执行）

| 工具属性 | 非自动模式下是否需要审批 |
| --- | --- |
| `networkAccess: true` | 需要 |
| `irreversible: true` 且 `effect` 为 `external`（或未设置） | 需要 |
| `irreversible: true` 且处于 `strict` 模式 | 需要 |
| 命中断点 | 需要 |
| `auto` 模式 | 不需要 |

注意：`effect` 未设置时按 `external` 处理。因此不可逆的工具若未声明 `effect`，会一律需要审批。

建议：只读工具用 `effect: 'read'`；修改工作区文件用 `'workspace'`；访问外部系统用 `'external'` 并按实际情况设置 `irreversible`、`networkAccess`。

内置工具给模型看的函数定义和网关的 Zod 校验是两层。新增或调整模型可见工具时，在函数 `description` 中写清何时使用、会产生什么结果和关键边界；在参数 `description` 中写清单位、标识符来源和分页或配套工具的用法，避免用说明暗示不存在的能力。描述不是授权，参数限制和审批仍以宿主为准。第三方 MCP 工具沿用服务端提供的 Schema。

### 路径安全

涉及工作区路径时，使用 `resolveWorkspacePath`（位于 [src/basic-tools.ts](../src/basic-tools.ts)）。它会拒绝绝对路径、`..` 越界和符号链接逃逸。不要直接拼接字符串。

### 注册位置

目前工具在运行时装配处手动注册，参考 [src/hiero-runtime.ts](../src/hiero-runtime.ts) 中的工具装配部分。这一步还没有插件式的自动发现，需要改动源码。

## 3. 其他扩展点

- **Skill**：可复用的任务说明，由 Skill 系统加载，适合不需要写代码的能力扩展。
- **MCP 服务器**：在设置的「MCP 服务器」分类中配置。通过 `registerMcpTool` 接入的工具默认视为 `external` 且不可逆，因此默认需要审批。
- **前端设置**：`frontend/src/settings.tsx` 中的 `PREFERENCE_SCHEMA` 定义设置项。加 `advanced: true` 可将字段收入「高级设置」折叠区。新增键会由 `merge` 自动填充默认值，旧的本地存储数据不会失效。
- **模型提供方协议**：在模型配置中设置 `protocol`，可选 `openai`（默认）、`openai-responses`、`anthropic`、`gemini`。新增协议时在 `src/model-protocols.ts` 的 `transportForProtocol` 中加分支，并在 `test/model-protocols.test.ts` 用 mock 服务器补测试。
- **主题**：支持预设、自定义色板、JSON 导入导出和自定义 CSS，见设置的「外观」分类。
- **模型提供方协议**：在提供方配置中设置 `protocol`（`openai` / `openai-responses` / `anthropic` / `gemini`，缺省为 `openai`）。新增协议时在 `src/model-protocols.ts` 实现 transport，并在 `transportForProtocol` 中注册，测试放入 `test/model-protocols.test.ts`。
- **聊天计划工具 `update_plan`**：模型用 `update_plan` 工具上报当前计划的步骤与状态，后端在 `src/chat-plan.ts` 做校验并发出 `CHAT_PLAN` 运行事件，前端据此渲染四区域运行面板中的「计划区」。修改计划结构时同步更新 `src/chat-tool-definitions.ts`、`src/chat-plan.ts` 与 `test/chat-plan.test.ts`。
- **执行中干预（chat steering）**：聊天运行中用户发送的普通文本消息会进入 `src/chat-steer.ts` 的 `ChatSteerQueue`，下一次模型调用前由 `hiero-runtime.ts` 的 `applySteers` 应用。新增干预语义时保持队列与 `CHAT_STEER_*` 事件（`runtime-server.ts` 的 `RuntimeEvent` 联合）成对更新。

## 4. 派生与开发启动

零号不包含 `create-hiero` 脚手架。按 [README 的清单](../README.md#从零号建立干净副本)建立副本，用 `start.bat` 启动。

需要 Vite 热更新时，先停止正式工作台，避免默认端口冲突。分别在根目录运行 `npm start`，在 `frontend/` 运行 `npm run dev`，然后打开 `http://localhost:5173`。

## 5. 提交前检查

- 后端改动：优先运行相关的单文件测试（例如 `node --test dist/test/chat-tools.test.js`），几秒内完成。全量 `npm test` 在本机可能长时间无输出，不能作为唯一依据；未完成时要如实说明。
- 新工具有对应测试，覆盖正常路径和越界路径
- 前端改动运行 `cd frontend && npx tsc --noEmit && npm run build`（前端没有测试脚本）；面板的运行时行为需在浏览器中手动确认
