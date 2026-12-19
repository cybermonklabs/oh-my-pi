import { ptree, tryParseJson } from "@oh-my-pi/pi-utils";
import { decodeEntities } from "@oh-my-pi/pi-utils/dom/parser";
import { formatBytes } from "@oh-my-pi/pi-tui/render/render-utils";
import type { LoadPageResult, RenderResult, SpecialHandler } from "./types";
import { buildResult, decodeHtmlEntities, loadPage } from "./types";

interface OllamaTagDetails {
	parent_model?: string;
	format?: string;
	family?: string;
	families?: string[] | null;
	parameter_size?: string;
	quantization_level?: string;
}

interface OllamaTagModel {
	name?: string;
	model?: string;
	modified_at?: string;
	size?: number;
	digest?: string;
	details?: OllamaTagDetails;
}

interface OllamaTagsResponse {
	models?: OllamaTagModel[];
}

const VALID_HOSTNAMES = new Set(["ollama.com", "www.ollama.com"]);
const RESERVED_ROOTS = new Set([
	"library",
	"models",
	"blog",
	"docs",
	"download",
	"cloud",
	"signin",
	"signout",
	"search",
	"api",
	"terms",
	"privacy",
	"license",
	"settings",
	"pricing",
	"account",
]);

function extractMetaDescription(html: string): string | null {
	const patterns = [
		/<meta[^>]+name=["']description["'][^>]*content=["']([^"']+)["']/i,
		/<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']+)["']/i,
		/<meta[^>]+property=["']twitter:description["'][^>]*content=["']([^"']+)["']/i,
	];

	for (const pattern of patterns) {
		const match = html.match(pattern);
		if (match?.[1]) {
			return decodeHtmlEntities(match[1].trim());
		}
	}

	return null;
}

function extractParameterSizes(html: string): string[] {
	const sizes = new Set<string>();
	const pattern = /x-test-size[^>]*>([^<]+)<\/span>/gi;
	let match = pattern.exec(html);
	while (match) {
		const raw = match[1]?.trim();
		if (raw) {
			sizes.add(raw.toUpperCase());
		}
		match = pattern.exec(html);
	}

	return Array.from(sizes);
}

/**
 * The `<model>:<tag>` names a model page links: under /library/ for a library model, under its own
 * /<ns>/<model> path for a namespaced one (huihui_ai/deepseek-r1-abliterated links
 * /huihui_ai/deepseek-r1-abliterated:8b). File links (`<model>:<tag>/blobs/<digest>`) and links with
 * a query or fragment are no tags. Only real anchors on the rendered page count: Bun's HTMLRewriter
 * tokenizes the page as a browser does, so an anchor in a comment, `href="…"` text inside another
 * attribute, or a data-href is no link, and a quoted `>` before href ends no tag. An href is decoded
 * once, as a browser decodes an attribute (`&amp;#x2F;` is the text `&#x2F;`, not `/`), and an anchor
 * inside `<template>` is inert content, not on the page.
 */
function extractTagsFromHtml(html: string, baseRef: string): string[] {
	const root = baseRef.includes("/") ? "/" : "/library/";
	const prefix = `${baseRef.toLowerCase()}:`;
	const links: Array<{ name: string; inTemplate: boolean }> = [];
	// The anchor the first handler just read; the template handler runs next for the same element.
	let current: { name: string; inTemplate: boolean } | undefined;
	new HTMLRewriter()
		.on("a[href]", {
			element(anchor) {
				current = undefined;
				const decoded = decodeEntities(anchor.getAttribute("href")?.trim() ?? "");
				if (!decoded.startsWith(root)) return;
				const name = decoded.slice(root.length);
				const tag = name.toLowerCase().startsWith(prefix) ? name.slice(prefix.length) : "";
				if (!tag || /[/?#]/.test(tag)) return;
				current = { name, inTemplate: false };
				links.push(current);
			},
		})
		.on("template a[href]", {
			element() {
				if (current) current.inTemplate = true;
			},
		})
		.transform(html);
	return Array.from(new Set(links.filter(link => !link.inTemplate).map(link => link.name)));
}

function buildModelPath(parts: string[]): string {
	return parts.map(part => encodeURIComponent(part)).join("/");
}

/** A path segment's model reference; a genuinely empty tag (`llama3:`) names the untagged model. */
function decodeModelRef(segment: string): string {
	const ref = decodeURIComponent(segment);
	return ref.indexOf(":") === ref.length - 1 ? ref.slice(0, -1) : ref;
}

/** An index entry's name; entries the index got wrong (`null`, a number) name nothing. */
function modelName(model: OllamaTagModel): string {
	const name = model.model ?? model.name;
	return typeof name === "string" ? name : "";
}

/**
 * Whether a decoded name cannot be one path segment: a separator (%2F) or a dot segment, which
 * fetch and the URL parser fold away (/library/. becomes /library/, /library/.. becomes /).
 */
function isNotASegment(name: string): boolean {
	return name.includes("/") || name === "." || name === "..";
}

/**
 * Whether a fetched page landed on ollama.com at `expected`, the path as requested before any URL
 * normalization, segment by segment with case and a trailing slash aside; not on another page a
 * redirect chose (ollama.com sends /library/%2F to the library index with 200).
 */
function landedOn(finalUrl: string, expected: string): boolean {
	if (!URL.canParse(finalUrl)) return false;
	const landed = new URL(finalUrl);
	if (!VALID_HOSTNAMES.has(landed.hostname)) return false;
	const segments = (path: string) =>
		path
			.replace(/\/+$/, "")
			.split("/")
			.map(segment => decodeURIComponent(segment).toLowerCase());
	try {
		const want = segments(expected.replace(/^https?:\/\/[^/]+/, ""));
		const got = segments(landed.pathname);
		return want.length === got.length && want.every((segment, i) => segment === got[i]);
	} catch {
		// A landing whose path does not decode (`%zz`) is no landing on the page asked for.
		return false;
	}
}

function parseOllamaUrl(
	url: string,
): { modelRef: string; baseRef: string; pageUrl: string; shorthand: boolean } | null {
	try {
		const parsed = new URL(url);
		if (!VALID_HOSTNAMES.has(parsed.hostname)) return null;

		const parts = parsed.pathname.split("/").filter(Boolean);
		if (parts.length === 0) return null;

		if (parts[0] === "library" && parts.length >= 2) {
			const modelRef = decodeModelRef(parts[1]);
			const baseRef = modelRef.split(":")[0] ?? modelRef;
			// A name that is no single path segment (%2F, ., ..) names no model.
			if (!baseRef || modelRef.includes("/") || isNotASegment(baseRef)) return null;
			const pageUrl = `${parsed.origin}/${buildModelPath(["library", baseRef])}`;
			return { modelRef, baseRef, pageUrl, shorthand: false };
		}

		const baseRoot = parts[0].split(":")[0];
		// Single-segment shorthands (ollama.com/<model>) share the root
		// namespace with marketing routes, so the handler below renders one
		// only when its library page or the tags index confirms the model. A
		// missing model maps to null (generic-scrape fallback).
		if (parts.length === 1 && !RESERVED_ROOTS.has(baseRoot)) {
			const modelRef = decodeModelRef(parts[0]);
			const baseRef = modelRef.split(":")[0] ?? modelRef;
			if (!baseRef || modelRef.includes("/") || isNotASegment(baseRef)) return null;
			const pageUrl = `${parsed.origin}/${buildModelPath(["library", baseRef])}`;
			return { modelRef, baseRef, pageUrl, shorthand: true };
		}

		if (parts.length >= 2 && !RESERVED_ROOTS.has(baseRoot)) {
			const namespace = decodeURIComponent(parts[0]);
			const model = decodeModelRef(parts[1]);
			const modelBase = model.split(":")[0] ?? model;
			if (!modelBase || isNotASegment(namespace) || model.includes("/") || isNotASegment(modelBase)) return null;
			const modelRef = `${namespace}/${model}`;
			const baseRef = `${namespace}/${modelBase}`;
			const pageUrl = `${parsed.origin}/${buildModelPath([namespace, modelBase])}`;
			return { modelRef, baseRef, pageUrl, shorthand: false };
		}
	} catch {}

	return null;
}

function sortTags(tags: string[]): string[] {
	return tags.sort((a, b) => {
		const aLatest = a.endsWith(":latest");
		const bLatest = b.endsWith(":latest");
		if (aLatest && !bLatest) return -1;
		if (!aLatest && bLatest) return 1;
		return a.localeCompare(b);
	});
}

function formatTagList(tags: string[], maxItems: number): string {
	const limited = tags.slice(0, maxItems);
	const formatted = limited.map(tag => `\`${tag}\``).join(", ");
	if (tags.length > maxItems) {
		return `${formatted} […${tags.length - maxItems} tags elided…]`;
	}
	return formatted;
}

function collectParameterSizes(models: OllamaTagModel[], htmlSizes: string[]): string[] {
	const sizes = new Set<string>();
	for (const model of models) {
		const param = model.details?.parameter_size?.trim();
		if (param) sizes.add(param.toUpperCase());
	}
	for (const size of htmlSizes) {
		sizes.add(size);
	}
	return Array.from(sizes);
}

function matchTagsModels(baseRef: string, tagsIndex: OllamaTagModel[] | null): OllamaTagModel[] {
	const baseLower = baseRef.toLowerCase();
	return (tagsIndex ?? []).filter(model => {
		const name = modelName(model).toLowerCase();
		return name === baseLower || name.startsWith(`${baseLower}:`);
	});
}

type TagState = "confirmed" | "not-found" | "unconfirmed";

const TAG_LABELS: Record<TagState, string> = {
	confirmed: "Tag",
	"not-found": "Tag (not found on ollama.com)",
	unconfirmed: "Tag (unconfirmed)",
};

/**
 * loadPage within the handler's one deadline: the time left as its timeout, and an abort at the
 * deadline, which also ends loadPage's own retries (each would otherwise get the whole timeout
 * again). A request the deadline ends reads as failed; the caller's own abort still throws.
 */
async function loadWithin(
	url: string,
	deadline: number,
	signal: AbortSignal | undefined,
	headers?: Record<string, string>,
): Promise<LoadPageResult> {
	const failed: LoadPageResult = { content: "", contentType: "", finalUrl: url, ok: false, error: "timed out" };
	// The monotonic clock: a wall-clock step (NTP, a suspend) moves neither the deadline nor the time left.
	const remainingMs = deadline - performance.now();
	if (remainingMs <= 0) return failed;
	try {
		return await loadPage(url, {
			timeout: remainingMs / 1000,
			signal: ptree.combineSignals(signal, remainingMs),
			headers,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		return failed;
	}
}

function renderOllamaModel(args: {
	url: string;
	modelRef: string;
	baseRef: string;
	fetchedAt: string;
	tagsResult: { ok: boolean };
	matchingModels: OllamaTagModel[];
	pageResult: { ok: boolean; content: string; finalUrl: string };
	/** Whether `pageResult` is the named tag's own page rather than the model page. */
	tagPage: boolean;
	/** What the sources said of the named tag: confirmed, a 404 from its own page, or nothing sure. */
	tagState: TagState;
}) {
	const { url, modelRef, baseRef, fetchedAt, tagsResult, matchingModels, pageResult, tagPage, tagState } = args;
	const tagConfirmed = tagState === "confirmed";
	const html = pageResult.ok ? pageResult.content : "";
	const description = html ? extractMetaDescription(html) : null;
	const tagRef = modelRef.includes(":") ? modelRef : null;
	// For a named tag, the model page's parameter badges are the family's; only its own page's count.
	// Sizes come only from the cloud index: a page shows plain-text totals per runtime and file sizes
	// (gemma4:e4b: mlx 9.5GB, llamacpp 6.6GB, weights 5.5GB), none of which is the tag's one size.
	const htmlParameterSizes = html && (!tagRef || tagPage) ? extractParameterSizes(html) : [];
	const htmlTags = html ? extractTagsFromHtml(html, baseRef) : [];

	if (!pageResult.ok && (!tagsResult.ok || matchingModels.length === 0)) {
		return null;
	}

	// The tag was confirmed case-insensitively, so its metadata is selected the same way.
	const tagLower = tagRef?.toLowerCase();
	const selectedTag = tagLower ? matchingModels.find(model => modelName(model).toLowerCase() === tagLower) : null;

	// The cloud index lists only the tags Ollama Cloud serves; the page's tag links and the named tag,
	// once a source confirmed it, join them, so the list never contradicts the tag shown and never
	// lists one the site does not have. Case-insensitive duplicates collapse.
	const tagsByName = new Map<string, string>();
	for (const tag of [...matchingModels.map(modelName), ...htmlTags, ...(tagLower && tagConfirmed ? [tagLower] : [])]) {
		if (tag && !tagsByName.has(tag.toLowerCase())) tagsByName.set(tag.toLowerCase(), tag);
	}
	const tagsToUse = sortTags(Array.from(tagsByName.values()));

	// A named tag the index does not list takes no size or parameters from the index's other
	// entries: those describe other tags (gemma4:e4b is not gemma4:31b's 58.3 GB).
	const metadataModels = selectedTag ? [selectedTag] : tagRef ? [] : matchingModels;
	const parameterSizes = collectParameterSizes(metadataModels, htmlParameterSizes);

	const sizes = metadataModels.map(model => model.size).filter((size): size is number => typeof size === "number");
	let sizeLine: string | null = null;

	if (selectedTag?.size) {
		sizeLine = formatBytes(selectedTag.size);
	} else if (sizes.length > 0) {
		const minSize = Math.min(...sizes);
		const maxSize = Math.max(...sizes);
		sizeLine = minSize === maxSize ? formatBytes(minSize) : `${formatBytes(minSize)} - ${formatBytes(maxSize)}`;
	}

	let md = `# ${baseRef}\n\n`;
	if (description) md += `${description}\n\n`;

	md += `**Model:** ${baseRef}\n`;
	if (tagRef) md += `**${TAG_LABELS[tagState]}:** ${tagRef}\n`;
	if (parameterSizes.length > 0) md += `**Parameters:** ${parameterSizes.join(", ")}\n`;
	if (sizeLine) {
		// The index's sizes are Ollama Cloud's (gemma4:31b: 58.3GB), not the library download's
		// (19GB to 20GB), so the label says where they come from.
		const label = sizeLine.includes(" - ") ? "Size range (cloud index)" : "Size (cloud index)";
		md += `**${label}:** ${sizeLine}\n`;
	}
	if (tagsToUse.length > 0) {
		md += `**Available Tags:** ${formatTagList(tagsToUse, 40)}\n`;
	}

	return buildResult(md, {
		url,
		finalUrl: pageResult.ok ? pageResult.finalUrl : url,
		method: "ollama",
		fetchedAt,
		notes: ["Fetched via Ollama API"],
	});
}

export const handleOllama: SpecialHandler = async (
	url: string,
	timeout: number,
	signal?: AbortSignal,
): Promise<RenderResult | null> => {
	try {
		const parsed = parseOllamaUrl(url);
		if (!parsed) return null;
		const { modelRef, baseRef, pageUrl, shorthand } = parsed;
		const fetchedAt = new Date().toISOString();

		// One deadline for every request of the handler: a request started late (the tag page, after
		// the first two answer) gets only the time left, so the whole read ends at the caller's timeout.
		const deadline = performance.now() + timeout * 1000;
		// ollama.com/api/tags lists only the models Ollama Cloud serves, not the
		// library, so a model it omits can still exist: the library page decides
		// (renderOllamaModel returns null when neither confirms the model). Tags
		// and page are fetched in parallel.
		const [tagsResult, rawModelPage] = await Promise.all([
			loadWithin("https://ollama.com/api/tags", deadline, signal, { Accept: "application/json" }),
			loadWithin(pageUrl, deadline, signal),
		]);
		// A model page that lands elsewhere (the library index, say) did not answer for this model.
		const modelPageResult = landedOn(rawModelPage.finalUrl, pageUrl) ? rawModelPage : { ...rawModelPage, ok: false };
		const tagsData = tagsResult.ok ? tryParseJson<OllamaTagsResponse>(tagsResult.content) : null;
		const tagsIndex = Array.isArray(tagsData?.models)
			? tagsData.models.filter((model): model is OllamaTagModel => typeof model === "object" && model !== null)
			: null;
		const matchingModels = matchTagsModels(baseRef, tagsIndex);
		let pageResult = modelPageResult;
		let tagPage = false;
		let tagState: TagState = "confirmed";
		// A tagged link names an exact tag. Any one source confirms it: the model
		// page's tag links (it links only a few, llama3 3 of 68), the tags index,
		// or the tag's own page (/library/<model>:<tag>, which answers 404 for a
		// tag that does not exist and redirects other capitalizations to the
		// lowercase name). The tag page is fetched only when the first two do not
		// confirm the tag, within the time left; it confirms only when the page it
		// lands on still names the tag (a redirect to the untagged model page names
		// none), and it stands in for a model page that did not answer. An
		// unconfirmed shorthand is refused; a canonical or namespaced link still
		// renders, its tag labelled and left out of the available ones.
		const tagIndex = modelRef.indexOf(":");
		if (tagIndex >= 0) {
			const tagRef = modelRef.toLowerCase();
			const confirms = (tag: string) => tag.toLowerCase() === tagRef;
			const linked = modelPageResult.ok && extractTagsFromHtml(modelPageResult.content, baseRef).some(confirms);
			const listed = matchingModels.some(model => confirms(modelName(model)));
			if (!linked && !listed) {
				const tagPageUrl = `${pageUrl}:${encodeURIComponent(modelRef.slice(tagIndex + 1))}`;
				const tagPageResult = await loadWithin(tagPageUrl, deadline, signal);
				// The page it landed on is the tag's own: a 200 there confirms the tag, a 404 there says
				// it is missing; anywhere else neither.
				const ownPage = landedOn(tagPageResult.finalUrl, tagPageUrl);
				const landed = tagPageResult.ok && ownPage;
				const missing = tagPageResult.status === 404 && ownPage;
				tagState = landed ? "confirmed" : missing ? "not-found" : "unconfirmed";
				if (!landed && shorthand) return null;
				if (landed && !modelPageResult.ok) {
					pageResult = tagPageResult;
					tagPage = true;
				}
			}
		}
		return renderOllamaModel({
			url,
			modelRef,
			baseRef,
			fetchedAt,
			tagsResult,
			matchingModels,
			pageResult,
			tagPage,
			tagState,
		});
	} catch {}

	return null;
};
