# Model capability autofill (`@fly206/model-capability-autofill`)

为 DSH 自定义 `pi-ai` 提供商自动补齐模型发现中丢失的**图片输入（`input`）**和**精确推理等级（`reasoningEfforts`）**。

## 为什么需要它

DSH 自带的「获取可用模型」只读取 `/models` 的 `id`、名称、上下文和最大输出，模型目录外的 ID 最终回退为纯文本且无推理等级；`LlmDiscoveredModel` 在宿主服务层也不传递 `reasoningEfforts`。本插件不去争抢 `llm-pi-ai` 的模型发现注册权，而是在模型保存后从端点自己的 `/models` 扩展元数据中解析真实能力，并通过官方 `configEditor` 热更新回写。

## 能力识别来源（按优先级）

1. **端点自身声明的输入模态**：`modalities.input`、`input_modalities`、`inputModalities`、`architecture.input_modalities`、`supports_images` / `supports_vision` 等。只写入 DSH 支持的 `text` 和 `image`。
2. **端点自身声明的推理档位**：`reasoning_supported_efforts`、`reasoning_options`（`effort` + `toggle`）、`supported_reasoning_levels`、`can_disable_thinking`。`off` 统一写为 `null`，由协议决定关闭指令（`openai-responses` 发 `reasoning.effort: "none"`）。
3. **付费变体继承**：支持按 `paid_variant_of` 从源模型条目继承缺失的图片与推理档位（深度与循环受限）。
4. **可选 models.dev 公共目录兜底**（`modelsDevFallback` 默认关闭）：正确处理 `cn:` / `global:` 域前缀后再匹配模型 ID，并在多厂商候选有歧义时放弃。**从不因为 `reasoning: true` 就硬编码塞 `off/low/medium/high` 模板。**

## 安全规则

- **默认只补空缺**：不覆盖非空 `input`、不覆盖已声明的 `reasoningEfforts`（包括显式 `reasoningEfforts: false`）。只有工具显式传 `overwrite: true` 才刷新已声明字段。
- **官方写入通道**：通过 `configEditor.edit` 写入，自带 schema 校验、文件锁、Loader 热更新（`llm-pi-ai` 的 `providers` 为 volatile 字段）与失败回滚，无需重启 DSH。
- **防自循环与限流**：写入后下一轮计算得到空差异即停止；对「探测过但能力仍未知」的模型集合按签名做冷却（默认 10 分钟），配置中的模型或字段一旦变化会立即重新探测。
- **不碰内置路由**：没有 `baseURL` 的内置目录路由（或适配器自带模型列表的路由）直接跳过。

## 工具 `model_capability_sync`

| `action` | 行为 |
|---|---|
| `status` | 不发网络请求，列出各提供商已显式声明的输入与推理等级覆盖情况 |
| `preview` | 请求 `/models` 并预览将补齐的字段，不写配置 |
| `apply` | 实际写入缺失字段并热生效 |

可选参数：`provider`（限定单个提供商 ID）、`overwrite`（默认 `false`）、`useModelsDev`（本次是否启用 models.dev 兜底）。

## 配置项

见 `cordis.patch.yml`：`autoEnrich`、`initialDelayMs`、`scanIntervalMs`、`debounceMs`、`retryCooldownMs`、`requestTimeoutMs`、`modelsDevFallback`、`fillTextOnlyInput`（默认 `false`，即只主动补图片输入，纯文本输入走默认继承）、`includeProviders`、`excludeProviders`。


## 安装

```bash
# 从 GitHub 安装（推荐固定 tag 或 commit）
dsh plugin --profile web add github:fly206/model-capability-autofill

# 或从 npm 安装（发布到 npm 后）
dsh plugin --profile web add @fly206/model-capability-autofill
```

也可在 DSH 的 **插件 → 添加插件** 中输入上述包名或 GitHub 仓库地址安装。

## 权限与网络行为披露
- **携带凭据请求 `/models`**：插件从 `llm-pi-ai` 配置读取提供商的 `baseURL` 与 `apiKeyEnv`，用该凭据请求**该提供商自己配置的端点** `/models`，不会把你的 API key 发给其他地址。
- **`models.dev` 兜底（默认关闭）**：仅当开启 `modelsDevFallback` 或手动工具传 `useModelsDev: true` 时，才匿名请求 `https://models.dev/api.json`（只带 `Accept` 头，**不携带任何提供商 API key 或自定义 header**）。
- **写入方式**：所有配置修改都通过 DSH 官方 `configEditor.edit` 写入（走 schema 校验、文件锁与热更新回滚），不会直接手改 patch 文件；自动模式默认只补空缺字段，不覆盖你手动指定的值。
- 插件错误日志只记录 HTTP 状态码与最多 200 字符的响应摘要，不记录请求头。

## 运行测试

```bash
node --test test/
```

## License
MIT

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
