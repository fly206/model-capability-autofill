# 模型能力自动补全

在 DSH 设置页点击**获取可用模型**添加自定义模型后，新模型常常只有 ID 和上下文窗口，图片勾选与推理等级菜单是空的。本插件会自动从该端点模型列表接口返回的扩展能力字段中读取真实能力并补齐：通用供应商读取 OpenAI 兼容的 `/v1/models`；Ollama 的 `/v1/models` 不含能力字段，故仅当 `baseURL` 以 `/v1` 结尾、主列表无输入能力且响应符合 Ollama 原生 `/api/tags` 行结构时，才读取其 `capabilities`（`vision` → 图片输入，`thinking` → 思考开/关两档）。

## 使用方式

- **自动模式（默认开启）**：在后台自动检测缺少 `input` 或 `reasoningEfforts` 的模型并补全，写入后热生效。模型选择器在下次打开或刷新页面后即可看到图片输入与推理等级菜单。
- **手动触发**：让 Agent 调用工具 `model_capability_sync`，传入 `action: "preview"` 预览或 `action: "apply"` 立即补齐；传 `provider` 参数可只处理指定提供商。

## 限制

- 如果端点的 `/models` 只返回模型 ID 等基础字段、不提供任何模态或推理档位元数据，本插件**不会凭空猜测推理等级**（除非你主动开启 `modelsDevFallback` 或调用工具时传 `useModelsDev: true` 去查公共目录）。
- 同一项能力存在多个互相矛盾的字段声明、只有默认档位/能力开关（如 `reasoning: true`、`reasoning_default_effort`）、或输入模态只有单独的 `image` 时，插件选择**不写入**该字段，避免把不确定信息写进配置。
- 声明写入的是关于端点能力的配置断言，最终请求仍由上游模型服务执行。
