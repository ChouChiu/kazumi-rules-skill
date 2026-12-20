# 常见故障与排障手册

使用 `kazumi_rule_probe.ts` 或在 Kazumi 2.5.0 客户端测试遇到异常时，按症状对照排查。

---

## 1. HTTP 403 / 429 / 503 与反爬虫拦截

| 现象 / 诊断提示 | 排查步骤 |
|---|---|
| `HTTP 403` 且仅缺少请求头 | 确认最小 `curl` 是否需要 `Referer`（写入根字段 `referer` 或 `request.headers.Referer`）或特定 `User-Agent`（写入 `userAgent`）。 |
| `cf-mitigated=challenge` / `Cloudflare challenge` | 站点存在 Cloudflare / Turnstile 盾。静态 HTTP 请求无法绕过：检查是否存在无盾 JSON API；若是 XPath 站点可评估 `antiCrawlerConfig`（`captchaType: 2` 或 `3`），并在 Kazumi 客户端 WebView 中实测。 |
| `verification prompt text` / `antiCrawlerConfig matched` | 站点返回验证码页。`antiCrawlerConfig` 仅在 **XPath 搜索阶段**生效；确认 `captchaDetectType`（1=XPath / 2=文本 / 3=正则）与 `captchaDetectValue` 能稳定命中拦截页，且不会误命中正常搜索结果。 |
| `HTTP 429` | 请求频率受限，拉大间隔后复测，避免在探测脚本里高频重试。 |

---

## 2. 搜索返回 0 条结果

1. **SPA 空壳 HTML**（`probe` 提示 `SPA shell`）：
   - 站点搜索页由前端 JS 渲染，XPath 拿到的只有 `<div id="app"></div>` 和 `<script>`。
   - **解法**：打开 DevTools Network（Fetch/XHR），用 `kazumi_curl_to_rule.ts` 提取 JSON API，改为 `searchMode: "api"`；若详情页仍是服务端 HTML，配合 API 9 `searchApiConfig.sourceTemplate` 走 `api + xpath` 混合模式。
2. **XPath 选择器不兼容或范围错误**：
   - 检查是否误用了 `contains()`、`starts-with()`、`text()`、`and`/`or`、`|`、`::`、`..`（先跑 `kazumi_rule_codec.ts`）。
   - 确认 `searchList` 命中**每个重复条目节点**，而非外层容器；`searchName` / `searchResult` 相对单个条目书写，并以 `//` 开头。
3. **JSONPath 越界或相对路径错误**：
   - 确认没有使用 `$..`、`[?()]`、切片或函数。
   - 确认 `namePath` 与 `sourcePath` 是相对于 `listPath` 单个元素（不要重复外层 `$.data`）。
4. **POST 搜索配置误用**：
   - XPath POST 搜索需要 `"usePost": true` 且把参数写在 `searchURL` 的 Query 中。
   - API POST 请求应在 `request.bodyType` 设 `"json"` 或 `"form"`，并提供 `request.body`。

---

## 3. 选集为空 / 线路名称异常

1. **无 `roadsPath` 时 `roadNamePath` 不生效**：
   - 对齐 Kazumi 2.5.0 `ApiRuleStrategy`：当 `chapterApiConfig.roadsPath` 为空时，客户端不会读取 `roadNamePath`，线路固定命名为 `播放线路1`。如需自定义线路名，确保 `roadsPath` 指向包含线路对象的数组。
2. **`sourceTemplate` 拼接结果不对**：
   - 用 `kazumi_rule_probe.ts --phase search` 对比 `selectedRawSource` 与 `selectedSource`。
   - `sourceTemplate` 为纯字符串替换（如 `/GV@source`），原值会被 URL 编码；若原值本身已是路径（如 `anime/123`），不要再套 `encodeURIComponent` 型模板，直接留空 `sourceTemplate` 或调整 `sourcePath`。
3. **Delimited 分隔符解析跳过条目**：
   - 检查 `probe` 报告中的 `playlist.diagnostics`（例如 `lacks field separator`），确认 `roadSeparator`（默认 `$$$`）、`episodeSeparator`（默认 `#`）、`fieldSeparator`（默认 `$`）与接口实际返回一致。
4. **`episodePage` 缺少变量或下标偏移**：
   - 检查 `variables` 中提取的 JSONPath 是否在接口返回中存在（任一变量匹配为空会直接抛错）。
   - 核对网站播放页从 `0` 开始还是从 `1` 开始（分别使用 `@roadIndex`/`@episodeIndex` 与 `@roadNumber`/`@episodeNumber`）。

---

## 4. 播放页探测无直链 / 无法起播

- **静态无直链但有 iframe**：`probe --probe-iframe` 若只找到 iframe 或 JS 播放器，请尝试在 Kazumi 中切换 `useLegacyParser`（或检查 `referer` / `userAgent`），最终以客户端 WebView 嗅探结果为准。
- **站内代理 M3U8 地址**（提示 `API 10`）：Kazumi 2.5.0 已强化 M3U8 解析与站内代理播放地址支持；若用户在旧版客户端无法播放，提示升级至 Kazumi 2.5.0+。
- **协议或端口被改写**：确保 `baseURL` 协议（`http`/`https`）和端口与站点一致；相对路径会基于 `baseURL` 规范化。

---

## 5. 客户端导入报错

| 报错信息 | 原因与修复 |
|---|---|
| `规则需要更高版本客户端` | `api` 数值大于当前客户端支持的 `apiLevel`（Kazumi 2.5.0 为 `10`）。检查 `api` 字段并运行 `kazumi_rule_codec.ts` 校验。 |
| `规则名称不能为空` | `name` 缺失或仅含空白字符，补齐有效名称。 |
| `详情页地址模板必须引用 @source` | `searchApiConfig.sourceTemplate` 非空但缺少 `@source`。 |
| 批量导入后规则数量少于预期 | Kazumi 按 `name` 忽略大小写去重（后者覆盖前者）。用 `kazumi_rule_codec.ts --bulk --report` 检查 `duplicateNames` 与 `parseFailures`。 |
| Base64 / 链接解析失败 | 包含 XPath 单双引号的 JSON 直接放 Shell 容易被破坏，应先写入文件再交给 `kazumi_rule_codec.ts` 编解码。 |
