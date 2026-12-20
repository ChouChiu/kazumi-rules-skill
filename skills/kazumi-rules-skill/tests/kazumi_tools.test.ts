import assert from "node:assert/strict";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { after, before, test } from "node:test";
import {
	buildBulkReport,
	CURRENT_API_LEVEL,
	decodePayload,
	encodeRule,
	findKazumiRuleLinkSegments,
	normalizeRule,
	parseBulkRules,
	type Rule,
	validateJsonPath,
	validateRule,
} from "../scripts/kazumi_rule_codec.ts";
import {
	buildApiRequestScaffold,
	buildRuleScaffold,
	parseCurlCommand,
} from "../scripts/kazumi_curl_to_rule.ts";
import {
	diagnoseResponse,
	HttpClient,
	jsonpathRead,
	normalizeUrl,
	parseChapters,
	parseSearch,
	prepareApiRequest,
	probe,
	sanitizedCurl,
} from "../scripts/kazumi_rule_probe.ts";

function baseRule(): Rule {
	return {
		api: "8",
		type: "anime",
		name: "fixture",
		version: "1.0",
		muliSources: true,
		useWebview: true,
		useNativePlayer: true,
		usePost: false,
		useLegacyParser: false,
		adBlocker: false,
		userAgent: "",
		baseURL: "https://example.com/",
		searchURL: "https://example.com/search?q=@keyword",
		searchList: "//article[@class='result']",
		searchName: "//h2/a",
		searchResult: "//h2/a",
		chapterRoads: "//div[@class='road']",
		chapterResult: "//a",
		referer: "",
		searchMode: "xpath",
		chapterMode: "xpath",
		antiCrawlerConfig: { enabled: false },
	};
}

const apiSearch = (url: string): Rule => ({
	request: { method: "GET", url, query: { q: "@keyword" } },
	listPath: "$.data[*]",
	namePath: "$.name",
	sourcePath: "$.source",
});

const apiChapters = (url: string): Rule => ({
	request: { method: "GET", url, query: { id: "@source" } },
	format: "nested",
	roadsPath: "$.data.roads[*]",
	roadNamePath: "$.name",
	episodesPath: "$.episodes[*]",
	episodeNamePath: "$.name",
	episodeUrlPath: "$.url",
});

test("legacy XPath defaults to XPath", () => {
	const rule = baseRule();
	rule.api = "7";
	delete rule.searchMode;
	delete rule.chapterMode;
	assert.deepEqual(validateRule(rule), []);
});

test("normalizeRule produces canonical structure", () => {
	const minimal = {
		name: "Minimal",
		baseURL: "https://example.com/",
		searchURL: "https://example.com/search?q=@keyword",
		searchList: "//li",
		searchName: "//a",
		searchResult: "//a",
		chapterRoads: "//div",
		chapterResult: "//a",
	};
	const normalized = normalizeRule(minimal);
	assert.equal(normalized.api, String(CURRENT_API_LEVEL));
	assert.equal(normalized.api, "10");
	assert.equal(normalized.type, "anime");
	assert.equal(normalized.muliSources, true);
	assert.equal(normalized.useWebview, true);
	assert.equal(normalized.searchMode, "xpath");
	assert.equal(normalized.chapterMode, "xpath");
	assert.equal(typeof normalized.antiCrawlerConfig, "object");
	assert.deepEqual(validateRule(normalized), []);
});

test("API-only and mixed rules validate", () => {
	for (const [searchMode, chapterMode] of [
		["api", "api"],
		["api", "xpath"],
		["xpath", "api"],
	]) {
		const rule = {
			...baseRule(),
			searchMode,
			chapterMode,
			searchApiConfig: apiSearch("https://example.com/api/search"),
			chapterApiConfig: apiChapters("https://example.com/api/chapter"),
		};
		assert.deepEqual(validateRule(rule), []);
	}
});

test("API mode requires level 8", () => {
	const rule = {
		...baseRule(),
		api: "7",
		searchMode: "api",
		searchApiConfig: apiSearch("https://example.com/api/search"),
	};
	assert(
		validateRule(rule).includes(
			"API search/chapter mode requires api level 8 or newer",
		),
	);
});

test("XPath predicates preserve quotes", () => {
	const rule = { ...baseRule(), searchList: "//article[@class=result]" };
	assert(
		validateRule(rule).some((error) =>
			error.includes("unsupported or unquoted predicate"),
		),
	);
});

test("restricted JSONPath", () => {
	for (const path of ["$", "$.data[*]", "$['play-sources'][0]"]) {
		assert.equal(validateJsonPath(path), null);
	}
	for (const path of [
		"$..data",
		"$.data[?(@.ok)]",
		"$.data[0:2]",
		"$.data.length()",
	]) {
		assert.notEqual(validateJsonPath(path), null);
	}
});

test("Kazumi link variants", () => {
	const rule = baseRule();
	const payload = encodeRule(rule);
	const urlsafe = Buffer.from(JSON.stringify(rule)).toString("base64url");
	for (const value of [
		`KAZUMI://${payload}`,
		`kazumi:${urlsafe}`,
		`kazumi://${encodeURIComponent(payload)}`,
		`kazumi://${payload.slice(0, 20)}\n${payload.slice(20)}`,
	]) {
		assert.deepEqual(decodePayload(value), rule);
	}
});

test("JSONPath reads Unicode quoted fields", () => {
	const doc = { data: { items: [1, 2] }, 中文字段: "值" };
	assert.deepEqual(jsonpathRead(doc, "$.data.items[*]"), [1, 2]);
	assert.deepEqual(jsonpathRead(doc, "$['中文字段']"), ["值"]);
});

test("nested and delimited chapters", () => {
	const rule = baseRule();
	rule.chapterApiConfig = {
		format: "delimited",
		roadNamesPath: "$.names",
		roadEpisodesPath: "$.episodes",
		roadSeparator: "$$$",
		episodeSeparator: "#",
		fieldSeparator: "$",
	};
	const [roads, diagnostics] = parseChapters(
		JSON.stringify({
			names: "A$$$B",
			episodes: "01$http://cdn/1.m3u8#bad$$$正片$http://cdn/2.m3u8",
		}),
		"api",
		rule,
		"id",
		rule.baseURL,
	);
	assert.deepEqual(
		roads.map((road) => road.name),
		["A", "B"],
	);
	assert.equal(diagnostics.length, 1);

	rule.chapterApiConfig = {
		format: "nested",
		roadsPath: "$.data.roads[*]",
		roadNamePath: "",
		episodesPath: "$.episodes[*]",
		episodeNamePath: "$.name",
		episodeUrlPath: "",
		variables: { slug: "$.data.slug" },
		episodePage: {
			url: "/play/@slug",
			query: { r: "@roadNumber", e: "@episodeIndex" },
		},
	};
	const [nested] = parseChapters(
		JSON.stringify({
			data: {
				slug: "abc",
				roads: [{ episodes: [{ name: "01" }, { name: "02" }] }],
			},
		}),
		"api",
		rule,
		"source",
		rule.baseURL,
	);
	assert.equal(
		nested[0].episodes[1].url,
		"https://example.com/play/abc?r=1&e=1",
	);
});

test("request and curl redact secrets", () => {
	const request = prepareApiRequest(
		{
			method: "POST",
			url: "https://example.com/api/@source",
			headers: { Authorization: "Bearer secret" },
			query: { access_token: "query-secret" },
			bodyType: "json",
			body: { nested: { token: "secret" }, id: "@source" },
		},
		{ source: "a/b" },
	);
	const curl = sanitizedCurl(request);
	assert(request.url.includes("a%2Fb"));
	assert(!curl.includes("Bearer secret"));
	assert(!curl.includes("query-secret"));
	assert(!curl.includes('"token":"secret"'));
});

test("URL normalization preserves required protocols", () => {
	assert.equal(
		normalizeUrl("http://example.com/", "/play/1"),
		"http://example.com/play/1",
	);
	assert.equal(
		normalizeUrl("https://example.com/", "http://cdn.other/play"),
		"http://cdn.other/play",
	);
	assert.equal(
		normalizeUrl("https://example.com/", "http://example.com:8080/play"),
		"http://example.com:8080/play",
	);
});

let base = "";
const server = createServer(
	async (req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", base);
		const send = (body: string, type = "text/html") => {
			res.writeHead(200, { "content-type": `${type}; charset=utf-8` });
			res.end(body);
		};
		if (req.method === "GET" && url.pathname === "/search") {
			send(
				'<article class="result"><h2><a href="/detail/1">Fixture</a></h2></article>',
			);
		} else if (req.method === "GET" && url.pathname === "/detail/1") {
			send('<div class="road"><a href="/play/1">01</a></div>');
		} else if (req.method === "GET" && url.pathname === "/GV42") {
			send('<div class="road"><a href="/play/1">01</a></div>');
		} else if (req.method === "GET" && url.pathname === "/api/search") {
			send(
				JSON.stringify({
					data: [
						{
							name: "Fixture",
							source:
								url.searchParams.get("kind") === "url"
									? `${base}/detail/1`
									: "1",
						},
					],
				}),
				"application/json",
			);
		} else if (req.method === "GET" && url.pathname === "/api/chapter") {
			send(
				JSON.stringify({
					data: {
						roads: [{ name: "A", episodes: [{ name: "01", url: "/play/1" }] }],
					},
				}),
				"application/json",
			);
		} else if (req.method === "GET" && url.pathname === "/play/1") {
			send('<script>const src="https://cdn.example/video.m3u8";</script>');
		} else if (
			req.method === "GET" &&
			url.pathname === "/cookie-result" &&
			req.headers.cookie?.includes("session=fixture")
		) {
			send('{"cookie":true}', "application/json");
		} else if (req.method === "POST" && url.pathname === "/post-form") {
			let body = "";
			for await (const chunk of req) body += chunk;
			if (
				url.search === "?page=1" &&
				req.headers["x-test"] === "ok" &&
				body === "q=Fixture"
			) {
				res.writeHead(302, {
					"set-cookie": "session=fixture; Path=/",
					location: "/cookie-result",
				});
				res.end();
			} else {
				res.writeHead(400).end();
			}
		} else if (req.method === "POST" && url.pathname === "/post-json") {
			let body = "";
			for await (const chunk of req) body += chunk;
			send(JSON.stringify({ received: JSON.parse(body) }), "application/json");
		} else {
			res.writeHead(404).end();
		}
	},
);

before(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("missing address");
	}
	base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
	await new Promise<void>((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
});

test("probe supports all mode combinations", async () => {
	for (const [searchMode, chapterMode] of [
		["xpath", "xpath"],
		["api", "api"],
		["api", "xpath"],
		["xpath", "api"],
	]) {
		const rule = {
			...baseRule(),
			baseURL: `${base}/`,
			searchMode,
			chapterMode,
			searchURL: `${base}/search?q=@keyword`,
			searchApiConfig: apiSearch(
				`${base}/api/search?kind=${chapterMode === "xpath" ? "url" : "id"}`,
			),
			chapterApiConfig: apiChapters(`${base}/api/chapter`),
		};
		const report = await probe(rule, {
			keyword: "Fixture",
			timeout: 5,
			resultIndex: 0,
			maxChapters: 5,
			maxMedia: 5,
			maxIframes: 3,
			probeIframe: false,
		});
		assert.equal(
			report.ok,
			true,
			`${searchMode}/${chapterMode}: ${JSON.stringify(report)}`,
		);
	}
});

test("HTTP handles POST, headers, redirects, cookies, JSON and form", async () => {
	const client = new HttpClient({ userAgent: "", referer: "" }, 5);
	const form = prepareApiRequest(
		{
			method: "POST",
			url: `${base}/post-form`,
			headers: { "X-Test": "ok" },
			query: { page: 1 },
			bodyType: "form",
			body: { q: "@keyword" },
		},
		{ keyword: "Fixture" },
	);
	const [raw, url] = await client.fetch(form);
	assert.deepEqual(JSON.parse(raw), { cookie: true });
	assert.equal(url, `${base}/cookie-result`);
	const jsonRequest = prepareApiRequest(
		{
			method: "POST",
			url: `${base}/post-json`,
			bodyType: "json",
			body: { keyword: "@keyword" },
		},
		{ keyword: "Fixture" },
	);
	assert.deepEqual(JSON.parse((await client.fetch(jsonRequest))[0]), {
		received: { keyword: "Fixture" },
	});
});

test("API 10 upper bound and non-empty name validation", () => {
	const futureRule = { ...baseRule(), api: "11" };
	assert(
		validateRule(futureRule).some((error) =>
			error.includes(`exceeds Kazumi 2.5.0 maximum (${CURRENT_API_LEVEL})`),
		),
	);
	const unnamed = { ...baseRule(), name: "   " };
	assert(
		validateRule(unnamed).includes("name must be a non-empty string"),
	);
});

test("sourceTemplate validation and normalization (API 9)", () => {
	const missingVar = {
		...baseRule(),
		api: "9",
		searchMode: "api",
		searchApiConfig: {
			...apiSearch("https://example.com/api/search"),
			sourceTemplate: "/detail/fixed",
		},
	};
	assert(
		validateRule(missingVar).includes(
			"searchApiConfig.sourceTemplate must contain @source",
		),
	);

	const tooOld = {
		...baseRule(),
		api: "8",
		searchMode: "api",
		searchApiConfig: {
			...apiSearch("https://example.com/api/search"),
			sourceTemplate: "/GV@source",
		},
	};
	assert(
		validateRule(tooOld).includes(
			"searchApiConfig.sourceTemplate requires api level 9 or newer",
		),
	);

	for (const api of ["9", "10"]) {
		const valid = {
			...baseRule(),
			api,
			searchMode: "api",
			searchApiConfig: {
				...apiSearch("https://example.com/api/search"),
				sourceTemplate: "/GV@source",
			},
		};
		assert.deepEqual(validateRule(valid), []);
	}

	const normalizedTrimmed = normalizeRule({
		...tooOld,
		searchApiConfig: {
			...tooOld.searchApiConfig,
			sourceTemplate: "  /GV@source  ",
		},
	});
	assert.equal(normalizedTrimmed.api, "10");
	assert.equal(normalizedTrimmed.searchApiConfig.sourceTemplate, "/GV@source");
	assert.deepEqual(validateRule(normalizedTrimmed), []);

	const normalizedEmpty = normalizeRule({
		...tooOld,
		searchApiConfig: {
			...tooOld.searchApiConfig,
			sourceTemplate: "   ",
		},
	});
	assert.equal("sourceTemplate" in normalizedEmpty.searchApiConfig, false);
});

test("bulk rule parsing, prose-wrapped links, and duplicate detection", () => {
	const r1 = { ...baseRule(), name: "Alpha" };
	const r2 = { ...baseRule(), name: "alpha" };
	const mixedJson = JSON.stringify([r1, `kazumi://${encodeRule(r2)}`]);
	const parsedJson = parseBulkRules(mixedJson);
	assert.equal(parsedJson.parseFailures.length, 0);
	assert.equal(parsedJson.rules.length, 2);
	assert.deepEqual(parsedJson.duplicateNames, ["alpha"]);
	const report = buildBulkReport(
		parsedJson.rules,
		parsedJson.parseFailures,
		parsedJson.duplicateNames,
	);
	assert.equal(report.ok, true);
	assert.equal(report.total, 2);
	assert.equal(report.validCount, 2);

	const prose = `Rule 1:\nkazumi://${encodeRule(r1)} some trailing note\nRule 2: kazumi://${encodeRule({ ...baseRule(), name: "Beta" })} end!`;
	assert.equal(findKazumiRuleLinkSegments(prose).length, 2);
	const parsedLinks = parseBulkRules(prose);
	assert.equal(parsedLinks.parseFailures.length, 0);
	assert.deepEqual(
		parsedLinks.rules.map((r) => r.name),
		["Alpha", "Beta"],
	);
});

test("curl-to-rule parses GET/POST, strips noise, redacts secrets, and substitutes vars", () => {
	const getCurl = `curl 'https://example.com/api/search?q=%E8%8A%99%E8%8E%89%E8%8E%B2&page=1' \\
  -H 'sec-ch-ua: "Chromium";v="130"' \\
  -H 'priority: u=1, i' \\
  -H 'Cookie: sid=secret123' \\
  -H 'Authorization: Bearer topsecret' \\
  -H 'X-Custom: ok' \\
  -H 'Referer: https://example.com/' \\
  --compressed`;
	const parsedGet = parseCurlCommand(getCurl);
	const scaffoldGet = buildApiRequestScaffold(parsedGet, {
		keyword: "芙莉莲",
	});
	assert.equal(scaffoldGet.request.method, "GET");
	assert.equal(scaffoldGet.request.query.q, "@keyword");
	assert.equal(scaffoldGet.request.query.page, "1");
	assert.equal(scaffoldGet.request.headers["X-Custom"], "ok");
	assert.equal(scaffoldGet.request.headers.Authorization, "<redacted>");
	assert.equal("sec-ch-ua" in scaffoldGet.request.headers, false);
	assert.equal("Cookie" in scaffoldGet.request.headers, false);
	assert.equal(scaffoldGet.suggestedReferer, "https://example.com/");
	assert(scaffoldGet.warnings.length >= 2);

	const fullRule = buildRuleScaffold(scaffoldGet, {
		phase: "search",
		fullRule: true,
		name: "CurlFixture",
	});
	assert.equal(fullRule.api, "10");
	assert.equal(fullRule.searchMode, "api");
	assert.deepEqual(validateRule(fullRule), []);

	const postJson = `curl -X POST 'https://example.com/api/detail/42' -H 'Content-Type: application/json' --data-raw '{"id":"42","token":"abc"}'`;
	const scaffoldPost = buildApiRequestScaffold(parseCurlCommand(postJson), {
		source: "42",
	});
	assert.equal(scaffoldPost.request.method, "POST");
	assert.equal(scaffoldPost.request.bodyType, "json");
	assert.equal(scaffoldPost.request.url, "https://example.com/api/detail/@source");
	assert.equal(scaffoldPost.request.body.id, "@source");
	assert.equal(scaffoldPost.request.body.token, "<redacted>");

	const getFlag = `curl -G 'https://example.com/search' --data-urlencode 'wd=test'`;
	const parsedG = parseCurlCommand(getFlag);
	assert.equal(parsedG.method, "GET");
	assert.equal(parsedG.query.wd, "test");
	assert.equal(parsedG.bodyType, "none");
});

test("probe supports sourceTemplate (including /GV@source) and phased probing", async () => {
	const apiSearchItems = JSON.stringify({
		data: [{ name: "GVItem", source: "42" }],
	});
	const [parsedItems] = parseSearch(
		apiSearchItems,
		"api",
		{
			searchApiConfig: {
				listPath: "$.data[*]",
				namePath: "$.name",
				sourcePath: "$.source",
				sourceTemplate: "/GV@source",
			},
		},
		"https://example.com/",
	);
	assert.equal(parsedItems[0].source, "/GV42");
	assert.equal(parsedItems[0].rawSource, "42");

	const hybridRule: Rule = {
		...baseRule(),
		api: "10",
		baseURL: `${base}/`,
		searchMode: "api",
		chapterMode: "xpath",
		searchApiConfig: {
			...apiSearch(`${base}/api/search?kind=id`),
			sourceTemplate: "/detail/@source",
		},
	};
	const searchOnly = await probe(hybridRule, {
		keyword: "Fixture",
		phase: "search",
		timeout: 5,
		resultIndex: 0,
		maxChapters: 5,
		maxMedia: 5,
		maxIframes: 3,
		probeIframe: false,
	});
	assert.equal(searchOnly.ok, true);
	assert.equal(searchOnly.search.selectedRawSource, "1");
	assert.equal(searchOnly.search.selectedSource, "/detail/1");
	assert.deepEqual(searchOnly.playlist, {});

	const chapterOnly = await probe(hybridRule, {
		keyword: "Fixture",
		phase: "chapter",
		source: "/GV42",
		timeout: 5,
		resultIndex: 0,
		maxChapters: 5,
		maxMedia: 5,
		maxIframes: 3,
		probeIframe: false,
	});
	assert.equal(chapterOnly.ok, true);
	assert.equal(chapterOnly.search.skipped, true);
	assert.equal(chapterOnly.playlist.ok, true);
	assert.equal(chapterOnly.parse.ok, true);
});

test("parseChapters ignores roadNamePath when roadsPath is empty", () => {
	const rule = baseRule();
	rule.chapterApiConfig = {
		format: "nested",
		roadsPath: "",
		roadNamePath: "$.title",
		episodesPath: "$.episodes[*]",
		episodeNamePath: "$.name",
		episodeUrlPath: "$.url",
	};
	const [roads] = parseChapters(
		JSON.stringify({
			title: "ShouldNotBeUsedAsRoadName",
			episodes: [{ name: "01", url: "/play/1" }],
		}),
		"api",
		rule,
		"source",
		rule.baseURL,
	);
	assert.equal(roads.length, 1);
	assert.equal(roads[0].name, "播放线路1");
});

test("diagnoseResponse detects Cloudflare challenge and SPA empty shell", () => {
	const cfHints = diagnoseResponse(
		"<title>Just a moment...</title>",
		403,
		{ "cf-mitigated": "challenge" },
		{ phase: "search", mode: "xpath", rule: baseRule() },
	);
	assert(cfHints.some((hint) => hint.includes("HTTP 403")));
	assert(cfHints.some((hint) => hint.includes("Cloudflare")));

	const spaHints = diagnoseResponse(
		'<html><body><div id="app"></div><script src="/bundle.js"></script></body></html>',
		200,
		{},
		{ phase: "search", mode: "xpath", rule: baseRule() },
	);
	assert(spaHints.some((hint) => hint.includes("SPA shell")));

	const proxyHints = diagnoseResponse(
		'const url = "/api/m3u8?url=https%3A%2F%2Fcdn.example%2Findex.m3u8";',
		200,
		{},
		{ phase: "parse", mode: "api", rule: baseRule() },
	);
	assert(proxyHints.some((hint) => hint.includes("API 10")));
});
