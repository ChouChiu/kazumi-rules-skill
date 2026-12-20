#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { normalizeRule, type Rule, SECRET_RE } from "./kazumi_rule_codec.ts";

export class CurlParseError extends Error {}

const NOISY_HEADERS = new Set([
	"priority",
	"accept-encoding",
	"accept-language",
	"accept",
	"connection",
	"host",
	"content-length",
	"origin",
	"pragma",
	"cache-control",
	"dnt",
	"upgrade-insecure-requests",
	"te",
	"keep-alive",
	"if-none-match",
	"if-modified-since",
	"cookie",
	"user-agent",
	"referer",
]);

function isNoisyHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		NOISY_HEADERS.has(lower) ||
		lower.startsWith("sec-ch-ua") ||
		lower.startsWith("sec-fetch-")
	);
}

export function tokenizeShell(input: string): string[] {
	const normalized = input.replace(/\\\r?\n/g, " ");
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let i = 0;

	while (i < normalized.length) {
		const ch = normalized[i];
		if (/\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			i++;
			continue;
		}

		inToken = true;

		if (ch === "$" && normalized[i + 1] === "'") {
			i += 2;
			while (i < normalized.length && normalized[i] !== "'") {
				if (normalized[i] === "\\" && i + 1 < normalized.length) {
					const next = normalized[++i];
					if (next === "n") current += "\n";
					else if (next === "r") current += "\r";
					else if (next === "t") current += "\t";
					else if (next === "x" && /^[0-9a-fA-F]{2}$/.test(normalized.slice(i + 1, i + 3))) {
						current += String.fromCharCode(
							Number.parseInt(normalized.slice(i + 1, i + 3), 16),
						);
						i += 2;
					} else {
						current += next;
					}
				} else {
					current += normalized[i];
				}
				i++;
			}
			if (i < normalized.length && normalized[i] === "'") i++;
			continue;
		}

		if (ch === "'") {
			i++;
			while (i < normalized.length && normalized[i] !== "'") {
				current += normalized[i++];
			}
			if (i < normalized.length && normalized[i] === "'") i++;
			continue;
		}

		if (ch === '"') {
			i++;
			while (i < normalized.length && normalized[i] !== '"') {
				if (normalized[i] === "\\" && i + 1 < normalized.length) {
					const next = normalized[i + 1];
					if (next === '"' || next === "\\" || next === "$" || next === "`") {
						current += next;
						i += 2;
						continue;
					}
				}
				current += normalized[i++];
			}
			if (i < normalized.length && normalized[i] === '"') i++;
			continue;
		}

		if (ch === "\\" && i + 1 < normalized.length) {
			current += normalized[i + 1];
			i += 2;
			continue;
		}

		current += ch;
		i++;
	}

	if (inToken) tokens.push(current);
	return tokens;
}

export type ParsedCurl = {
	method: string;
	url: string;
	query: Record<string, string>;
	headers: Record<string, string>;
	bodyType: "none" | "json" | "form";
	// biome-ignore lint/suspicious/noExplicitAny: Parsed request body can be arbitrary JSON or form object
	body?: any;
};

const VALUE_FLAGS = new Set([
	"-X",
	"--request",
	"-H",
	"--header",
	"-b",
	"--cookie",
	"-A",
	"--user-agent",
	"-e",
	"--referer",
	"-d",
	"--data",
	"--data-raw",
	"--data-binary",
	"--data-ascii",
	"--data-urlencode",
	"--json",
	"--url",
	"-u",
	"--user",
	"-o",
	"--output",
	"-m",
	"--max-time",
	"--connect-timeout",
]);

const SKIP_VALUE_FLAGS = new Set([
	"-u",
	"--user",
	"-o",
	"--output",
	"-m",
	"--max-time",
	"--connect-timeout",
]);

function parseHeaderLine(line: string): [string, string] | null {
	const at = line.indexOf(":");
	if (at <= 0) return null;
	return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
}

export function parseCurlCommand(input: string): ParsedCurl {
	const tokens = tokenizeShell(input.trim());
	if (!tokens.length) {
		throw new CurlParseError("Empty curl command");
	}

	let index = tokens[0] === "curl" ? 1 : 0;
	let explicitMethod: string | undefined;
	let forceGet = false;
	let forceJson = false;
	let rawUrl = "";
	const headers: Record<string, string> = {};
	const dataParts: string[] = [];

	while (index < tokens.length) {
		const token = tokens[index];
		let flag = token;
		let inlineValue: string | undefined;

		if (token.startsWith("--") && token.includes("=")) {
			const eq = token.indexOf("=");
			flag = token.slice(0, eq);
			inlineValue = token.slice(eq + 1);
		}

		const nextValue = (): string => {
			if (inlineValue !== undefined) return inlineValue;
			if (index + 1 >= tokens.length) {
				throw new CurlParseError(`Missing value for flag ${flag}`);
			}
			return tokens[++index];
		};

		if (flag === "-G" || flag === "--get") {
			forceGet = true;
		} else if (flag === "-X" || flag === "--request") {
			explicitMethod = nextValue().toUpperCase();
		} else if (flag === "-H" || flag === "--header") {
			const parsed = parseHeaderLine(nextValue());
			if (parsed) headers[parsed[0]] = parsed[1];
		} else if (flag === "-b" || flag === "--cookie") {
			headers.Cookie = nextValue();
		} else if (flag === "-A" || flag === "--user-agent") {
			headers["User-Agent"] = nextValue();
		} else if (flag === "-e" || flag === "--referer") {
			headers.Referer = nextValue();
		} else if (flag === "--url") {
			rawUrl = nextValue();
		} else if (flag === "--json") {
			forceJson = true;
			dataParts.push(nextValue());
			if (
				!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")
			) {
				headers["Content-Type"] = "application/json";
			}
		} else if (
			flag === "-d" ||
			flag === "--data" ||
			flag === "--data-raw" ||
			flag === "--data-binary" ||
			flag === "--data-ascii" ||
			flag === "--data-urlencode"
		) {
			dataParts.push(nextValue());
		} else if (SKIP_VALUE_FLAGS.has(flag)) {
			nextValue();
		} else if (VALUE_FLAGS.has(flag)) {
			nextValue();
		} else if (!token.startsWith("-") && !rawUrl) {
			rawUrl = token;
		}
		index++;
	}

	if (!rawUrl) {
		throw new CurlParseError("No URL found in curl command");
	}

	let parsedUrl: URL;
	try {
		parsedUrl = new URL(rawUrl);
	} catch {
		throw new CurlParseError(`Invalid URL in curl command: ${rawUrl}`);
	}

	const query: Record<string, string> = {};
	for (const [key, value] of parsedUrl.searchParams.entries()) {
		query[key] = value;
	}
	parsedUrl.search = "";
	const cleanUrl = parsedUrl.href;

	const method = forceGet
		? "GET"
		: explicitMethod ?? (dataParts.length > 0 ? "POST" : "GET");

	let bodyType: "none" | "json" | "form" = "none";
	// biome-ignore lint/suspicious/noExplicitAny: Parsed body can be JSON or form map
	let body: any;

	if (dataParts.length > 0) {
		if (forceGet || method === "GET") {
			for (const part of dataParts) {
				const params = new URLSearchParams(part);
				for (const [key, value] of params.entries()) {
					query[key] = value;
				}
			}
		} else {
			const joined = dataParts.join("&");
			const contentType =
				Object.entries(headers).find(
					([k]) => k.toLowerCase() === "content-type",
				)?.[1] ?? "";
			const looksJson =
				forceJson ||
				contentType.toLowerCase().includes("json") ||
				/^[\s]*[{[]/.test(joined);

			if (looksJson) {
				try {
					body = JSON.parse(joined);
					bodyType = "json";
				} catch {
					const params = new URLSearchParams(joined);
					body = Object.fromEntries(params.entries());
					bodyType = "form";
				}
			} else {
				const params = new URLSearchParams(joined);
				body = Object.fromEntries(params.entries());
				bodyType = "form";
			}
		}
	}

	return { method, url: cleanUrl, query, headers, bodyType, body };
}

function replaceVariable(
	value: string,
	actual: string,
	placeholder: string,
): string {
	if (!actual) return value;
	let result = value.replaceAll(encodeURIComponent(actual), placeholder);
	result = result.replaceAll(actual, placeholder);
	return result;
}

// biome-ignore lint/suspicious/noExplicitAny: Recursively walk arbitrary JSON structures
function transformValue(
	// biome-ignore lint/suspicious/noExplicitAny: Arbitrary JSON value
	value: any,
	options: { keyword?: string; source?: string },
	redactSecrets: boolean,
	warnings: string[],
	context: string,
	// biome-ignore lint/suspicious/noExplicitAny: Arbitrary JSON value
): any {
	if (typeof value === "string") {
		let next = value;
		if (options.keyword) {
			next = replaceVariable(next, options.keyword, "@keyword");
		}
		if (options.source) {
			next = replaceVariable(next, options.source, "@source");
		}
		return next;
	}
	if (Array.isArray(value)) {
		return value.map((item, idx) =>
			transformValue(
				item,
				options,
				redactSecrets,
				warnings,
				`${context}[${idx}]`,
			),
		);
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (redactSecrets && SECRET_RE.test(key)) {
				out[key] = "<redacted>";
				warnings.push(
					`Redacted sensitive ${context} field "${key}" — verify whether the endpoint works without it`,
				);
			} else {
				out[key] = transformValue(
					item,
					options,
					redactSecrets,
					warnings,
					`${context}.${key}`,
				);
			}
		}
		return out;
	}
	return value;
}

export type RequestScaffoldResult = {
	request: Rule;
	strippedHeaders: string[];
	warnings: string[];
	suggestedUserAgent: string;
	suggestedReferer: string;
	detectedBaseURL: string;
};

export function buildApiRequestScaffold(
	parsed: ParsedCurl,
	options: { keyword?: string; source?: string; keepHeaders?: boolean } = {},
): RequestScaffoldResult {
	const strippedHeaders: string[] = [];
	const warnings: string[] = [];
	const keptHeaders: Record<string, string> = {};
	let suggestedUserAgent = "";
	let suggestedReferer = "";

	for (const [key, value] of Object.entries(parsed.headers)) {
		const lower = key.toLowerCase();
		if (lower === "user-agent") suggestedUserAgent = value;
		if (lower === "referer") suggestedReferer = value;

		if (lower === "cookie") {
			strippedHeaders.push(key);
			warnings.push(
				"Cookie header detected and stripped — verify with minimal curl whether this endpoint works statelessly without Cookie",
			);
			continue;
		}
		if (lower === "content-type" && parsed.bodyType !== "none") {
			keptHeaders[key] = value;
			continue;
		}
		if (!options.keepHeaders && isNoisyHeader(key)) {
			strippedHeaders.push(key);
			continue;
		}
		if (SECRET_RE.test(key)) {
			keptHeaders[key] = "<redacted>";
			warnings.push(
				`Redacted sensitive header "${key}" — confirm whether this API requires authentication or short-lived tokens`,
			);
		} else {
			keptHeaders[key] = value;
		}
	}

	let url = parsed.url;
	if (options.keyword) {
		url = replaceVariable(url, options.keyword, "@keyword");
	}
	if (options.source) {
		url = replaceVariable(url, options.source, "@source");
	}

	const query = transformValue(
		parsed.query,
		options,
		true,
		warnings,
		"query",
	);
	const request: Rule = {
		method: parsed.method,
		url,
		headers: keptHeaders,
		query,
		bodyType: parsed.bodyType,
	};

	if (parsed.bodyType !== "none" && parsed.body !== undefined) {
		request.body = transformValue(
			parsed.body,
			options,
			true,
			warnings,
			"body",
		);
	}

	let detectedBaseURL = "";
	try {
		detectedBaseURL = `${new URL(parsed.url).origin}/`;
	} catch {}

	return {
		request,
		strippedHeaders,
		warnings,
		suggestedUserAgent,
		suggestedReferer,
		detectedBaseURL,
	};
}

export function buildRuleScaffold(
	scaffold: RequestScaffoldResult,
	options: {
		phase?: "request" | "search" | "chapter";
		fullRule?: boolean;
		name?: string;
		baseURL?: string;
	} = {},
): Rule {
	const phase = options.phase ?? "request";

	if (phase === "request" && !options.fullRule) {
		return scaffold.request;
	}

	const searchApiConfig: Rule = {
		request: scaffold.request,
		listPath: "$.data[*]",
		namePath: "$.name",
		sourcePath: "$.id",
	};

	const chapterApiConfig: Rule = {
		request: scaffold.request,
		format: "nested",
		roadsPath: "$.data.roads[*]",
		roadNamePath: "$.name",
		episodesPath: "$.episodes[*]",
		episodeNamePath: "$.name",
		episodeUrlPath: "$.url",
	};

	if (!options.fullRule) {
		return phase === "chapter" ? chapterApiConfig : searchApiConfig;
	}

	const baseURL = options.baseURL || scaffold.detectedBaseURL;
	let fallbackName = "NewRule";
	try {
		fallbackName = new URL(baseURL).hostname;
	} catch {}

	const placeholderBase = baseURL || "https://example.com/";
	const rawRule: Rule = {
		name: options.name || fallbackName,
		version: "1.0",
		baseURL,
		referer: scaffold.suggestedReferer,
		searchMode: "api",
		chapterMode: "api",
		searchApiConfig:
			phase === "chapter"
				? {
						request: {
							method: "GET",
							url: `${placeholderBase}api/search`,
							headers: {},
							query: { q: "@keyword" },
							bodyType: "none",
						},
						listPath: "$.data[*]",
						namePath: "$.name",
						sourcePath: "$.id",
					}
				: searchApiConfig,
		chapterApiConfig:
			phase === "chapter"
				? chapterApiConfig
				: {
						request: {
							method: "GET",
							url: `${placeholderBase}api/chapter/@source`,
							headers: {},
							query: {},
							bodyType: "none",
						},
						format: "nested",
						roadsPath: "$.data.roads[*]",
						roadNamePath: "$.name",
						episodesPath: "$.episodes[*]",
						episodeNamePath: "$.name",
						episodeUrlPath: "$.url",
					},
	};

	return normalizeRule(rawRule);
}

function readCurlInput(source: string): string {
	if (source === "-") return readFileSync(0, "utf8");
	if (existsSync(source)) return readFileSync(source, "utf8");
	return source;
}

function option(argv: string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

export function main(argv = process.argv.slice(2)): number {
	if (!argv.length || argv.includes("--help")) {
		if (argv.includes("--help")) {
			console.log(
				"Convert a Chrome/Firefox Copy-as-cURL command into a sanitized Kazumi API request or rule scaffold.",
			);
			console.log(
				"Usage: node kazumi_curl_to_rule.ts <FILE|-|CURL_STRING> [--phase request|search|chapter] [--keyword VAL] [--source VAL] [--full-rule] [--name NAME] [--base-url URL] [--keep-headers] [--output FILE] [--report]",
			);
			return 0;
		}
		console.error(
			"Usage: node kazumi_curl_to_rule.ts <FILE|-|CURL_STRING> [--phase request|search|chapter] [--keyword VAL] [--source VAL] [--full-rule] [--name NAME] [--base-url URL] [--keep-headers] [--output FILE] [--report]",
		);
		return 2;
	}

	try {
		const raw = readCurlInput(argv[0]);
		const phase = (option(argv, "--phase") ?? "request") as
			| "request"
			| "search"
			| "chapter";
		if (!["request", "search", "chapter"].includes(phase)) {
			throw new CurlParseError(
				`Invalid --phase "${phase}"; expected request, search, or chapter`,
			);
		}
		const parsed = parseCurlCommand(raw);
		const scaffold = buildApiRequestScaffold(parsed, {
			keyword: option(argv, "--keyword"),
			source: option(argv, "--source"),
			keepHeaders: argv.includes("--keep-headers"),
		});
		const result = buildRuleScaffold(scaffold, {
			phase,
			fullRule: argv.includes("--full-rule"),
			name: option(argv, "--name"),
			baseURL: option(argv, "--base-url"),
		});

		const resultJson = JSON.stringify(result, null, 2);
		const output = argv.includes("--report")
			? JSON.stringify(
					{
						phase,
						fullRule: argv.includes("--full-rule"),
						strippedHeaders: scaffold.strippedHeaders,
						warnings: scaffold.warnings,
						suggestedUserAgent: scaffold.suggestedUserAgent,
						suggestedReferer: scaffold.suggestedReferer,
						detectedBaseURL: scaffold.detectedBaseURL,
						scaffold: result,
					},
					null,
					2,
				)
			: resultJson;

		const outFile = option(argv, "--output") ?? option(argv, "-o");
		if (outFile) writeFileSync(outFile, `${resultJson}\n`, "utf8");
		console.log(output);
		return 0;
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
	process.exitCode = main();
}
