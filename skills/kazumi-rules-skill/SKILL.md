---
name: kazumi-rules-skill
description: "Kazumi 2.5.0 / 规则 API 10（兼容 API 1–10）的番剧规则创建、校验、批量编解码、curl 转骨架、分阶段探测与排障工具。覆盖 XPath 规则、JSON API 规则、混合模式（含 API 9 sourceTemplate）、受限 JSONPath、反爬虫配置、站内代理 M3U8 嗅探及 kazumi:// 批量导入链接生成。"
---

# Kazumi 规则开发指南（2.5.0 / API 10）

开发适配 **Kazumi 2.5.0（规则 API Level 10）** 的番剧规则，同时兼容读取旧版 API 1–9 规则。

- 单条规则必须是一个独立的 JSON 对象（`name` 不可为空）；Kazumi 2.5.0 批量导入支持 JSON 数组或多条 `kazumi://` 链接。
- `useWebview` 与 `useNativePlayer` 为历史保留兼容字段。
- 客户端会拒绝 `api > 10` 的规则；使用内置工具 `--normalize` 会统一升级至 `"api": "10"`。

## 参考文档路由（按需阅读）

| 文档 | 适用场景 |
|---|---|
| [references/xpath-rules.md](references/xpath-rules.md) | 编写 XPath 选择器、POST 表单搜索、`antiCrawlerConfig` 反爬配置 |
| [references/api-rules.md](references/api-rules.md) | 编写 API 8–10 请求、`nested`/`delimited` 选集、`episodePage` 与 API 9 `sourceTemplate` |
| [references/discovery-and-testing.md](references/discovery-and-testing.md) | Chrome DevTools 抓包、`curl` 转骨架、批量导入与自定义规则仓库、分层实测流程 |
| [references/troubleshooting.md](references/troubleshooting.md) | 403/Cloudflare/验证码、SPA 空壳、空线路/空集数、站内代理 M3U8 嗅探与导入报错排障 |

---

## API Level 1–10 能力速查

| API Level | 核心能力 / 最低要求 |
|---|---|
| `1–7` | 纯 XPath 规则（`searchURL`/`searchList`/`searchName`/`searchResult`/`chapterRoads`/`chapterResult`、`antiCrawlerConfig`） |
| `8` | 启用 `searchMode: "api"` 或 `chapterMode: "api"`（支持 `nested`/`delimited`、`variables`、`episodePage`） |
| `9` | `searchApiConfig.sourceTemplate`（将 API 搜索返回的 bare ID 拼接为详情页 URL，支持 `/GV@source` 等紧邻拼接） |
| `10` | Kazumi 2.5.0：M3U8 嗅探与站内代理播放增强、brotli/zstd 压缩流支持 |

> [!NOTE]
> - 缺省 `searchMode` / `chapterMode` 时，Kazumi 默认按 `xpath` 处理。
> - 客户端在导入或解析时若发现 `api > 当前客户端 apiLevel (10)`，会报错「规则需要更高版本客户端」。
> - 只要存在任一 `api` 阶段，优先保留旧版 XPath 字段为空字符串 `""`；反之纯 XPath 规则无需保留空的 `searchApiConfig`/`chapterApiConfig`。

---

## 规则模式选型

| `searchMode` | `chapterMode` | 适用场景 | 建议搭配 |
|---|---|---|---|
| `xpath` | `xpath` | 服务端渲染完整 HTML 的传统站点 | 按需配置 `usePost` / `antiCrawlerConfig` |
| `api` | `api` | 搜索与详情/选集均有稳定 JSON 接口 | `episodeUrlPath` 或 `episodePage` |
| `api` | `xpath` | 搜索返回 JSON（常为 bare ID），详情页为 SSR HTML | **API 9+ `searchApiConfig.sourceTemplate`** |
| `xpath` | `api` | 搜索结果为 HTML，提取的链接/ID 可调用选集 API | `chapterApiConfig.request` 引用 `@source` |

---

## 标准开发工作流

1. **抓包分析**：在浏览器 DevTools 执行一次搜索与进入选集。检查 Elements（HTML DOM）与 Network（Fetch/XHR）。SPA 无服务端 HTML 时优先找 JSON API。
2. **快速生成骨架（API 模式）**：从 Network 右键 **Copy as cURL**，交给 `kazumi_curl_to_rule.ts` 自动剔除噪声头、脱敏凭据并替换 `@keyword` / `@source`。
3. **最小化复现**：用脱敏后的 `curl` 验证最小请求集（请求头、Query、Body、Referer、是否依赖 Cookie）。
4. **编写与规范化规则**：运行 `kazumi_rule_codec.ts --normalize`（升级至 `"api": "10"`）校验单条或批量规则并导出 `kazumi://` 链接。
5. **分阶段网络探测**：先 `--phase search` 快速调通搜索与 `sourceTemplate`，再 `--phase chapter --source <id-or-url>` 调通选集与播放页，最后 `--phase all --probe-iframe` 跑全链路。
6. **客户端最终验证**：将 `kazumi://` 链接导入 Kazumi 2.5.0，在规则测试页核对线路/剧集，并在播放器中实测起播（静态探测不能替代原生 WebView 嗅探）。

---

## 内置工具（Node.js 22.18+，零依赖）

> [!IMPORTANT]
> **`<skill-dir>` 路径约定**：执行命令前，将 `<skill-dir>` 解析为**本 `SKILL.md` 文件所在的绝对或相对目录**（例如全局安装时为 `~/.agents/skills/kazumi-rules-skill`，在本仓库内为 `skills/kazumi-rules-skill`）。切勿写死不存在的相对路径。

### 1. `curl` 转 API 规则骨架 (`kazumi_curl_to_rule.ts`)

```bash
node <skill-dir>/scripts/kazumi_curl_to_rule.ts /tmp/search.curl \
  --phase search \
  --keyword "葬送的芙莉莲" \
  --full-rule \
  --name "ExampleSite" \
  --output /tmp/rule.json \
  --report
```

- 支持输入：文件路径、标准输入 `-`、或直接传入 curl 字符串；兼容多行 `\` 续行、`-G --data-urlencode`、`--json`、`--data-raw`。
- 自动剔除 `sec-ch-ua*`、`sec-fetch-*`、`priority`、`cookie` 等噪声头，复用敏感正则将凭证脱敏为 `<redacted>` 并提示是否需要无状态验证。
- `--phase request|search|chapter` 控制输出层级；加 `--full-rule` 直接生成通过校验的 API 10 规则骨架。

### 2. 规则校验、规范化与批量编解码 (`kazumi_rule_codec.ts`)

```bash
# 单条规则校验、规范化（升级至 API 10）并生成导入链接
node <skill-dir>/scripts/kazumi_rule_codec.ts /tmp/rule.json \
  --normalize \
  --output /tmp/rule.normalized.json \
  --link-output /tmp/rule.link \
  --report

# 批量规则校验与导出（JSON 数组或多条 kazumi:// 链接；输入数组/多链接时也会自动启用）
node <skill-dir>/scripts/kazumi_rule_codec.ts /tmp/rules.json \
  --bulk --normalize \
  --output /tmp/rules.normalized.json \
  --link-output /tmp/rules.links \
  --report
```

- 自动校验：`name` 非空、`api` 在 `1..10` 之间、API 模式 `>= 8`、`sourceTemplate` 含 `@source` 且 `api >= 9`、受限 XPath/JSONPath 子集、Base64 往返一致性。
- 批量模式对齐 Kazumi 2.5.0 `PluginImportParser`：支持混合 JSON 对象与 `kazumi://` 字符串数组、夹杂说明文字的多条链接，以及忽略大小写的重名检测（`duplicateNames`）。

> [!TIP]
> 含 XPath 单双引号的 JSON（如 `[@class='result']`）请先写入文件再传给工具，避免 Shell 转义损坏选择器。

### 3. 分阶段网络探测与诊断 (`kazumi_rule_probe.ts`)

```bash
# 仅调试搜索阶段（验证 sourceTemplate 拼接结果）
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --phase search --keyword "葬送的芙莉莲"

# 跳过搜索，直接调试选集与播放页
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --phase chapter --source "/GV42" --probe-iframe

# 全链路探测并保存报告
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --keyword "葬送的芙莉莲" \
  --probe-iframe \
  --report-output /tmp/probe.json
```

- 严格对齐 Kazumi 2.5.0：`sourceTemplate` 采用纯字符串替换（支持 `/GV@source`）；无 `roadsPath` 时不读取 `roadNamePath`。
- 自动输出启发式诊断：HTTP 403/429/503、Cloudflare/Turnstile/验证码特征、`antiCrawlerConfig` 命中状态、SPA 空壳页面提示、以及站内代理 M3U8 提示。

---

## 核心规范速查

### XPath 子集
- 激活选择器必须以 `//` 开头；`searchList` / `chapterRoads` 命中重复条目节点，`searchName` / `searchResult` / `chapterResult` 为相对路径。
- 支持：`[@attr='val']`、`*=`、`^=`、`$=`、`~=`、`[1]`。
- **禁用**：`contains()`、`starts-with()`、`text()`、`normalize-space()`、`and`、`or`、`|`、`::`、`..`。

### API 规则子集（API 8–10）
- 请求：`GET`/`POST`，`bodyType`: `none`/`json`/`form`。
- **受限 JSONPath**：必须以 `$` 开头，仅支持点路径、`['key']`、`[*]`、`[0]`；**禁用** `$..`、`[?()]`、切片 `[0:2]`、函数调用。
- **API 9 `sourceTemplate`**：`searchApiConfig.sourceTemplate` 用 `@source` 做纯字符串替换（自动 URL 编码原值）。
- **`episodePage` 变量**：`@source`、`@episodeUrl`、`@roadIndex`/`@roadNumber`、`@episodeIndex`/`@episodeNumber`，以及 `variables` 提取的自定义变量。

---

## 交付前检查清单 (Checklist)

- [ ] 规则为**单一 JSON 对象**（批量交付时为 JSON 数组或每行一条 `kazumi://` 链接，且无意外重名）。
- [ ] `name` 非空；`api` 在 `1..10` 内（经 `--normalize` 后为 `"10"`；若需兼容旧版客户端请显式核对最低 API 等级）。
- [ ] 激活的 XPath 字段均以 `//` 开头且仅使用兼容子集。
- [ ] 激活的 API 字段均使用受限 JSONPath；若使用 `sourceTemplate`，包含 `@source` 且 `api >= 9`。
- [ ] 嵌套选集提供有效的 `episodeUrlPath` 或非空 `episodePage.url`；模板变量名无拼写错误。
- [ ] `kazumi_rule_codec.ts` 校验通过，Base64 往返一致；未泄露真实 Cookie / Token / Authorization。
- [ ] `kazumi_rule_probe.ts` 搜索与选集探测成功；若静态无直链已注明原因。
- [ ] 交付包含：格式化规则 JSON、`kazumi://` 导入链接、及提示用户在 **Kazumi 2.5.0 客户端**进行真实播放验证的说明。

---

## 官方资源

- [Kazumi 文档首页](https://kazumi.app/)
- [XPath 规则开发](https://kazumi.app/docs/rules/develop-rules)
- [API 规则开发](https://kazumi.app/docs/rules/develop-api-rules)
- [视频嗅探原理](https://kazumi.app/docs/architecture/video-parser)
- [Kazumi 开源仓库](https://github.com/Predidit/Kazumi)
- [KazumiRules 社区规则仓库](https://github.com/Predidit/KazumiRules)
