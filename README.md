# Kazumi Rules Skill

面向 [Kazumi 2.5.0（规则 API Level 10）](https://kazumi.app/) 的规则开发 Skill，兼容旧版 API 1–9 规则。支持 XPath 规则、JSON API 规则、混合模式（含 API 9 `sourceTemplate`）、批量规则校验与编解码，以及 `curl` 一键生成规则骨架。

## 功能特性

- **对齐 Kazumi 2.5.0 / API 10**：覆盖 API 1–10 能力矩阵、API 9 `searchApiConfig.sourceTemplate`（bare ID 拼详情页 URL）、API 10 M3U8 站内代理与 brotli/zstd 支持、以及批量规则导入与自定义规则仓库说明。
- **`curl` 转规则骨架（`kazumi_curl_to_rule.ts`）**：解析 Chrome/Firefox `Copy as cURL`，自动拆 Query、判定 `bodyType`、剔除浏览器噪声头、脱敏敏感凭证并替换 `@keyword`/`@source`。
- **单条 & 批量规则校验编解码（`kazumi_rule_codec.ts`）**：严格校验 XPath/JSONPath 子集、API 等级范围（1–10）、`sourceTemplate` 与 `name` 非空；支持 `--normalize` 统一升级至 API 10，以及 JSON 数组/多条 `kazumi://` 链接批量校验与重名检测。
- **分阶段探测与启发式诊断（`kazumi_rule_probe.ts`）**：支持 `--phase search|chapter|all`、`sourceTemplate`（含 `/GV@source`）、无 `roadsPath` 运行时对齐，并自动识别 403/Cloudflare/验证码/SPA 空壳/站内代理 M3U8。
- **重构文档体系**：`SKILL.md` + 4 篇参考文档（XPath / API / 抓包测试 / 独立排障手册），统一使用 `<skill-dir>` 路径约定以兼容全局安装。

## 内置工具

要求 Node.js 22.18+，无需构建、无需安装 npm 依赖：

```bash
# 1. 将浏览器 Copy as cURL 转为脱敏的 API 10 规则骨架
node skills/kazumi-rules-skill/scripts/kazumi_curl_to_rule.ts /tmp/search.curl \
  --phase search --keyword "葬送的芙莉莲" --full-rule \
  --name "ExampleSite" --output /tmp/rule.json --report

# 2. 校验、规范化（升级至 API 10）并生成导入链接（支持 --bulk 批量模式）
node skills/kazumi-rules-skill/scripts/kazumi_rule_codec.ts /tmp/rule.json \
  --normalize \
  --output /tmp/rule.normalized.json \
  --link-output /tmp/rule.link \
  --report

# 3. 分阶段或全链路探测规则
node skills/kazumi-rules-skill/scripts/kazumi_rule_probe.ts /tmp/rule.normalized.json \
  --phase all --keyword "葬送的芙莉莲" --probe-iframe --report-output /tmp/probe.json
```

## 文档目录

- [skills/kazumi-rules-skill/SKILL.md](skills/kazumi-rules-skill/SKILL.md) — 主入口与 API 1–10 速查
- [skills/kazumi-rules-skill/references/xpath-rules.md](skills/kazumi-rules-skill/references/xpath-rules.md) — XPath 子集、POST 表单与 `antiCrawlerConfig`
- [skills/kazumi-rules-skill/references/api-rules.md](skills/kazumi-rules-skill/references/api-rules.md) — API 8–10 请求、`sourceTemplate`、`nested`/`delimited` 与 `episodePage`
- [skills/kazumi-rules-skill/references/discovery-and-testing.md](skills/kazumi-rules-skill/references/discovery-and-testing.md) — 抓包、curl 转骨架、批量导入与分层实测
- [skills/kazumi-rules-skill/references/troubleshooting.md](skills/kazumi-rules-skill/references/troubleshooting.md) — 常见故障与排障手册

## 运行测试

```bash
npm --prefix skills/kazumi-rules-skill test
```

## 安装

```bash
npx skills add ChouChiu/kazumi-rules-skill -y -g
```

## 相关资源

- [Kazumi 官网](https://kazumi.app/)
- [Kazumi XPath 规则开发](https://kazumi.app/docs/rules/develop-rules)
- [Kazumi API 规则开发](https://kazumi.app/docs/rules/develop-api-rules)
- [Kazumi 视频嗅探原理](https://kazumi.app/docs/architecture/video-parser)
- [Kazumi 源码仓库](https://github.com/Predidit/Kazumi)
- [Kazumi 社区规则仓库](https://github.com/Predidit/KazumiRules)
