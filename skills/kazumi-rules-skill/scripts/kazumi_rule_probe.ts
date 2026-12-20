#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	loadRule,
	type Rule,
	ruleMode,
	SECRET_RE,
	TEMPLATE_RE,
	validateJsonPath,
	validateRule,
} from "./kazumi_rule_codec.ts";

export class ProbeError extends Error {}

type Attrs = Record<string, string>;

export class HtmlNode {
	children: HtmlNode[] = [];
	textParts: string[] = [];
	tag: string;
	attrs: Attrs;
	parent?: HtmlNode;

	constructor(tag: string, attrs: Attrs = {}, parent?: HtmlNode) {
		this.tag = tag;
		this.attrs = attrs;
		this.parent = parent;
	}

	text(): string {
		return [...this.textParts, ...this.children.map((child) => child.text())]
			.join(" ")
			.trim()
			.replace(/\s+/g, " ");
	}

	*descendants(): Generator<HtmlNode> {
		for (const child of this.children) {
			yield child;
			yield* child.descendants();
		}
	}
}

const VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

function decodeEntities(value: string): string {
	return value.replace(
		/&(?:amp|lt|gt|quot|#39);/g,
		(entity) =>
			({
				"&amp;": "&",
				"&lt;": "<",
				"&gt;": ">",
				"&quot;": '"',
				"&#39;": "'",
			})[entity] ?? entity,
	);
}

export function parseHtml(source: string): HtmlNode {
	const root = new HtmlNode("__document__");
	const stack = [root];
	const tokens = source.match(/<!--[\s\S]*?-->|<![^>]*>|<[^>]+>|[^<]+/g) ?? [];

	for (const token of tokens) {
		if (token.startsWith("</")) {
			const tag = token
				.slice(2)
				.match(/^\s*([\w:-]+)/)?.[1]
				?.toLowerCase();
			if (tag) {
				const index = stack.findLastIndex((node) => node.tag === tag);
				if (index > 0) stack.splice(index);
			}
		} else if (
			token.startsWith("<") &&
			!token.startsWith("<!") &&
			!token.startsWith("<?")
		) {
			const match = token.match(/^<\s*([\w:-]+)/);
			if (!match) continue;
			const tag = match[1].toLowerCase();
			const attrs: Attrs = {};
			const rest = token.slice(match[0].length, token.lastIndexOf(">"));
			for (const attr of rest.matchAll(
				/([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
			)) {
				attrs[attr[1].toLowerCase()] = decodeEntities(
					attr[2] ?? attr[3] ?? attr[4] ?? "",
				);
			}
			const parentNode = stack.at(-1) ?? root;
			const node = new HtmlNode(tag, attrs, parentNode);
			parentNode.children.push(node);
			if (!VOID_TAGS.has(tag) && !/\/\s*>$/.test(token)) {
				stack.push(node);
			}
		} else if (!token.startsWith("<") && token.trim()) {
			const parentNode = stack.at(-1) ?? root;
			parentNode.textParts.push(decodeEntities(token.trim()));
		}
	}
	return root;
}

type Step = { axis: "desc" | "child"; tag: string; predicates: string[] };

function parseSteps(xpath: string): Step[] {
	const steps: Step[] = [];
	let index = 0;
	while (index < xpath.length) {
		let axis: Step["axis"] = "child";
		if (xpath.startsWith("//", index)) {
			axis = "desc";
			index += 2;
		} else if (xpath[index] === "/") {
			index++;
		}
		const start = index;
		let depth = 0;
		while (index < xpath.length) {
			if (xpath[index] === "[") depth++;
			else if (xpath[index] === "]") depth--;
			else if (xpath[index] === "/" && depth === 0) break;
			index++;
		}
		const token = xpath.slice(start, index).trim();
		if (!token) continue;
		const tag = token.match(/^([A-Za-z0-9_*:-]+)/)?.[1];
		if (!tag) throw new ProbeError(`unsupported XPath step: ${token}`);
		const suffix = token.slice(tag.length);
		const predicates = [...suffix.matchAll(/\[[^\]]+\]/g)].map(
			(match) => match[0],
		);
		if (suffix.replace(/\[[^\]]+\]/g, "").trim()) {
			throw new ProbeError(`unsupported XPath suffix: ${token}`);
		}
		steps.push({ axis, tag: tag.toLowerCase(), predicates });
	}
	return steps;
}

export function evaluateXpath(
	context: HtmlNode,
	expression: string,
): HtmlNode[] {
	if (!expression.trim()) return [];
	let current = [context];
	for (const step of parseSteps(
		expression.startsWith("/") ? expression : `/${expression}`,
	)) {
		const next: HtmlNode[] = [];
		for (const node of current) {
			let matches = (
				step.axis === "desc" ? [...node.descendants()] : node.children
			).filter((item) => step.tag === "*" || item.tag === step.tag);

			for (const wrapped of step.predicates) {
				const body = wrapped.slice(1, -1).trim();
				if (/^\d+$/.test(body)) {
					const num = Number(body);
					matches = matches[num - 1] ? [matches[num - 1]] : [];
				} else {
					const match = body.match(
						/^@([\w:-]+)\s*(=|~=|\^=|\$=|\*=)\s*(['"])(.*?)\3$/,
					);
					if (!match) {
						throw new ProbeError(`unsupported XPath predicate: [${body}]`);
					}
					const [, attr, op, , expected] = match;
					matches = matches.filter((item) => {
						const actual = item.attrs[attr.toLowerCase()] ?? "";
						return op === "="
							? actual === expected
							: op === "~="
								? actual.split(/\s+/).includes(expected)
								: op === "^="
									? actual.startsWith(expected)
									: op === "$="
										? actual.endsWith(expected)
										: actual.includes(expected);
					});
				}
			}
			next.push(...matches);
		}
		current = next;
	}
	return current;
}

function bracketEnd(expression: string, start: number): number {
	let quote = "";
	for (let i = start + 1; i < expression.length; i++) {
		const char = expression[i];
		if (quote && char === quote && expression[i - 1] !== "\\") {
			quote = "";
		} else if (!quote && ["'", '"'].includes(char)) {
			quote = char;
		} else if (!quote && char === "]") {
			return i;
		}
	}
	throw new ProbeError(`JSONPath is missing ]: ${expression}`);
}

// biome-ignore lint/suspicious/noExplicitAny: JSONPath works on arbitrary JSON documents
export function jsonpathRead(document: any, expression: string): any[] {
	const error = validateJsonPath(expression);
	if (error) throw new ProbeError(error);
	let values = [document];
	let index = 1;
	while (index < expression.length) {
		let part: string;
		if (expression[index] === ".") {
			const match = expression.slice(++index).match(/^[A-Za-z0-9_$-]+/);
			if (!match) {
				throw new ProbeError(
					`invalid JSONPath property name at index ${index}`,
				);
			}
			part = match[0];
			index += part.length;
		} else {
			const end = bracketEnd(expression, index);
			part = expression.slice(index + 1, end).trim();
			index = end + 1;
			if (["'", '"'].includes(part[0])) {
				part =
					part[0] === '"'
						? JSON.parse(part)
						: part.slice(1, -1).replace(/\\(['\\])/g, "$1");
			}
		}
		// biome-ignore lint/suspicious/noExplicitAny: dynamic value extraction
		const next: any[] = [];
		for (const value of values) {
			if (part === "*" && Array.isArray(value)) {
				next.push(...value);
			} else if (
				/^\d+$/.test(part) &&
				Array.isArray(value) &&
				Number(part) < value.length
			) {
				next.push(value[Number(part)]);
			} else if (value && typeof value === "object" && part in value) {
				next.push(value[part]);
			}
		}
		values = next;
	}
	return values;
}

// biome-ignore lint/suspicious/noExplicitAny: JSONPath returns arbitrary leaf node
const first = (document: any, expression: string): any =>
	jsonpathRead(document, expression)[0];

// biome-ignore lint/suspicious/noExplicitAny: Render arbitrary nested JSON and string values
export function renderValue(value: any, variables: Rule, encode = false): any {
	if (typeof value === "string") {
		const exact = value.match(/^@([A-Za-z_][A-Za-z0-9_]*)$/);
		if (exact && !encode) {
			if (!(exact[1] in variables)) {
				throw new ProbeError(`missing template variable @${exact[1]}`);
			}
			return variables[exact[1]];
		}
		return value.replace(TEMPLATE_RE, (_, name: string) => {
			if (!(name in variables)) {
				throw new ProbeError(`missing template variable @${name}`);
			}
			const result = String(variables[name] ?? "");
			return encode ? encodeURIComponent(result) : result;
		});
	}
	if (Array.isArray(value)) {
		return value.map((item) => renderValue(item, variables, encode));
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				renderValue(key, variables, encode),
				renderValue(item, variables, encode),
			]),
		);
	}
	return value;
}

export function normalizeUrl(base: string, raw: string): string {
	if (!raw?.trim()) return "";
	try {
		const target = new URL(raw.trim(), base);
		const baseUrl = new URL(base);
		const explicit = (value: string): string | null =>
			value.match(/^[a-z]+:\/\/[^/]+:(\d+)/i)?.[1] ?? null;
		if (
			["http:", "https:"].includes(target.protocol) &&
			["http:", "https:"].includes(baseUrl.protocol) &&
			target.hostname === baseUrl.hostname &&
			explicit(target.href) === explicit(baseUrl.href)
		) {
			target.protocol = baseUrl.protocol;
		}
		if (target.pathname !== "/") {
			target.pathname = target.pathname.replace(/\/+$/, "");
		}
		return target.href;
	} catch {
		return raw.trim();
	}
}

export type PreparedRequest = {
	method: string;
	url: string;
	headers: Record<string, string>;
	body?: string;
	bodyType: string;
	includeCookies: boolean;
};

export function prepareApiRequest(
	config: Rule,
	variables: Rule,
): PreparedRequest {
	const method = String(config.method ?? "GET").toUpperCase();
	const url = new URL(renderValue(String(config.url ?? ""), variables, true));
	for (const [key, value] of Object.entries(
		renderValue(config.query ?? {}, variables),
	)) {
		url.searchParams.append(key, String(value));
	}
	const headers = Object.fromEntries(
		Object.entries(renderValue(config.headers ?? {}, variables)).map(
			([key, value]) => [key, String(value)],
		),
	);
	const bodyType = String(config.bodyType ?? "none");
	let body: string | undefined;
	if (method === "POST" && bodyType !== "none") {
		const value = renderValue(config.body, variables);
		if (bodyType === "json") {
			body = JSON.stringify(value);
			headers["Content-Type"] ??= "application/json";
		} else {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new ProbeError("form body must be an object");
			}
			body = new URLSearchParams(
				Object.entries(value).map(([key, item]) => [key, String(item)]),
			).toString();
			headers["Content-Type"] ??= "application/x-www-form-urlencoded";
		}
	}
	return {
		method,
		url: url.href,
		headers,
		body,
		bodyType,
		includeCookies: true,
	};
}

function xpathSearchRequest(rule: Rule, keyword: string): PreparedRequest {
	const url = String(rule.searchURL).replaceAll(
		"@keyword",
		encodeURIComponent(keyword),
	);
	if (!rule.usePost) {
		return {
			method: "GET",
			url,
			headers: {},
			bodyType: "none",
			includeCookies: true,
		};
	}
	const parsed = new URL(url);
	const body = parsed.searchParams.toString();
	parsed.search = "";
	return {
		method: "POST",
		url: parsed.href,
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body,
		bodyType: "form",
		includeCookies: true,
	};
}

// biome-ignore lint/suspicious/noExplicitAny: Traverse nested JSON values
function nestedKeys(value: any): string[] {
	return value && typeof value === "object"
		? Array.isArray(value)
			? value.flatMap(nestedKeys)
			: [...Object.keys(value), ...Object.values(value).flatMap(nestedKeys)]
		: [];
}

export function sanitizeUrl(value: string): string {
	try {
		const url = new URL(value);
		for (const key of [...url.searchParams.keys()]) {
			if (SECRET_RE.test(key)) url.searchParams.set(key, "<redacted>");
		}
		url.username = "";
		url.password = "";
		return url.href;
	} catch {
		return value;
	}
}

export function sanitizedCurl(request: PreparedRequest): string {
	const quote = (value: string): string =>
		`'${value.replaceAll("'", "'\\''")}'`;
	const parts = [
		"curl",
		"-L",
		"--compressed",
		"-X",
		request.method,
		sanitizeUrl(request.url),
	];
	for (const [key, value] of Object.entries(request.headers)) {
		parts.push("-H", `${key}: ${SECRET_RE.test(key) ? "<redacted>" : value}`);
	}
	if (request.body !== undefined) {
		let body = request.body;
		try {
			const parsed =
				request.bodyType === "json"
					? JSON.parse(body)
					: Object.fromEntries(new URLSearchParams(body));
			if (nestedKeys(parsed).some((key) => SECRET_RE.test(key))) {
				body = "<redacted>";
			}
		} catch {}
		parts.push("--data", body);
	}
	return parts.map(quote).join(" ");
}

const DEFAULT_BROWSER_UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";

export type FetchResult = {
	text: string;
	url: string;
	status: number;
	headers: Record<string, string>;
};

export class HttpClient {
	cookies = new Map<string, string>();
	private rule: Rule;
	private timeout: number;

	constructor(rule: Rule, timeout: number) {
		this.rule = rule;
		this.timeout = timeout;
	}

	async fetchDetailed(request: PreparedRequest): Promise<FetchResult> {
		const current = { ...request, headers: { ...request.headers } };
		for (let redirects = 0; redirects <= 5; redirects++) {
			const headers = new Headers({
				"User-Agent": String(this.rule.userAgent || DEFAULT_BROWSER_UA),
				Accept:
					"text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
				"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
				...current.headers,
			});

			if (this.rule.referer && !headers.has("Referer")) {
				headers.set("Referer", String(this.rule.referer));
			}

			if (current.includeCookies && this.cookies.size) {
				const jarCookies = [...this.cookies]
					.map(([key, value]) => `${key}=${value}`)
					.join("; ");
				const existing = headers.get("Cookie");
				headers.set(
					"Cookie",
					existing ? `${existing}; ${jarCookies}` : jarCookies,
				);
			}

			const response = await fetch(current.url, {
				method: current.method,
				headers,
				body: current.body,
				redirect: "manual",
				signal: AbortSignal.timeout(this.timeout * 1000),
			});

			for (const cookie of response.headers.getSetCookie()) {
				const [pair] = cookie.split(";");
				const split = pair.indexOf("=");
				if (split > 0) {
					this.cookies.set(
						pair.slice(0, split).trim(),
						pair.slice(split + 1).trim(),
					);
				}
			}

			const locationHeader = response.headers.get("location");
			if (
				[301, 302, 303, 307, 308].includes(response.status) &&
				locationHeader
			) {
				current.url = new URL(locationHeader, current.url).href;
				if (
					[301, 302, 303].includes(response.status) &&
					current.method === "POST"
				) {
					current.method = "GET";
					current.body = undefined;
					current.bodyType = "none";
				}
				continue;
			}

			const responseHeaders: Record<string, string> = {};
			response.headers.forEach((value, key) => {
				responseHeaders[key.toLowerCase()] = value;
			});

			return {
				text: await response.text(),
				url: response.url || current.url,
				status: response.status,
				headers: responseHeaders,
			};
		}
		throw new ProbeError(`too many redirects for ${request.url}`);
	}

	async fetch(request: PreparedRequest): Promise<[string, string]> {
		const result = await this.fetchDetailed(request);
		if (result.status < 200 || result.status >= 300) {
			throw new ProbeError(`HTTP ${result.status} for ${result.url}`);
		}
		return [result.text, result.url];
	}
}

function rawLink(node: HtmlNode): string {
	for (const item of [node, ...node.descendants()]) {
		for (const key of [
			"href",
			"src",
			"data-src",
			"data-original",
			"data-url",
		]) {
			if (item.attrs[key]) return item.attrs[key];
		}
	}
	return "";
}

function fullLink(node: HtmlNode, base: string): string {
	const raw = rawLink(node);
	return raw ? normalizeUrl(base, raw) : "";
}

type Item = { name: string; source: string; rawSource?: string };
type Episode = { name: string; url: string };
type Road = { name: string; episodes: Episode[] };

export function parseSearch(
	raw: string,
	mode: string,
	rule: Rule,
	_base: string,
): [Item[], string[]] {
	const items: Item[] = [];
	const diagnostics: string[] = [];

	if (mode === "api") {
		// biome-ignore lint/suspicious/noExplicitAny: Parsed API document
		let doc: any;
		try {
			doc = JSON.parse(raw);
		} catch (error) {
			throw new ProbeError(`API search response is not JSON: ${String(error)}`);
		}
		const config = rule.searchApiConfig;
		const template =
			typeof config.sourceTemplate === "string"
				? config.sourceTemplate.trim()
				: "";
		jsonpathRead(doc, config.listPath).forEach((node, index) => {
			const name = first(node, config.namePath);
			const source = first(node, config.sourcePath);
			if (
				name == null ||
				source == null ||
				!String(name).trim() ||
				!String(source).trim()
			) {
				diagnostics.push(
					`search node ${index} lacks name or source and was skipped`,
				);
			} else {
				const rawSource = String(source).trim();
				// Plain replacement so @source may follow a letter (e.g. /GV@source).
				const finalSource = template
					? template.replaceAll("@source", encodeURIComponent(rawSource))
					: rawSource;
				items.push(
					template
						? { name: String(name).trim(), source: finalSource, rawSource }
						: { name: String(name).trim(), source: finalSource },
				);
			}
		});
	} else {
		evaluateXpath(parseHtml(raw), rule.searchList).forEach((node, index) => {
			const name = evaluateXpath(node, rule.searchName)[0]?.text() ?? "";
			const sourceNode = evaluateXpath(node, rule.searchResult)[0];
			const source = sourceNode ? rawLink(sourceNode) : "";
			if (!name || !source) {
				diagnostics.push(
					`search node ${index} lacks name or source and was skipped`,
				);
			} else {
				items.push({ name, source });
			}
		});
	}
	return [items, diagnostics];
}

function episodeUrl(
	config: Rule,
	variables: Rule,
	raw: string,
	roadIndex: number,
	episodeIndex: number,
	base: string,
): string {
	if (!config.episodePage) return normalizeUrl(base, raw);
	const values = {
		...variables,
		episodeUrl: raw,
		roadIndex,
		roadNumber: roadIndex + 1,
		episodeIndex,
		episodeNumber: episodeIndex + 1,
	};
	const url = new URL(renderValue(config.episodePage.url, values, true), base);
	for (const [key, value] of Object.entries(
		renderValue(config.episodePage.query ?? {}, values),
	)) {
		url.searchParams.set(key, String(value));
	}
	return normalizeUrl(base, url.href);
}

export function parseChapters(
	raw: string,
	mode: string,
	rule: Rule,
	source: string,
	base: string,
): [Road[], string[]] {
	const roads: Road[] = [];
	const diagnostics: string[] = [];

	if (mode === "xpath") {
		evaluateXpath(parseHtml(raw), rule.chapterRoads).forEach((road, ri) => {
			const episodes: Episode[] = [];
			evaluateXpath(road, rule.chapterResult).forEach((node, ei) => {
				const url = fullLink(node, base);
				if (!url) {
					diagnostics.push(
						`road ${ri} episode ${ei} lacks URL and was skipped`,
					);
				} else {
					episodes.push({ name: node.text() || `第${ei + 1}集`, url });
				}
			});
			if (episodes.length) {
				roads.push({ name: `播放线路${roads.length + 1}`, episodes });
			} else {
				diagnostics.push(`road ${ri} has no valid episodes and was skipped`);
			}
		});
		return [roads, diagnostics];
	}

	// biome-ignore lint/suspicious/noExplicitAny: Parsed API document
	let doc: any;
	try {
		doc = JSON.parse(raw);
	} catch (error) {
		throw new ProbeError(`API chapter response is not JSON: ${String(error)}`);
	}

	const config = rule.chapterApiConfig;
	const variables: Rule = { source };
	for (const [name, path] of Object.entries(config.variables ?? {})) {
		const value = first(doc, String(path));
		if (value == null) {
			throw new ProbeError(
				`chapter response variable ${name} matched no value: ${path}`,
			);
		}
		variables[name] = value;
	}

	if ((config.format ?? "nested") === "delimited") {
		const names = String(first(doc, config.roadNamesPath) ?? "").split(
			config.roadSeparator ?? "$$$",
		);
		String(first(doc, config.roadEpisodesPath) ?? "")
			.split(config.roadSeparator ?? "$$$")
			.forEach((group, ri) => {
				const episodes: Episode[] = [];
				group
					.split(config.episodeSeparator ?? "#")
					.forEach((entry: string, ei: number) => {
						if (!entry.trim()) return;
						const separator = config.fieldSeparator ?? "$";
						const at = entry.indexOf(separator);
						if (at < 0) {
							diagnostics.push(
								`road ${ri} episode ${ei} lacks field separator and was skipped`,
							);
							return;
						}
						const url = episodeUrl(
							config,
							variables,
							entry.slice(at + separator.length).trim(),
							ri,
							ei,
							base,
						);
						if (url) {
							episodes.push({
								name: entry.slice(0, at).trim() || `第${ei + 1}集`,
								url,
							});
						}
					});
				if (episodes.length) {
					roads.push({
						name: names[ri]?.trim() || `播放线路${roads.length + 1}`,
						episodes,
					});
				}
			});
		return [roads, diagnostics];
	}

	const hasRoads = Boolean(String(config.roadsPath ?? "").trim());
	const roadNodes = hasRoads ? jsonpathRead(doc, config.roadsPath) : [doc];

	roadNodes.forEach((road, ri) => {
		const name =
			hasRoads && String(config.roadNamePath ?? "").trim()
				? first(road, config.roadNamePath)
				: null;
		const episodes: Episode[] = [];
		jsonpathRead(road, config.episodesPath).forEach((item, ei) => {
			const title = first(item, config.episodeNamePath);
			const rawUrl = config.episodeUrlPath
				? first(item, config.episodeUrlPath)
				: "";
			const url = episodeUrl(
				config,
				variables,
				rawUrl == null ? "" : String(rawUrl),
				ri,
				ei,
				base,
			);
			if (!url) {
				diagnostics.push(`road ${ri} episode ${ei} lacks URL and was skipped`);
			} else {
				episodes.push({
					name:
						title == null || !String(title).trim()
							? `第${ei + 1}集`
							: String(title).trim(),
					url,
				});
			}
		});
		if (episodes.length) {
			roads.push({
				name:
					name == null || !String(name).trim()
						? `播放线路${roads.length + 1}`
						: String(name).trim(),
				episodes,
			});
		}
	});
	return [roads, diagnostics];
}

const MEDIA_RE =
	/(?:https?:)?\\?\/\\?\/[^'"<>\s\\]+?\.(?:m3u8|mp4|flv|mpd)(?:\?[^'"<>\s\\]*)?/gi;

function mediaUrls(raw: string): string[] {
	const matches = raw.replaceAll("\\/", "/").match(MEDIA_RE) ?? [];
	return [
		...new Set(
			matches.map((url) => {
				const clean = url.replaceAll("\\/", "/");
				return clean.startsWith("//") ? `https:${clean}` : clean;
			}),
		),
	];
}

function getHeaderValue(
	headers: Headers | Record<string, string>,
	name: string,
): string {
	if (headers instanceof Headers) {
		return headers.get(name) ?? "";
	}
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) return String(value ?? "");
	}
	return "";
}

export function diagnoseResponse(
	raw: string,
	status: number,
	headers: Headers | Record<string, string>,
	context: { phase: "search" | "chapter" | "parse"; mode: string; rule: Rule },
): string[] {
	const hints: string[] = [];
	const lowerRaw = raw.toLowerCase();
	const cfMitigated = getHeaderValue(headers, "cf-mitigated");

	if ([403, 429, 503].includes(status)) {
		hints.push(
			`HTTP ${status} detected on ${context.phase} phase: verify Referer, User-Agent, rate limits, or whether anti-crawler verification is required`,
		);
	}

	const challengeSignals: string[] = [];
	if (cfMitigated) challengeSignals.push(`cf-mitigated=${cfMitigated}`);
	if (/just a moment|cf-browser-verification|challenges\.cloudflare\.com/i.test(raw)) {
		challengeSignals.push("Cloudflare challenge");
	}
	if (/g-recaptcha|hcaptcha|cf-turnstile|turnstile/i.test(raw)) {
		challengeSignals.push("captcha widget");
	}
	if (raw.includes("请输入验证码") || raw.includes("安全验证")) {
		challengeSignals.push("verification prompt text");
	}
	if (challengeSignals.length) {
		hints.push(
			`anti-bot/challenge signals detected (${challengeSignals.join(", ")}): configure antiCrawlerConfig (XPath search) or verify whether a JSON API endpoint is usable without browser state`,
		);
	}

	const ac = context.rule.antiCrawlerConfig;
	if (ac?.enabled && typeof ac.captchaDetectValue === "string" && ac.captchaDetectValue.trim()) {
		const detectValue = ac.captchaDetectValue.trim();
		const detectType = Number(ac.captchaDetectType ?? 1);
		let matched = false;
		try {
			if (detectType === 1) {
				matched = evaluateXpath(parseHtml(raw), detectValue).length > 0;
			} else if (detectType === 2) {
				matched = raw.includes(detectValue);
			} else if (detectType === 3) {
				matched = new RegExp(detectValue, "i").test(raw);
			}
		} catch {}
		if (matched) {
			hints.push(
				`rule antiCrawlerConfig matched (captchaDetectType=${detectType}); static probe cannot execute WebView captcha bypass — test inside Kazumi`,
			);
		}
	}

	if (context.mode === "xpath" && context.phase !== "parse") {
		const hasSpaRoot =
			/<div[^>]+id=["'](?:app|root|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(
				raw,
			) ||
			lowerRaw.includes("__next_data__") ||
			lowerRaw.includes("__nuxt__");
		const looksTinyBundle =
			raw.trim().length > 0 &&
			raw.trim().length < 2000 &&
			/<script[^>]+src=/i.test(raw) &&
			!/<a\s+[^>]*href=/i.test(raw);
		if (hasSpaRoot || looksTinyBundle) {
			hints.push(
				"HTML looks like a client-rendered SPA shell: inspect Network (Fetch/XHR) for a JSON API and consider searchMode=\"api\" (with searchApiConfig.sourceTemplate if the detail page is SSR HTML)",
			);
		}
	}

	if (
		context.phase === "parse" &&
		/\/proxy|\/api\/m3u8|m3u8\?|url=https?%3a|url=https?:/i.test(raw)
	) {
		hints.push(
			"possible site-proxied M3U8/media URL detected: Kazumi 2.5.0 (API 10) improved site-proxy playback and M3U8 sniffing — confirm actual playback inside Kazumi",
		);
	}

	return hints;
}

export async function probe(rule: Rule, args: Rule): Promise<Rule> {
	const phase = String(args.phase ?? "all");
	if (!["search", "chapter", "all"].includes(phase)) {
		throw new ProbeError(
			`invalid phase "${phase}"; expected search, chapter, or all`,
		);
	}
	if (phase === "chapter" && !String(args.source ?? "").trim()) {
		throw new ProbeError("--phase chapter requires --source <id-or-url>");
	}

	const errors = validateRule(rule);
	const searchMode = ruleMode(rule, "search");
	const chapterMode = ruleMode(rule, "chapter");
	const report: Rule = {
		ok: false,
		rule: rule.name,
		keyword: args.keyword,
		phase,
		searchMode,
		chapterMode,
		validationErrors: errors,
		search: {},
		playlist: {},
		parse: {},
		suggestions: [],
	};

	if (errors.length) return report;

	const client = new HttpClient(rule, args.timeout);
	let selectedSource = String(args.source ?? "").trim();

	if (phase === "search" || phase === "all") {
		const searchRequest =
			searchMode === "api"
				? prepareApiRequest(rule.searchApiConfig.request, {
						keyword: args.keyword,
					})
				: xpathSearchRequest(rule, args.keyword);

		const searchRes = await client.fetchDetailed(searchRequest);
		const searchHints = diagnoseResponse(
			searchRes.text,
			searchRes.status,
			searchRes.headers,
			{ phase: "search", mode: searchMode, rule },
		);

		if (searchRes.status < 200 || searchRes.status >= 300) {
			report.search = {
				ok: false,
				status: searchRes.status,
				url: sanitizeUrl(searchRes.url),
				itemCount: 0,
				diagnostics: [`HTTP ${searchRes.status}`],
				curl: sanitizedCurl(searchRequest),
			};
			report.suggestions.push(...searchHints);
			return report;
		}

		const [items, searchDiagnostics] = parseSearch(
			searchRes.text,
			searchMode,
			rule,
			searchRes.url,
		);

		report.search = {
			ok: !!items.length,
			status: searchRes.status,
			url: sanitizeUrl(searchRes.url),
			itemCount: items.length,
			diagnostics: searchDiagnostics,
			curl: sanitizedCurl(searchRequest),
		};

		if (!items.length) {
			report.suggestions.push("search parsing produced no valid items");
			report.suggestions.push(...searchHints);
			return report;
		}

		const item = items[Math.min(args.resultIndex, items.length - 1)];
		selectedSource = item.source;
		Object.assign(report.search, {
			selectedTitle: item.name,
			selectedSource: item.source,
			...(item.rawSource !== undefined
				? { selectedRawSource: item.rawSource }
				: {}),
		});

		if (phase === "search") {
			report.ok = true;
			return report;
		}
	} else {
		report.search = {
			skipped: true,
			selectedSource,
		};
	}

	const chapterRequest =
		chapterMode === "api"
			? prepareApiRequest(rule.chapterApiConfig.request, {
					source: selectedSource,
				})
			: {
					method: "GET",
					url: normalizeUrl(rule.baseURL, selectedSource),
					headers: {},
					bodyType: "none",
					includeCookies: false,
				};

	const chapterRes = await client.fetchDetailed(chapterRequest);
	const chapterHints = diagnoseResponse(
		chapterRes.text,
		chapterRes.status,
		chapterRes.headers,
		{ phase: "chapter", mode: chapterMode, rule },
	);

	if (chapterRes.status < 200 || chapterRes.status >= 300) {
		report.playlist = {
			ok: false,
			status: chapterRes.status,
			url: sanitizeUrl(chapterRes.url),
			roadCount: 0,
			roads: [],
			diagnostics: [`HTTP ${chapterRes.status}`],
			curl: sanitizedCurl(chapterRequest),
		};
		report.suggestions.push(...chapterHints);
		return report;
	}

	const [roads, chapterDiagnostics] = parseChapters(
		chapterRes.text,
		chapterMode,
		rule,
		selectedSource,
		rule.baseURL,
	);

	report.playlist = {
		ok: !!roads.length,
		status: chapterRes.status,
		url: sanitizeUrl(chapterRes.url),
		roadCount: roads.length,
		roads: roads.map((road) => ({
			name: road.name,
			chapterCount: road.episodes.length,
			sampleChapters: road.episodes
				.slice(0, args.maxChapters)
				.map((episode) => ({ ...episode, url: sanitizeUrl(episode.url) })),
		})),
		diagnostics: chapterDiagnostics,
		curl: sanitizedCurl(chapterRequest),
	};

	if (!roads.length) {
		report.suggestions.push("chapter parsing produced no valid roads");
		report.suggestions.push(...chapterHints);
		return report;
	}

	if (args.skipParse) {
		report.parse = { skipped: true };
		report.ok = true;
		return report;
	}

	const episodeRequest: PreparedRequest = {
		method: "GET",
		url: roads[0].episodes[0].url,
		headers: {},
		bodyType: "none",
		includeCookies: true,
	};

	const episodeRes = await client.fetchDetailed(episodeRequest);
	const parseHints = diagnoseResponse(
		episodeRes.text,
		episodeRes.status,
		episodeRes.headers,
		{ phase: "parse", mode: chapterMode, rule },
	);

	if (episodeRes.status < 200 || episodeRes.status >= 300) {
		report.parse = {
			ok: false,
			status: episodeRes.status,
			url: sanitizeUrl(episodeRes.url),
			directMediaUrls: [],
			iframeUrls: [],
			iframeMediaUrls: [],
			ruleUsesLegacyParser: !!rule.useLegacyParser,
			suggestEnableLegacyParser: false,
			curl: sanitizedCurl(episodeRequest),
			note: "Static probing cannot prove Kazumi WebView playback compatibility.",
		};
		report.suggestions.push(...parseHints);
		return report;
	}

	const media = mediaUrls(episodeRes.text);
	const frames = evaluateXpath(parseHtml(episodeRes.text), "//iframe").map(
		(node) => fullLink(node, episodeRes.url),
	);
	const iframeMedia: string[] = [];

	if (args.probeIframe) {
		for (const frame of frames.slice(0, args.maxIframes)) {
			try {
				iframeMedia.push(
					...mediaUrls(
						(
							await client.fetch({
								method: "GET",
								url: frame,
								headers: {},
								bodyType: "none",
								includeCookies: true,
							})
						)[0],
					),
				);
			} catch {}
		}
	}

	const parseOk = !!(media.length || iframeMedia.length);
	const suggestLegacy = !!(
		frames.length &&
		!media.length &&
		!rule.useLegacyParser
	);
	if (!parseOk) {
		report.suggestions.push(
			"static probe found no media; verify the WebView resolver in Kazumi",
		);
		report.suggestions.push(...parseHints);
	}

	report.parse = {
		ok: parseOk,
		status: episodeRes.status,
		url: sanitizeUrl(episodeRes.url),
		directMediaUrls: media.slice(0, args.maxMedia).map(sanitizeUrl),
		iframeUrls: frames.slice(0, args.maxIframes).map(sanitizeUrl),
		iframeMediaUrls: iframeMedia.slice(0, args.maxMedia).map(sanitizeUrl),
		ruleUsesLegacyParser: !!rule.useLegacyParser,
		suggestEnableLegacyParser: suggestLegacy,
		curl: sanitizedCurl(episodeRequest),
		note: "Static probing cannot prove Kazumi WebView playback compatibility.",
	};

	const searchOk = phase === "chapter" || !!report.search.ok;
	report.ok = !!(searchOk && report.playlist.ok && report.parse.ok);
	return report;
}

function option(argv: string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
	if (argv.includes("--help")) {
		console.log(
			"Probe a Kazumi XPath/API rule against live endpoints with phased diagnostics.",
		);
		console.log(
			"Usage: node kazumi_rule_probe.ts RULE [--keyword KW] [--phase search|chapter|all] [--source SRC] [--skip-parse] [--probe-iframe] [--result-index N] [--timeout S] [--report-output FILE] [--no-fail]",
		);
		return 0;
	}
	if (!argv.length) return 2;
	try {
		const args: Rule = {
			keyword:
				option(argv, "--keyword") ?? option(argv, "-k") ?? "葬送的芙莉莲",
			phase: option(argv, "--phase") ?? "all",
			source: option(argv, "--source") ?? "",
			skipParse: argv.includes("--skip-parse"),
			timeout: Number(option(argv, "--timeout") ?? 15),
			resultIndex: Number(option(argv, "--result-index") ?? 0),
			maxChapters: Number(option(argv, "--max-chapters") ?? 5),
			maxMedia: Number(option(argv, "--max-media") ?? 5),
			maxIframes: Number(option(argv, "--max-iframes") ?? 3),
			probeIframe: argv.includes("--probe-iframe"),
		};
		const report = await probe(loadRule(argv[0]), args);
		const output = JSON.stringify(report, null, 2);
		const path = option(argv, "--report-output");
		if (path) writeFileSync(path, `${output}\n`, "utf8");
		console.log(output);
		return argv.includes("--no-fail") || report.ok ? 0 : 1;
	} catch (error) {
		console.error(
			`ERROR: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	process.exitCode = await main();
}
