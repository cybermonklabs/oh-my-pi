import { logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import type { RenderResult, SpecialHandler } from "./types";
import { buildResult, formatIsoDate, formatNumber, loadPage } from "./types";

/** Maven Central's repository, the file tree build tools read; a static CDN, unlike search.maven.org's Solr API. */
const REPOSITORY = "https://repo1.maven.org/maven2";

/**
 * A groupId or artifactId as Maven's model validator takes it: one or more of `A-Za-z0-9`, `_`,
 * `-` and `.` (DefaultModelValidator.isValidIdCharacter). The groupId's dots become path
 * separators, so it cannot leave the artifact's path; an artifactId of `.` or `..` would.
 */
const MAVEN_ID = /^[A-Za-z0-9_.-]+$/;

/**
 * Characters Maven's model validator bans in a version (`ILLEGAL_VERSION_CHARS`, the file system's
 * `\/:"<>|?*`). Anything else, `+` build metadata included, is a legal version.
 */
const ILLEGAL_VERSION_CHARS = /[\\/:"<>|?*]/;

/** A path segment that stays in its directory: not empty, `.` or `..`. */
function isPathSegment(value: string): boolean {
	return value !== "" && value !== "." && value !== "..";
}

function isArtifactId(value: string): boolean {
	return MAVEN_ID.test(value) && isPathSegment(value);
}

function isVersion(value: string): boolean {
	return isPathSegment(value) && !ILLEGAL_VERSION_CHARS.test(value);
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** XML text with its character and entity references resolved (`1&amp;2` is the version `1&2`). */
function decodeXmlEntities(text: string): string {
	return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (whole, hex, dec, name) => {
		if (name) return XML_ENTITIES[name];
		const code = Number.parseInt(hex ?? dec, hex ? 16 : 10);
		return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/** Text written into an XML element: `&`, `<` and `>` as references. */
function escapeXmlText(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The text of the first `<tag>` element in `xml`, references resolved, or null. */
function xmlText(xml: string, tag: string): string | null {
	const raw = xml.match(new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`))?.[1];
	return raw ? decodeXmlEntities(raw) : null;
}

/** `<lastUpdated>` (yyyyMMddHHmmss, UTC) as milliseconds since the epoch, or undefined. */
function parseLastUpdated(value: string | null): number | undefined {
	const parts = value?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
	if (!parts) return undefined;
	const [, y, mo, d, h, mi, s] = parts.map(Number);
	return Date.UTC(y, mo - 1, d, h, mi, s);
}

/**
 * The text of the element whose start tag ends at `start`, as an XML parser reads it: CDATA kept,
 * comments skipped, references resolved. Null when the element holds a child element or never ends.
 */
function elementText(xml: string, start: number, name: string): string | null {
	const tokens = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w.:-]*)\s*>|<[^>]*>|[^<]+/y;
	tokens.lastIndex = start;
	let text = "";
	for (let match = tokens.exec(xml); match; match = tokens.exec(xml)) {
		const [token, cdata, closing] = match;
		if (token.startsWith("<!--")) continue;
		if (cdata !== undefined) {
			text += cdata;
		} else if (closing !== undefined) {
			return closing === name ? text.trim() || null : null;
		} else if (token.startsWith("<")) {
			return null;
		} else {
			text += decodeXmlEntities(token);
		}
	}
	return null;
}

/**
 * The project's own `<packaging>`: a direct child of the root `<project>`, not one nested in
 * `<parent>`, `<properties>`, a plugin or a comment. Null when the project names none. A quoted
 * attribute value may hold `>` or `/>`, which ends no tag.
 */
function projectPackaging(pom: string): string | null {
	const tags =
		/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[?!][^>]*>|<(\/?)([A-Za-z_][\w.:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*?(\/?)>/g;
	let depth = 0;
	for (const match of pom.matchAll(tags)) {
		const [whole, closing, name, selfClosing] = match;
		if (!name) continue;
		if (closing) {
			depth--;
		} else if (depth === 1 && name === "packaging" && !selfClosing) {
			return elementText(pom, match.index + whole.length, "packaging");
		} else if (!selfClosing) {
			depth++;
		}
	}
	return null;
}

/** A listing's file name as written (repo1 may percent-encode `+`); the raw name when it does not decode. */
function fileName(href: string): string {
	try {
		return decodeURIComponent(href);
	} catch {
		return href;
	}
}

/** Files that sign or check another file; they name no extension of their own. */
const SIDECAR = /\.(asc|md5|sha1|sha256|sha512)$/;

/**
 * The extensions a version directory listing names, as search.maven.org's "ec" field did:
 * each artifact file's name after `<artifactId>-<version>` (`.jar`, `-sources.jar`, `.pom`, ...).
 */
function extensionsFromListing(html: string, prefix: string): string[] {
	const extensions = new Set<string>();
	for (const [, href] of html.matchAll(/href="([^"/]+)"/g)) {
		const file = fileName(href);
		if (!file.startsWith(prefix) || SIDECAR.test(file)) continue;
		const extension = file.slice(prefix.length);
		if (extension.startsWith(".") || extension.startsWith("-")) extensions.add(extension);
	}
	return Array.from(extensions).sort();
}

/**
 * Handle Maven Central URLs from the repository's own metadata
 * Supports: search.maven.org/artifact/... and mvnrepository.com/artifact/...
 *
 * search.maven.org's Solr API, which this read before, answers some requests with nothing for
 * the whole timeout (2 of 4 from the dev box on 2026-12-18), and loadPage tries it three times.
 * repo1.maven.org serves maven-metadata.xml (versions, release, last update) and each version's
 * POM (packaging) as static files, which build tools read too.
 */
export const handleMaven: SpecialHandler = async (
	url: string,
	timeout: number,
	signal?: AbortSignal,
): Promise<RenderResult | null> => {
	try {
		const parsed = new URL(url);
		const hostname = parsed.hostname;

		const isSearchMaven = hostname === "search.maven.org";
		const isMvnRepository = hostname === "mvnrepository.com" || hostname === "www.mvnrepository.com";
		if (!isSearchMaven && !isMvnRepository) return null;

		// Pattern on both hosts: /artifact/{groupId}/{artifactId}[/{version}[/{packaging}]]
		const match = parsed.pathname.match(/^\/artifact\/([^/]+)\/([^/]+)(?:\/([^/]+))?/);
		if (!match) return null;
		const [groupId, artifactId] = [decodeURIComponent(match[1]), decodeURIComponent(match[2])];
		const version = match[3] ? decodeURIComponent(match[3]) : null;
		if (!MAVEN_ID.test(groupId) || !isArtifactId(artifactId)) return null;
		if (version !== null && !isVersion(version)) return null;

		const fetchedAt = new Date().toISOString();
		const artifactUrl = `${REPOSITORY}/${groupId.replaceAll(".", "/")}/${artifactId}`;
		// The scraper's own User-Agent makes a refusal final: loadPage tries no other agents.
		const headers = { Accept: "application/xml, text/xml", "User-Agent": USER_AGENT };

		const metadataUrl = `${artifactUrl}/maven-metadata.xml`;
		const metadata = await loadPage(metadataUrl, { timeout, headers, signal });
		if (!metadata.ok) {
			if (metadata.status === 404) return null;
			// The reason goes to the debug log; the generic fetch then tries the page.
			logger.debug("Maven Central refused the request", {
				url: metadataUrl,
				status: metadata.status,
				error: metadata.error,
			});
			return null;
		}

		const versions = Array.from(metadata.content.matchAll(/<version>\s*([^<]*?)\s*<\/version>/g), m =>
			decodeXmlEntities(m[1]),
		);
		const latestVersion =
			xmlText(metadata.content, "release") ?? xmlText(metadata.content, "latest") ?? versions.at(-1);
		if (!latestVersion) return null;
		const displayVersion = version || latestVersion;
		// A version from the metadata goes into the path too, so it meets the same rule.
		if (!isVersion(displayVersion)) return null;

		const versionUrl = `${artifactUrl}/${encodeURIComponent(displayVersion)}`;
		const [pom, listing] = await Promise.all([
			loadPage(`${versionUrl}/${encodeURIComponent(`${artifactId}-${displayVersion}.pom`)}`, {
				timeout,
				headers,
				signal,
			}),
			// The version's directory listing names its files, whose suffixes are its extensions.
			loadPage(`${versionUrl}/`, { timeout, headers: { "User-Agent": USER_AGENT }, signal }),
		]);
		const extensions = listing.ok ? extensionsFromListing(listing.content, `${artifactId}-${displayVersion}`) : [];
		// A POM whose project names no <packaging> is a jar (Maven's default); an unreadable POM
		// leaves it unknown.
		const packaging = pom.ok ? (projectPackaging(pom.content) ?? "jar") : null;
		const lastUpdated = parseLastUpdated(xmlText(metadata.content, "lastUpdated"));

		let md = `# ${groupId}:${artifactId}\n\n`;
		md += `**Group ID:** ${groupId}\n`;
		md += `**Artifact ID:** ${artifactId}\n`;
		md += `**Latest Version:** ${latestVersion}`;
		if (version && version !== latestVersion) {
			md += ` (viewing ${version})`;
		}
		md += "\n";

		if (packaging) md += `**Packaging:** ${packaging}\n`;
		if (versions.length) md += `**Versions:** ${formatNumber(versions.length)}\n`;
		if (lastUpdated) md += `**Last Updated:** ${formatIsoDate(lastUpdated)}\n`;

		md += `\n## Maven Dependency\n\n`;
		md += "```xml\n";
		md += `<dependency>\n`;
		md += `    <groupId>${groupId}</groupId>\n`;
		md += `    <artifactId>${artifactId}</artifactId>\n`;
		// The version was XML-decoded from the metadata; written back into XML it is escaped again.
		md += `    <version>${escapeXmlText(displayVersion)}</version>\n`;
		md += `</dependency>\n`;
		md += "```\n";

		md += `\n## Gradle Dependency\n\n`;
		md += "```groovy\n";
		md += `implementation '${groupId}:${artifactId}:${displayVersion}'\n`;
		md += "```\n";

		md += `\n## Gradle (Kotlin DSL)\n\n`;
		md += "```kotlin\n";
		md += `implementation("${groupId}:${artifactId}:${displayVersion}")\n`;
		md += "```\n";

		if (extensions.length > 0) {
			md += `\n## Available Extensions\n\n`;
			md += `${extensions.map(extension => `- ${extension}`).join("\n")}\n`;
		}

		md += `\n## Links\n\n`;
		// The version is one path segment of each link, as of each repository request (`1#2` is `1%232`).
		const versionSegment = encodeURIComponent(displayVersion);
		md += `- [Maven Central](https://search.maven.org/artifact/${groupId}/${artifactId}/${versionSegment}/jar)\n`;
		md += `- [MVN Repository](https://mvnrepository.com/artifact/${groupId}/${artifactId}/${versionSegment})\n`;

		return buildResult(md, {
			url,
			method: "maven",
			fetchedAt,
			notes: ["Fetched via Maven Central repository (repo1.maven.org)"],
		});
	} catch {}

	return null;
};
