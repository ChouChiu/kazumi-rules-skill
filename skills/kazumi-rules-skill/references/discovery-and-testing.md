# 抓包分析、curl 转骨架、批量导入与分级测试

## Chrome DevTools 抓包分析

1. **抓取搜索请求**：
   - 打开 DevTools（F12）→ **Network** → 勾选 **Fetch/XHR**。
   - 搜索真实番剧关键词（如「葬送的芙莉莲」），记录 URL、Method、Query / Body、Response 类型与 JSON 结构。
   - 若命中可用 JSON 接口，右键该请求 → **Copy** → **Copy as cURL**，保存到 `/tmp/search.curl`。
2. **抓取选集请求**：
   - 清空网络记录后进入详情页，确认选集请求如何引用搜索阶段返回的 ID/slug（`@source`）。
   - 若搜索返回 bare ID 而详情页是服务端 HTML，改用 `searchMode: "api"` + `chapterMode: "xpath"` + API 9 `searchApiConfig.sourceTemplate`。
3. **观察播放页与媒体流**：
   - 点击某一集播放，检查返回的是直链（m3u8/mp4）、前端播放页（配合 `episodePage`）还是站内代理地址（如 `/api/m3u8?url=...`）。

---

## 一键将 `curl` 转为 Kazumi API 规则骨架

> [!IMPORTANT]
> 命令中的 `<skill-dir>` 指 `SKILL.md` 所在目录（例如 `~/.agents/skills/kazumi-rules-skill` 或仓库内的 `skills/kazumi-rules-skill`）。

```bash
# 搜索请求直接生成完整 API 10 规则骨架，并替换 @keyword
node <skill-dir>/scripts/kazumi_curl_to_rule.ts /tmp/search.curl \
  --phase search \
  --keyword "葬送的芙莉莲" \
  --full-rule \
  --name "ExampleSite" \
  --output /tmp/rule.json \
  --report

# 选集请求生成 chapterApiConfig 片段，并替换 @source
node <skill-dir>/scripts/kazumi_curl_to_rule.ts /tmp/chapter.curl \
  --phase chapter \
  --source "42" \
  --report
```

工具会自动执行：
- 拆分 URL Query 参数与判断 `bodyType`（`none` / `json` / `form`）。
- 剔除浏览器噪声头（`sec-ch-ua*`、`sec-fetch-*`、`priority`、`accept-encoding`、`cookie` 等）。
- 脱敏敏感字段为 `<redacted>` 并在 `warnings` 中提示是否需确认无状态复现。
- 提取 `suggestedReferer` / `suggestedUserAgent` / `detectedBaseURL` 供按需配置。

### curl 最小化复现与脱敏原则

- 若 `warnings` 提示曾存在 `Cookie` 或 `Authorization`，先用剔除凭证后的最小 `curl` 复现确认接口是否仍返回目标数据。
- 若必须依赖短效动态 Token、强滑块或前端加密签名，该 API 不适合直接入规则；考虑切回 XPath 或放弃该站点。
- 公开规则、日志与示例严禁保留真实 Cookie、Token、Authorization 或 API Key，统一使用 `<redacted>`。

---

## 多层分级测试流程

```text
1. curl 转骨架与最小复现 → 2. Codec 校验与升级(API 10) → 3. Probe 分阶段探测 → 4. Kazumi 导入测试 → 5. 播放器实测起播
```

### 步骤 1：本地校验、规范化与编解码

```bash
# 单条校验并统一升级至 API 10
node <skill-dir>/scripts/kazumi_rule_codec.ts /tmp/rule.json \
  --normalize \
  --output /tmp/rule.normalized.json \
  --link-output /tmp/rule.link \
  --report
```

### 步骤 2：分阶段网络探测

先单测搜索，确认提取字段与 `sourceTemplate` 正确后再测选集，最后跑全链路：

```bash
# 仅验证搜索（检查 itemCount、selectedRawSource、selectedSource）
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --phase search --keyword "葬送的芙莉莲"

# 跳过搜索，直接调试选集与播放页
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --phase chapter --source "/GV42" --probe-iframe

# 完整链路探测
node <skill-dir>/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --keyword "葬送的芙莉莲" \
  --probe-iframe \
  --report-output /tmp/probe.json
```

### 步骤 3：Kazumi 2.5.0 客户端真实测试

1. 将生成的 `kazumi://` 链接（或批量文件）导入 Kazumi 2.5.0。
2. 进入规则详情页点击**测试**，核对搜索文本、线路名、剧集数量和排序。
3. 点击任意剧集进入播放器，确认能够正常起播与拖拽进度条。

> [!IMPORTANT]
> 静态 HTTP 探测无法执行前端 JS 播放器逻辑，**Kazumi 客户端内的实播测试是唯一决定性的验证标准**。

---

## Kazumi 2.5.0 批量规则导入与自定义仓库

- **批量导入（PR `#2488`）**：Kazumi 2.5.0 支持一次导入 JSON 数组（元素可为规则对象或 `kazumi://` 字符串）以及夹杂文本的多条 `kazumi://` 链接。
  - 导入时按规则名忽略大小写去重（同名规则后者覆盖前者）。
  - 可用 `kazumi_rule_codec.ts --bulk --normalize --report` 在导入前统一校验并检查 `duplicateNames` 与 `parseFailures`。
- **移除默认规则与自定义仓库（PR `#2487`）**：Kazumi 2.5.0 已移除内置默认规则，并支持配置自定义规则仓库源与镜像切换。发布规则时务必确保 `name` 非空且 `api` 不超过目标客户端版本（当前为 `10`）。
