# Kazumi XPath 规则开发

## 版本兼容说明

- 纯 XPath 规则兼容 **API 1–10**。
- 新编写规则推荐使用 `"api": "10"`（与 Kazumi 2.5.0 对齐，也是 `kazumi_rule_codec.ts --normalize` 的默认目标版本）；若需分发给旧版客户端，可保持原有合法的 `"1"`–`"7"`（但不要超过 `10`）。
- 启用 `searchMode: "xpath"` 时 `searchURL`、`searchList`、`searchName`、`searchResult` 必填；启用 `chapterMode: "xpath"` 时 `chapterRoads`、`chapterResult` 必填。

## 字段定义

| 字段 | 说明 | 示例 |
|---|---|---|
| `searchURL` | 搜索请求地址模板，必须含 `@keyword` | `https://example.com/search.php?wd=@keyword` |
| `searchList` | 选中每一个搜索结果条目节点 | `//ul[@class='search-list']//li` |
| `searchName` | 相对于单个搜索条目，提取作品名称 | `//h4/a` |
| `searchResult` | 相对于单个搜索条目，提取详情/播放页链接 | `//h4/a` 或 `//p/a[@class='detail']` |
| `chapterRoads` | 选中目标页面中的每一个播放线路容器 | `//div[@class='play-source']//div[@class='road']` |
| `chapterResult` | 相对于单个线路容器，提取该线路下所有剧集链接 | `//ul/li/a` |

---

## 语法支持子集

Kazumi 内部使用轻量级 XPath 解析器，与浏览器 `document.evaluate` 有明显差异。

### 支持的语法

```text
//div                                          # 标签选择
//ul//li                                       # 后代选择
//a                                            # 链接选择
//div[@class='item']                           # 精确属性匹配
//div[@class~='active']                        # 单词列表匹配
//a[@href^='/vod/']                            # 属性前缀匹配
//img[@src$='.webp']                           # 属性后缀匹配
//div[@class*='search']                        # 属性包含匹配（替代 contains）
//li[1]                                        # 序号索引（从 1 开始）
```

### 禁止使用的语法

- **禁用函数**：`contains()`、`starts-with()`、`normalize-space()`、`substring()`、`string()`、`last()`、`text()`。
- **禁用逻辑运算符**：`and`、`or`。
- **禁用轴与联合**：`|`、`::`（如 `ancestor::`、`following-sibling::`）。
- **禁用父级回溯**：`../`。

> [!TIP]
> 常见替换：`contains(@class, 'box')` → `[@class*='box']`；`starts-with(@href, '/play')` → `[@href^='/play']`。

---

## DOM 路径提取方法

1. **定位重复条目 (`searchList`)**：命中每个具体条目（如 `//ul[@id='list']//li`），而非外层 `<ul>`。
2. **提取条目内相对路径 (`searchName`, `searchResult`)**：以单个条目为起点，去掉公共前缀；标题本身为链接时两者可相同。
3. **确认目标页面**：若 `searchResult` 进入详情页则在详情页写选集规则；若直接进播放页则在播放页写选集规则。
4. **定位线路 (`chapterRoads`)**：有几条播放线路就应命中几个独立容器。
5. **提取剧集 (`chapterResult`)**：去除具体集数下标（把 `//li[12]/a` 改为 `//li/a`）。

---

## 浏览器控制台相对路径验证脚本

```javascript
(() => {
  const parentPath = "//li[@class='item']";
  const childPath = "//h3/a";
  const relative = childPath.startsWith("//") ? `.${childPath}` : childPath;

  const parents = document.evaluate(
    parentPath,
    document,
    null,
    XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
    null,
  );
  if (!parents.snapshotLength) {
    return { error: "Parent selector matched 0 nodes" };
  }

  const firstParent = parents.snapshotItem(0);
  const children = document.evaluate(
    relative,
    firstParent,
    null,
    XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
    null,
  );

  return {
    parentCount: parents.snapshotLength,
    childCountInFirstParent: children.snapshotLength,
    firstItemText: children.snapshotItem(0)?.textContent?.trim(),
    firstItemHref: children.snapshotItem(0)?.getAttribute("href"),
  };
})();
```

---

## POST 表单搜索

1. 设置 `"usePost": true`。
2. 在 `searchURL` 中把表单字段写成 Query 参数：`https://example.com/search.php?searchword=@keyword&submit=`。
3. Kazumi 会剥离 Query 并以 `application/x-www-form-urlencoded` 表单发送。

---

## 反反爬虫配置 (`antiCrawlerConfig`)

仅在 **XPath 搜索阶段**返回验证页时触发：WebView 加载搜索页完成验证并保存 Cookie，随后重试 XPath 搜索。

```json
"antiCrawlerConfig": {
  "enabled": true,
  "captchaType": 1,
  "captchaDetectType": 2,
  "captchaDetectValue": "请输入验证码",
  "captchaImage": "//img[@id='captcha_img']",
  "captchaInput": "//input[@name='captcha']",
  "captchaButton": "//button[@id='submit_btn']",
  "captchaScript": ""
}
```

- **`captchaType`（验证方式）**：
  - `1`：图片验证码（Canvas 抓取图片交由用户输入后点击 `captchaButton` 提交）
  - `2`：自动点击按钮（检测到 `captchaButton` 后自动点击，适合简易人机确认）
  - `3`：自定义 JS 脚本（执行 `captchaScript`，无需填写按钮/图片选择器）
- **`captchaDetectType`（检测方式）**：
  - `1`：XPath 检测（存在指定节点时触发）
  - `2`：文本匹配（HTML 包含指定字符串时触发）
  - `3`：正则匹配（正则命中时触发）

> [!NOTE]
> `kazumi_rule_probe.ts` 无法执行 WebView 验证绕过，但会在检测到验证特征或规则 `antiCrawlerConfig` 命中时在 `suggestions` 中明确提示，此时请直接在 Kazumi 2.5.0 客户端内验证。

---

## 完整 XPath 规则骨架（Kazumi 2.5.0 / API 10）

```json
{
  "api": "10",
  "type": "anime",
  "name": "示例站点",
  "version": "1.0",
  "muliSources": true,
  "useWebview": true,
  "useNativePlayer": true,
  "usePost": false,
  "useLegacyParser": false,
  "adBlocker": false,
  "userAgent": "",
  "baseURL": "https://example.com/",
  "searchURL": "https://example.com/search?wd=@keyword",
  "searchList": "//div[@class='search-item']",
  "searchName": "//h3/a",
  "searchResult": "//h3/a",
  "chapterRoads": "//div[@class='playlist-box']",
  "chapterResult": "//ul/li/a",
  "referer": "",
  "searchMode": "xpath",
  "chapterMode": "xpath",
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
