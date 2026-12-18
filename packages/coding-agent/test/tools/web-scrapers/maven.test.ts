import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { handleMaven } from "@oh-my-pi/pi-coding-agent/web/scrapers/maven";
import { logger } from "@oh-my-pi/pi-utils";

const METADATA = `<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>org.apache.commons</groupId>
  <artifactId>commons-lang3</artifactId>
  <versioning>
    <latest>3.22.0</latest>
    <release>3.22.0</release>
    <versions>
      <version>3.20.0</version>
      <version>3.21.0</version>
      <version>3.22.0</version>
    </versions>
    <lastUpdated>20251214093045</lastUpdated>
  </versioning>
</metadata>`;

const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project><modelVersion>4.0.0</modelVersion><groupId>org.apache.commons</groupId>
<artifactId>commons-lang3</artifactId><version>3.22.0</version><packaging>jar</packaging></project>`;

/** repo1's version directory listing, trimmed from the live 3.22.0 one: files with their signatures and checksums. */
const LISTING = `<html><body><pre id="contents">
<a href="../">../</a>
${[
	"commons-lang3-3.22.0-cyclonedx.json",
	"commons-lang3-3.22.0-javadoc.jar",
	"commons-lang3-3.22.0-sources.jar",
	"commons-lang3-3.22.0-tests.jar",
	"commons-lang3-3.22.0.jar",
	"commons-lang3-3.22.0.pom",
]
	.flatMap(file => [file, `${file}.asc`, `${file}.md5`, `${file}.sha1`])
	.map(file => `<a href="${file}" title="${file}">${file}</a>   2026-11-08 14:10   1234`)
	.join("\n")}
</pre></body></html>`;

/** Artifacts beyond commons-lang3, keyed by their path on repo1. */
const metadataFor = (artifact: string, version: string) =>
	`<metadata><groupId>org.example</groupId><artifactId>${artifact}</artifactId><versioning><release>${version}</release><versions><version>${version}</version></versions></versioning></metadata>`;
const EXTRA_FILES: Record<string, string> = {
	"/maven2/org/example/nested/maven-metadata.xml": metadataFor("nested", "1.0"),
	"/maven2/org/example/nested/1.0/nested-1.0.pom": `<?xml version="1.0"?>
<!-- <packaging>war</packaging> in a comment is not the project's -->
<project><modelVersion>4.0.0</modelVersion><artifactId>nested</artifactId><version>1.0</version>
<parent><packaging>ear</packaging></parent>
<properties><packaging>pom</packaging></properties></project>`,
	"/maven2/org/example/bundle/maven-metadata.xml": metadataFor("bundle", "1.0"),
	"/maven2/org/example/bundle/1.0/bundle-1.0.pom": `<project><properties><packaging>pom</packaging></properties>
<build><plugins><plugin><packaging>war</packaging></plugin></plugins></build><packaging>bundle</packaging></project>`,
	"/maven2/org/example/plus/maven-metadata.xml": metadataFor("plus", "1.0+build"),
	"/maven2/org/example/plus/1.0%2Bbuild/plus-1.0%2Bbuild.pom": `<project><artifactId>plus</artifactId></project>`,
	"/maven2/org/example/hash/maven-metadata.xml": metadataFor("hash", "1#2"),
	"/maven2/org/example/hash/1%232/hash-1%232.pom": `<project><artifactId>hash</artifactId></project>`,
	"/maven2/org/example/dots/maven-metadata.xml": metadataFor("dots", ".."),
	"/maven2/org/example/cdata/maven-metadata.xml": metadataFor("cdata", "1.0"),
	"/maven2/org/example/cdata/1.0/cdata-1.0.pom": `<project><packaging><![CDATA[bundle]]></packaging></project>`,
	"/maven2/org/example/commented/maven-metadata.xml": metadataFor("commented", "1.0"),
	"/maven2/org/example/commented/1.0/commented-1.0.pom": `<project><packaging><!-- </packaging> -->bundle</packaging></project>`,
	"/maven2/org/example/attribute/maven-metadata.xml": metadataFor("attribute", "1.0"),
	"/maven2/org/example/attribute/1.0/attribute-1.0.pom": `<project><x a=">"/><packaging>war</packaging></project>`,
	"/maven2/org/example/escaped/maven-metadata.xml": metadataFor("escaped", "1&amp;2"),
	"/maven2/org/example/escaped/1%262/escaped-1%262.pom": `<project><packaging>war</packaging></project>`,
};

/**
 * A local stand-in for repo1.maven.org. search.maven.org's Solr API, which the scraper used to
 * query, answers some requests with nothing for 30 s (2 of 4 from the dev box on 2026-12-18), so
 * the stub records every request and answers each path the way repo1 does, or refuses it.
 */
describe("handleMaven against a stub Maven Central repository", () => {
	const seen: string[] = [];
	let refuse = 0;
	let server: Bun.Server<undefined>;

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				const path = new URL(request.url).pathname;
				seen.push(path);
				if (refuse)
					return new Response("<html>Forbidden</html>", {
						status: refuse,
						headers: { "content-type": "text/html" },
					});
				if (path === "/maven2/org/apache/commons/commons-lang3/maven-metadata.xml") {
					return new Response(METADATA, { headers: { "content-type": "text/xml" } });
				}
				if (path === "/maven2/org/apache/commons/commons-lang3/3.22.0/commons-lang3-3.22.0.pom") {
					return new Response(POM, { headers: { "content-type": "text/xml" } });
				}
				if (path === "/maven2/org/apache/commons/commons-lang3/3.22.0/") {
					return new Response(LISTING, { headers: { "content-type": "text/html" } });
				}
				const extra = EXTRA_FILES[path];
				if (extra !== undefined) return new Response(extra, { headers: { "content-type": "text/xml" } });
				return new Response("Not Found", { status: 404 });
			},
		});
	});

	afterAll(() => {
		server.stop(true);
	});

	beforeEach(() => {
		seen.length = 0;
		refuse = 0;
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (!url.startsWith("https://repo1.maven.org/")) {
				return Promise.reject(new TypeError(`unexpected request to ${url}`));
			}
			return realFetch(url.replace("https://repo1.maven.org/", `http://127.0.0.1:${server.port}/`), init);
		}) as typeof fetch);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reads an artifact from repo1's maven-metadata.xml and POM", async () => {
		const result = await handleMaven("https://search.maven.org/artifact/org.apache.commons/commons-lang3", 20);

		expect(seen[0]).toBe("/maven2/org/apache/commons/commons-lang3/maven-metadata.xml");
		expect(seen.slice(1).sort()).toEqual([
			"/maven2/org/apache/commons/commons-lang3/3.22.0/",
			"/maven2/org/apache/commons/commons-lang3/3.22.0/commons-lang3-3.22.0.pom",
		]);
		expect(result?.method).toBe("maven");
		expect(result?.contentType).toBe("text/markdown");
		expect(result?.content).toContain("# org.apache.commons:commons-lang3");
		expect(result?.content).toContain("**Latest Version:** 3.22.0\n");
		expect(result?.content).toContain("**Packaging:** jar");
		expect(result?.content).toContain("**Versions:** 3");
		expect(result?.content).toContain("**Last Updated:** 2025-12-14");
		expect(result?.content).toContain("<version>3.22.0</version>");
		expect(result?.content).toContain("implementation 'org.apache.commons:commons-lang3:3.22.0'");
		// The extensions the version's files carry, as search.maven.org's "ec" field named them.
		expect(result?.content).toContain(
			"## Available Extensions\n\n- -cyclonedx.json\n- -javadoc.jar\n- -sources.jar\n- -tests.jar\n- .jar\n- .pom\n",
		);
		expect(result?.content).not.toMatch(/\.(asc|md5|sha1)\n/);
	});

	it("leaves out Available Extensions when the version listing cannot be read", async () => {
		const result = await handleMaven(
			"https://mvnrepository.com/artifact/org.apache.commons/commons-lang3/3.21.0",
			20,
		);
		expect(result?.content).toContain("<version>3.21.0</version>");
		expect(result?.content).not.toContain("Available Extensions");
	});

	it("reads an mvnrepository.com link from repo1, never from mvnrepository.com", async () => {
		const result = await handleMaven(
			"https://mvnrepository.com/artifact/org.apache.commons/commons-lang3/3.21.0",
			20,
		);

		expect(seen[0]).toBe("/maven2/org/apache/commons/commons-lang3/maven-metadata.xml");
		expect(result?.content).toContain("**Latest Version:** 3.22.0 (viewing 3.21.0)");
		expect(result?.content).toContain("<version>3.21.0</version>");
	});

	it("returns null after one request and logs the refusal", async () => {
		refuse = 403;
		const debug = vi.spyOn(logger, "debug");

		expect(await handleMaven("https://search.maven.org/artifact/org.apache.commons/commons-lang3", 20)).toBeNull();

		// The scraper sends its own User-Agent, so loadPage does not try two more on a refusal.
		expect(seen).toEqual(["/maven2/org/apache/commons/commons-lang3/maven-metadata.xml"]);
		expect(debug).toHaveBeenCalledWith("Maven Central refused the request", {
			url: "https://repo1.maven.org/maven2/org/apache/commons/commons-lang3/maven-metadata.xml",
			status: 403,
			error: undefined,
		});
	});

	it("returns null for an artifact Maven Central does not have", async () => {
		expect(await handleMaven("https://search.maven.org/artifact/org.example/no-such-artifact", 20)).toBeNull();
		expect(seen).toEqual(["/maven2/org/example/no-such-artifact/maven-metadata.xml"]);
	});

	it("reads the project's own packaging, not one nested in another element", async () => {
		// No project-level <packaging>: Maven's default is jar, whatever <properties> holds.
		const nested = await handleMaven("https://search.maven.org/artifact/org.example/nested", 20);
		expect(nested?.content).toContain("**Packaging:** jar\n");
		// A project-level <packaging> after a nested one is the project's.
		const bundle = await handleMaven("https://search.maven.org/artifact/org.example/bundle", 20);
		expect(bundle?.content).toContain("**Packaging:** bundle\n");
	});

	it("reads the packaging element's text, not the XML markup inside it", async () => {
		// A CDATA value, and a comment holding `</packaging>`, are both the text "bundle" to an XML parser.
		const cdata = await handleMaven("https://search.maven.org/artifact/org.example/cdata", 20);
		expect(cdata?.content).toContain("**Packaging:** bundle\n");
		const commented = await handleMaven("https://search.maven.org/artifact/org.example/commented", 20);
		expect(commented?.content).toContain("**Packaging:** bundle\n");
		// A `>` or `/>` inside a quoted attribute value ends no tag.
		const attribute = await handleMaven("https://search.maven.org/artifact/org.example/attribute", 20);
		expect(attribute?.content).toContain("**Packaging:** war\n");
	});

	it("reads an XML-escaped metadata version as the version it names", async () => {
		const result = await handleMaven("https://search.maven.org/artifact/org.example/escaped", 20);

		expect(result?.content).toContain("**Latest Version:** 1&2\n");
		expect(result?.content).toContain("**Packaging:** war\n");
		// The dependency snippet is XML, so the version goes back in escaped.
		expect(result?.content).toContain("<version>1&amp;2</version>");
		expect(seen).toContain("/maven2/org/example/escaped/1%262/escaped-1%262.pom");
	});

	it("reads an explicit version link whose version carries build metadata", async () => {
		const result = await handleMaven("https://mvnrepository.com/artifact/org.example/plus/1.0+build", 20);

		expect(result?.content).toContain("<version>1.0+build</version>");
		expect(result?.content).toContain("**Packaging:** jar\n");
		expect(seen).toContain("/maven2/org/example/plus/1.0%2Bbuild/plus-1.0%2Bbuild.pom");
	});

	it("links the version as one path segment, so a # stays part of it", async () => {
		const result = await handleMaven("https://search.maven.org/artifact/org.example/hash/1%232", 20);

		expect(seen).toContain("/maven2/org/example/hash/1%232/hash-1%232.pom");
		expect(result?.content).toContain("(https://search.maven.org/artifact/org.example/hash/1%232/jar)");
		expect(result?.content).toContain("(https://mvnrepository.com/artifact/org.example/hash/1%232)");
	});

	// A link's own `.` and `..` segments are resolved by the URL parser before the scraper sees
	// them; encoded separators and banned characters reach it.
	it("refuses a link coordinate that would leave the artifact's path, with no request", async () => {
		for (const link of [
			"https://search.maven.org/artifact/org.example/plus/1.0%2F..%2F..",
			"https://search.maven.org/artifact/org.example/plus/1.0%5C..",
			"https://search.maven.org/artifact/org.example/plus/1.0%3F",
			"https://search.maven.org/artifact/org.example/a%2Fb",
		]) {
			expect(await handleMaven(link, 20)).toBeNull();
		}
		expect(seen).toEqual([]);
	});

	it("refuses a metadata version that would leave the artifact's path", async () => {
		expect(await handleMaven("https://search.maven.org/artifact/org.example/dots", 20)).toBeNull();
		expect(seen).toEqual(["/maven2/org/example/dots/maven-metadata.xml"]);
	});
});
