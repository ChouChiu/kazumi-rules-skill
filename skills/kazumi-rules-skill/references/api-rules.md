# Kazumi API Level 8–10 规则开发

## 概述与版本要求

- `searchMode` 或 `chapterMode` 任一阶段为 `"api"` 时，`api` 最低必须为 `"8"`。
- 使用 `searchApiConfig.sourceTemplate` 时，`api` 最低必须为 `"9"`。
- **Kazumi 2.5.0** 当前最高 `apiLevel = 10`（含 M3U8 嗅探、站内代理播放与 brotli/zstd 压缩流支持）；客户端会拒绝 `api > 10` 的规则。
- 通过 `kazumi_rule_codec.ts --normalize` 规范化时，规则 `api` 会统一升级至 `"10"`。
- 旧版 XPath 字段在对应阶段为 API 模式时保留为空字符串 `""`。

---

## 接口请求配置 (`Request`)

每个 API 请求对象（`searchApiConfig.request` 或 `chapterApiConfig.request`）结构如下：

```json
{
  "method": "GET",
  "url": "https://example.com/api/v1/search",
  "headers": {},
  "query": {
    "q": "@keyword",
    "page": 1,
    "limit": 20
  },
  "bodyType": "none"
}
```

- **`method`**：`"GET"` 或 `"POST"`。
- **`url`**：请求基础 URL，支持模板变量（如 `https://example.com/api/video/@source`），替换时自动 URL 编码。
- **`headers`**：请求头对象。如无防盗链或特定要求尽量留空（可通过 `kazumi_curl_to_rule.ts` 自动精简浏览器噪声头）。
- **`query`**：查询参数对象，键与值均支持模板变量。
- **`bodyType`**：`"none"`（GET 固定为 none）、`"json"`（JSON Body）、`"form"`（`application/x-www-form-urlencoded` 表单 Body）。

---

## 受限 JSONPath 语法规范

Kazumi 仅支持受限的 JSONPath 语法子集：

| 表达式写法 | 含义 | 是否支持 |
|---|---|---|
| `$` | 根节点 | 支持 |
| `$.data.videos` | 对象字段属性 | 支持 |
| `$.data.videos[*]` | 数组全部元素（通配符） | 支持 |
| `$.data.videos[0]` | 数组指定下标 | 支持 |
| `$['play-sources']` | 引号读取含特殊字符或中文的键 | 支持 |
| `$..videos` | 递归向下查找 | **不支持** |
| `$.videos[?(@.enabled)]` | 条件过滤 | **不支持** |
| `$.videos[0:2]` | 数组切片 | **不支持** |
| `$.videos.length()` | 函数或计算表达式 | **不支持** |

> [!IMPORTANT]
> - 所有 JSONPath 必须以 `$` 开头。
> - `namePath`、`sourcePath` 相对于 `listPath` 匹配出的单个条目。
> - `episodeNamePath`、`episodeUrlPath` 相对于单个剧集节点。

---

## 搜索阶段配置 (`searchApiConfig`)

```json
"searchMode": "api",
"searchApiConfig": {
  "request": {
    "method": "GET",
    "url": "https://example.com/api/videos/search",
    "query": {
      "q": "@keyword",
      "pageSize": 20
    },
    "bodyType": "none"
  },
  "listPath": "$.data.videos[*]",
  "namePath": "$.name",
  "sourcePath": "$.id"
}
```

### API 9 新增：`sourceTemplate`（bare ID 拼接详情页 URL）

当站点搜索接口只返回纯数字/短字符串 ID（如 `42`），而选集阶段需要完整详情页路径（特别是 `searchMode: "api"` + `chapterMode: "xpath"` 混合模式）时，使用 `sourceTemplate`：

```json
"api": "10",
"searchMode": "api",
"chapterMode": "xpath",
"searchApiConfig": {
  "request": {
    "method": "GET",
    "url": "https://example.com/api/search",
    "query": { "q": "@keyword" },
    "bodyType": "none"
  },
  "listPath": "$.data[*]",
  "namePath": "$.title",
  "sourcePath": "$.id",
  "sourceTemplate": "/GV@source"
},
"chapterRoads": "//div[@class='playlist']",
"chapterResult": "//ul/li/a"
```

> [!TIP]
> - `sourceTemplate` 要求规则 `api >= 9`，且值中必须包含 `@source`。
> - Kazumi 对 `sourceTemplate` 执行**纯字符串替换**（`template.replaceAll('@source', Uri.encodeComponent(source))`），因此 `@source` 可以紧邻字母书写，例如 `/GV@source` 或 `/anime/@source.html`。
> - 若 `sourceTemplate` 为空字符串或留空，则原样保留 `sourcePath` 提取值。`kazumi_rule_codec.ts --normalize` 会自动 trim 并在为空时省略该字段。

---

## 选集阶段配置 (`chapterApiConfig`)

### 1. 嵌套 JSON 格式 (`format: "nested"`)

```json
"chapterMode": "api",
"chapterApiConfig": {
  "request": {
    "method": "GET",
    "url": "https://example.com/api/videos/@source",
    "bodyType": "none"
  },
  "format": "nested",
  "roadsPath": "$.data.playSources[*]",
  "roadNamePath": "$.name",
  "episodesPath": "$.episodes[*]",
  "episodeNamePath": "$.name",
  "episodeUrlPath": "$.url"
}
```

- **`roadsPath`**：线路列表路径。若接口只包含单一线路可留空字符串 `""`——**注意**：对齐 Kazumi 源码，当 `roadsPath` 为空时客户端**不会**读取 `roadNamePath`，会直接命名为 `播放线路1`。
- **`roadNamePath`**：线路名称路径（仅在 `roadsPath` 非空时生效）。留空时自动命名为 `播放线路1`、`播放线路2`。
- **`episodesPath`**：剧集列表路径（相对于单个线路节点；无 `roadsPath` 时相对于根节点）。
- **`episodeNamePath`**：剧集名称路径。
- **`episodeUrlPath`**：剧集播放地址或直链路径。若接口不返回可用 URL，留空并配合 `episodePage`。

### 2. 分隔符字符串格式 (`format: "delimited"`)

适用于 CMS 常见分隔符格式：

```text
线路名: 线路A$$$线路B
剧集数据: 第01集$https://cdn.example/1.m3u8#第02集$https://cdn.example/2.m3u8$$$正片$https://cdn.example/f.m3u8
```

```json
"chapterMode": "api",
"chapterApiConfig": {
  "request": {
    "method": "GET",
    "url": "https://example.com/api/detail?id=@source",
    "bodyType": "none"
  },
  "format": "delimited",
  "roadNamesPath": "$.data.vod_play_from",
  "roadEpisodesPath": "$.data.vod_play_url",
  "roadSeparator": "$$$",
  "episodeSeparator": "#",
  "fieldSeparator": "$"
}
```

默认值：`roadSeparator = "$$$"`、`episodeSeparator = "#"`、`fieldSeparator = "$"`。

---

## 播放页地址构造模板 (`episodePage`)

当 API 返回保护占位符或需构造前端播放页供 WebView 嗅探时使用：

```json
"variables": {
  "slug": "$.data.slug",
  "vid": "$.data.videoId"
},
"episodePage": {
  "url": "https://example.com/video/@slug/play",
  "query": {
    "source": "@roadIndex",
    "episode": "@episodeIndex",
    "v": "@vid"
  }
}
```

| 变量 | 含义 |
|---|---|
| `@source` | 搜索阶段传递的来源标识（经 `sourceTemplate` 处理后的值） |
| `@episodeUrl` | `episodeUrlPath` 提取的原始字符串 |
| `@roadIndex` / `@roadNumber` | 线路序号（从 `0` 开始 / 从 `1` 开始） |
| `@episodeIndex` / `@episodeNumber` | 剧集序号（从 `0` 开始 / 从 `1` 开始） |
| `@<自定义变量>` | `variables` 中通过 JSONPath 从响应根节点提取的值 |

---

## API 10（Kazumi 2.5.0）变化说明

- **M3U8 与站内代理地址增强**：Kazumi 2.5.0（PR `#2942`）强化了 M3U8 解析与站内代理播放地址（如 `/proxy?url=...`、`/api/m3u8?...`）的支持。静态探测可能仅发现代理 URL 或空直链，务必在 Kazumi 2.5.0 客户端内实测起播。
- **brotli 与 zstd 压缩流支持**：站点返回 `Content-Encoding: br` 或 `zstd` 时客户端已原生支持解压，规则中通常无需特殊设置 `Accept-Encoding`。

---

## 完整 API 10 规则骨架

```json
{
  "api": "10",
  "type": "anime",
  "name": "ExampleApi",
  "version": "1.0",
  "muliSources": true,
  "useWebview": true,
  "useNativePlayer": true,
  "usePost": false,
  "useLegacyParser": false,
  "adBlocker": false,
  "userAgent": "",
  "baseURL": "https://www.example.net/",
  "searchURL": "",
  "searchList": "",
  "searchName": "",
  "searchResult": "",
  "chapterRoads": "",
  "chapterResult": "",
  "referer": "",
  "searchMode": "api",
  "chapterMode": "api",
  "searchApiConfig": {
    "request": {
      "method": "GET",
      "url": "https://www.example.net/api/videos/search",
      "headers": {},
      "query": {
        "q": "@keyword",
        "pageSize": 20
      },
      "bodyType": "none"
    },
    "listPath": "$.data.videos[*]",
    "namePath": "$.name",
    "sourcePath": "$.id"
  },
  "chapterApiConfig": {
    "request": {
      "method": "GET",
      "url": "https://www.example.net/api/videos/@source",
      "headers": {},
      "query": {},
      "bodyType": "none"
    },
    "format": "nested",
    "roadsPath": "$.data.playSources[*]",
    "roadNamePath": "$.name",
    "episodesPath": "$.episodes[*]",
    "episodeNamePath": "$.name",
    "episodeUrlPath": "",
    "variables": {
      "slug": "$.data.slug"
    },
    "episodePage": {
      "url": "https://www.example.net/video/@slug/play",
      "query": {
        "source": "@roadIndex",
        "episode": "@episodeIndex"
      }
    }
  },
  "antiCrawlerConfig": {
    "enabled": false,
    "captchaType": 1,
    "captchaImage": "",
    "captchaInput": "",
    "captchaButton": "",
    "captchaDetectType": 1,
    "captchaDetectValue": "",
    "captchaScript": ""
  }
}
```
