import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $ } from "bun";
import { resolveCrossBuild } from "../packages/coding-agent/scripts/build-binary";
import { compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";

const repoRoot = path.join(import.meta.dir, "..");

describe("Windows release binary target", () => {
	it("builds both Windows architecture release assets with their native runtimes", async () => {
		const result = await $`bun scripts/ci-release-build-binaries.ts --dry-run --targets win32-x64,win32-arm64`
			.cwd(repoRoot)
			.quiet()
			.nothrow();
		expect(result.exitCode).toBe(0);
		const output = result.text();
		expect(output).toContain("DRY RUN bun --cwd=packages/collab-web run gen:export-viewer --check");

		expect(output).toContain("Building packages/coding-agent/binaries/omp-windows-x64.exe...");
		expect(output).toContain(
			"DRY RUN Bun.build target=bun-windows-x64-baseline outfile=packages/coding-agent/binaries/omp-windows-x64.exe",
		);
		expect(output).toContain("Building packages/coding-agent/binaries/omp-windows-arm64.exe...");
		expect(output).toContain(
			"DRY RUN Bun.build target=bun-windows-arm64 outfile=packages/coding-agent/binaries/omp-windows-arm64.exe",
		);
		// The native runtimes resolved from the on-demand install
		// (`COMPILED_EXTERNAL_DEPENDENCIES` in `packages/coding-agent/scripts/compile-binary.ts`).
		expect(output).toContain("external=@huggingface/transformers,fastembed,onnxruntime-node");
		expect(output).not.toContain("bun-windows-x64-modern");
	});

	it("resolves local Windows cross-build aliases for both architectures", () => {
		expect(resolveCrossBuild("win32-x64")).toEqual({
			id: "win32-x64",
			platform: "win32",
			arch: "x64",
			target: "bun-windows-x64-baseline",
		});
		expect(resolveCrossBuild("windows-x64")).toEqual({
			id: "windows-x64",
			platform: "win32",
			arch: "x64",
			target: "bun-windows-x64-baseline",
		});
		expect(resolveCrossBuild("win32-arm64")).toEqual({
			id: "win32-arm64",
			platform: "win32",
			arch: "arm64",
			target: "bun-windows-arm64",
		});
		expect(resolveCrossBuild("windows-arm64")).toEqual({
			id: "windows-arm64",
			platform: "win32",
			arch: "arm64",
			target: "bun-windows-arm64",
		});
	});
});

it("runs compiled bytecode containing dependency import.meta.resolve calls", async () => {
	using temp = TempDir.createSync("@omp-bytecode-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	await Bun.write(entrypoint, 'console.log(import.meta.resolve("node:fs"));\n');
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		native: null,
	});
	const result = await $`${outfile}`.quiet().nothrow();
	expect(result.exitCode).toBe(0);
	expect(result.text().trim()).toBe("node:fs");
}, 30_000);

it("runs code behind a lazy import() from a split chunk of the compiled binary", async () => {
	using temp = TempDir.createSync("@omp-split-chunk-");
	const entrypoint = temp.join("entry.ts");
	const outfile = temp.join(process.platform === "win32" ? "probe.exe" : "probe");
	// The probe's dynamic import() is the chunk boundary under test: with
	// `splitting`, lazy.ts compiles into a separate embedded chunk.
	await Bun.write(temp.join("lazy.ts"), 'export const value = ["lazy", "chunk"].join(" ");\n');
	await Bun.write(entrypoint, 'const { value } = await import("./lazy.ts");\nconsole.log(value);\n');
	await compileCodingAgent({
		repoRoot: temp.path(),
		entrypoint,
		outfile,
		native: null,
	});
	const result = await $`${outfile}`.quiet().nothrow();
	expect(result.exitCode).toBe(0);
	expect(result.text().trim()).toBe("lazy chunk");
}, 30_000);
/** One entitlement's value: the shapes the canonical form writes. */
type Entitlement = boolean | string | string[];

/** The XML declaration and the document type of the canonical form, its first two lines. */
const PLIST_HEAD = [
	'<?xml version="1.0" encoding="UTF-8"?>',
	'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
];

/**
 * The entitlements of an XML property list, read so that the test passes only a plist the signer reads as it does.
 * scripts/ci-macos-sign.sh signs with rcodesign 0.29.0, which reads the plist with the Rust `plist` crate (1.7.0);
 * rather than copy what that parser forgives, the test accepts one form, the canonical one, and refuses any other:
 * 1. the bytes are decoded as UTF-8 that refuses any invalid byte (never a lossy decode, which turns a byte the
 *    signer refuses into U+FFFD);
 * 2. the text is parsed strictly into a dict of key to value, each value true, false, a string or an array of
 *    strings (parseEntitlements);
 * 3. that dict is written in the canonical form (canonicalPlist);
 * 4. the bytes must equal the canonical form's, byte for byte.
 * So a comment, an entity, a CDATA section, a key with no value, an element inside a boolean, other spacing, a
 * byte-order mark and another encoding all fail. rcodesign 0.29.0 signed the checked-in plist, written in this
 * form, with the entitlements this reads from it.
 */
function readEntitlements(bytes: Uint8Array): Map<string, Entitlement> {
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new Error("entitlements: the plist is no valid UTF-8");
	}
	const entitlements = parseEntitlements(text);
	const canonical = new TextEncoder().encode(canonicalPlist(entitlements));
	const length = Math.min(bytes.length, canonical.length);
	let at = 0;
	while (at < length && bytes[at] === canonical[at]) at++;
	if (at < length || bytes.length !== canonical.length) {
		const line = new TextDecoder().decode(bytes.subarray(0, at)).split("\n").length;
		throw new Error(
			`entitlements: the plist is not in the canonical form: it differs from it at byte ${at} (line ${line})`,
		);
	}
	return entitlements;
}

/** The canonical form of a dict of entitlements: the head, the dict's entries one per line in order, tabs, `\n`. */
function canonicalPlist(entitlements: Map<string, Entitlement>): string {
	const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	const lines = [...PLIST_HEAD, '<plist version="1.0">', "<dict>"];
	for (const [key, value] of entitlements) {
		lines.push(`\t<key>${escape(key)}</key>`);
		if (typeof value === "boolean") lines.push(value ? "\t<true/>" : "\t<false/>");
		else if (typeof value === "string") lines.push(`\t<string>${escape(value)}</string>`);
		else if (value.length === 0) lines.push("\t<array/>");
		else lines.push("\t<array>", ...value.map(item => `\t\t<string>${escape(item)}</string>`), "\t</array>");
	}
	lines.push("</dict>", "</plist>", "");
	return lines.join("\n");
}

/** An element of the plist as parsed: its name, its attributes, and its content (text and elements, in order). */
interface PlistElement {
	name: string;
	attributes: Map<string, string>;
	content: Array<string | PlistElement>;
	line: number;
}

/**
 * The entitlements an XML property list's text holds. The XML is read strictly: an optional XML declaration that
 * names UTF-8, comments and whitespace, an optional document type with no internal subset, then the root element
 * and nothing after it but comments and whitespace. An element is one of the plist's that this test knows
 * (`plist`, `dict`, `key`, `string`, `array`, `true`, `false`); only `<plist>` has an attribute, `version`. Text
 * reads the five predefined entities and character references; any other entity, a CDATA section, a processing
 * instruction, a carriage return in text and a character XML does not allow are refused. Then the structure:
 * `<plist>` holds one `<dict>`, whose entries are a `<key>` and its value each, keys unique; a value is `<true>` or
 * `<false>` holding nothing but whitespace or comments, `<string>`, or `<array>` of `<string>`; a `<key>` or a
 * `<string>` holds text only. Anything else throws, naming it.
 */
function parseEntitlements(text: string): Map<string, Entitlement> {
	let at = 0;
	const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
	function fail(why: string): never {
		throw new Error(`entitlements: the plist is refused: ${why} (line ${lineAt(at)})`);
	}
	function refuseAt(element: PlistElement, why: string): never {
		throw new Error(`entitlements: the plist is refused: ${why} (line ${element.line})`);
	}
	const ELEMENTS = new Set(["plist", "dict", "key", "string", "array", "true", "false"]);
	const NAME = /[A-Za-z_:][-A-Za-z0-9._:]*/y;
	const WHITESPACE = /[ \t\n]*/y;
	const match = (pattern: RegExp): string | undefined => {
		pattern.lastIndex = at;
		const found = pattern.exec(text);
		if (!found) return undefined;
		at += found[0].length;
		return found[0];
	};
	const skipWhitespace = () => match(WHITESPACE);
	const comment = () => {
		const end = text.indexOf("-->", at + 4);
		if (end < 0) fail("a comment with no end");
		if (text.slice(at + 4, end).includes("--")) fail("`--` inside a comment");
		checkCharacters(text.slice(at + 4, end));
		at = end + 3;
	};
	const checkCharacters = (chunk: string) => {
		// The characters XML 1.0 allows; a carriage return, which XML reads as a line feed, is refused too.
		const bad = /[^\t\n\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.exec(chunk);
		if (bad) fail(`the character U+${bad[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`);
	};
	/** Comments and whitespace; a document type where `doctype` allows one. */
	const misc = (doctype: boolean) => {
		for (;;) {
			skipWhitespace();
			if (text.startsWith("<!--", at)) comment();
			else if (doctype && text.startsWith("<!DOCTYPE", at)) {
				const end = text.indexOf(">", at);
				if (end < 0) fail("a document type with no end");
				if (text.slice(at, end).includes("[")) fail("a document type with an internal subset");
				at = end + 1;
				doctype = false;
			} else if (text.startsWith("<?", at)) fail("a processing instruction");
			else return;
		}
	};
	const DECLARATION =
		/<\?xml version=(["'])1\.0\1(?: encoding=(["'])([A-Za-z0-9._-]+)\2)?(?: standalone=(["'])(?:yes|no)\4)? ?\?>/y;
	if (text.startsWith("<?xml", 0)) {
		DECLARATION.lastIndex = 0;
		const declaration = DECLARATION.exec(text);
		if (!declaration) fail("an XML declaration this test does not read");
		const encoding = declaration![3];
		if (encoding !== undefined && encoding.toUpperCase() !== "UTF-8")
			fail(`an XML declaration of encoding ${encoding}`);
		at = declaration![0].length;
	}
	misc(true);
	const element = (): PlistElement => {
		const line = lineAt(at);
		if (text[at] !== "<") fail(at < text.length ? "text outside the root element" : "no root element");
		at++;
		const name = match(NAME) ?? fail("an element with no name");
		if (!ELEMENTS.has(name)) fail(`<${name}> is no plist element this test knows`);
		const attributes = new Map<string, string>();
		for (;;) {
			const spaced = skipWhitespace();
			if (text.startsWith("/>", at)) {
				at += 2;
				return { name, attributes, content: [], line };
			}
			if (text[at] === ">") {
				at++;
				break;
			}
			if (!spaced) fail(`an attribute of <${name}> not set off by whitespace`);
			const attribute = match(NAME) ?? fail(`text inside the tag <${name}>`);
			if (name !== "plist" || attribute !== "version") fail(`the attribute ${attribute} on <${name}>`);
			const value = match(/="1\.0"|='1\.0'/y) ?? fail(`<plist> of a version other than 1.0`);
			if (attributes.has(attribute)) fail(`the attribute ${attribute} twice`);
			attributes.set(attribute, value);
		}
		const content: Array<string | PlistElement> = [];
		for (;;) {
			if (text.startsWith("</", at)) {
				at += 2;
				if (match(NAME) !== name) fail(`<${name}> closed by another tag`);
				skipWhitespace();
				if (text[at] !== ">") fail(`text inside the closing tag of <${name}>`);
				at++;
				return { name, attributes, content, line };
			}
			if (text.startsWith("<!--", at)) {
				if (name === "key" || name === "string") fail(`a comment inside <${name}>`);
				comment();
			} else if (text.startsWith("<![CDATA[", at)) fail("a CDATA section");
			else if (text.startsWith("<?", at)) fail(`a processing instruction inside <${name}>`);
			else if (text[at] === "<") content.push(element());
			else if (at >= text.length) fail(`<${name}> with no closing tag`);
			else {
				let end = text.indexOf("<", at);
				if (end < 0) end = text.length;
				content.push(decode(text.slice(at, end)));
				at = end;
			}
		}
	};
	const decode = (raw: string): string => {
		checkCharacters(raw);
		return raw.replace(/&([^;&<]*);?/g, (whole, entity: string) => {
			if (!whole.endsWith(";")) fail("a `&` that starts no entity");
			const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
			if (entity in PREDEFINED) return PREDEFINED[entity];
			const reference = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/.exec(entity);
			if (!reference) fail(`an entity &${entity}; the plist does not define`);
			const point = reference[1] !== undefined ? Number.parseInt(reference[1], 16) : Number(reference[2]);
			if (point > 0x10ffff) fail(`a character reference past U+10FFFF`);
			const character = String.fromCodePoint(point);
			checkCharacters(character);
			return character;
		});
	};
	const root = element();
	misc(false);
	if (at < text.length) fail("content after the root element");

	/** The elements an element holds, which must be set off by nothing but whitespace (comments are dropped). */
	const children = (parent: PlistElement): PlistElement[] => {
		for (const item of parent.content) {
			if (typeof item === "string" && item.trim() !== "")
				fail(`text ${JSON.stringify(item.trim())} inside <${parent.name}>`);
		}
		return parent.content.filter((item): item is PlistElement => typeof item !== "string");
	};
	/** The text an element holds, which must hold no element. */
	const textOf = (parent: PlistElement): string => {
		const inside = parent.content.find((item): item is PlistElement => typeof item !== "string");
		if (inside) refuseAt(inside, `<${inside.name}> inside <${parent.name}>`);
		return parent.content.join("");
	};
	if (root.name !== "plist") refuseAt(root, `the root element is <${root.name}>, not <plist>`);
	const top = children(root);
	if (top.length !== 1 || top[0].name !== "dict") refuseAt(root, "<plist> holds other than one <dict>");
	const entries = children(top[0]);
	const entitlements = new Map<string, Entitlement>();
	for (let index = 0; index < entries.length; index += 2) {
		const keyElement = entries[index];
		const valueElement = entries[index + 1];
		if (keyElement.name !== "key") refuseAt(keyElement, `<${keyElement.name}> where <dict> holds a key`);
		const key = textOf(keyElement);
		if (valueElement === undefined) refuseAt(keyElement, `the key ${JSON.stringify(key)} with no value`);
		if (entitlements.has(key)) refuseAt(keyElement, `the key ${JSON.stringify(key)} twice`);
		let value: Entitlement;
		switch (valueElement.name) {
			case "true":
			case "false":
				if (children(valueElement).length > 0) {
					refuseAt(valueElement, `<${children(valueElement)[0].name}> inside <${valueElement.name}>`);
				}
				value = valueElement.name === "true";
				break;
			case "string":
				value = textOf(valueElement);
				break;
			case "array":
				value = children(valueElement).map(item =>
					item.name === "string" ? textOf(item) : refuseAt(item, `<${item.name}> inside <array>, not <string>`),
				);
				break;
			default:
				value = refuseAt(valueElement, `<${valueElement.name}> as the value of ${JSON.stringify(key)}`);
		}
		entitlements.set(key, value);
	}
	return entitlements;
}

/** A plist's bytes: `lines` written in the canonical head and dict, one per line. */
function plistOf(...lines: string[]): Uint8Array {
	return new TextEncoder().encode(
		[...PLIST_HEAD, '<plist version="1.0">', "<dict>", ...lines, "</dict>", "</plist>", ""].join("\n"),
	);
}

/** The checked-in plist's bytes. */
const CHECKED_IN = path.join(repoRoot, "scripts/macos-entitlements.plist");

/**
 * The entitlements a release binary is signed with, each granted: the JIT and its unsigned executable memory, Apple
 * Events for Xcode MCP automation, and libraries signed by others.
 */
const RELEASE_ENTITLEMENTS = [
	"com.apple.security.automation.apple-events",
	"com.apple.security.cs.allow-jit",
	"com.apple.security.cs.allow-unsigned-executable-memory",
	"com.apple.security.cs.disable-library-validation",
];

/** Each key of `entitlements` with its value, sorted by key: a set, so that a key added or lost shows. */
function granted(entitlements: Map<string, Entitlement>): Array<[string, Entitlement]> {
	return [...entitlements].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("macOS release binary entitlements", () => {
	const KEY = "com.apple.security.automation.apple-events";
	const KEY_LINE = `\t<key>${KEY}</key>`;

	it("grants exactly the release entitlements, Xcode MCP automation through Apple Events among them, in the canonical form", async () => {
		const bytes = await Bun.file(CHECKED_IN).bytes();

		expect(granted(readEntitlements(bytes))).toEqual(RELEASE_ENTITLEMENTS.map(key => [key, true]));
	});

	// Each plist is canonical, so it is read; its set of entitlements is not the release's.
	for (const [what, lines] of [
		[
			"a fifth entitlement, granted",
			[...RELEASE_ENTITLEMENTS, "com.apple.security.get-task-allow"].flatMap(key => [
				`\t<key>${key}</key>`,
				"\t<true/>",
			]),
		],
		["one of the four left out", RELEASE_ENTITLEMENTS.slice(1).flatMap(key => [`\t<key>${key}</key>`, "\t<true/>"])],
		[
			"one of the four set false",
			RELEASE_ENTITLEMENTS.flatMap(key => [`\t<key>${key}</key>`, key === KEY ? "\t<false/>" : "\t<true/>"]),
		],
		[
			"one of the four given a string",
			RELEASE_ENTITLEMENTS.flatMap(key => [
				`\t<key>${key}</key>`,
				key === KEY ? "\t<string>true</string>" : "\t<true/>",
			]),
		],
	] as const) {
		it(`finds a plist that grants other than the release entitlements: ${what}`, () => {
			const entitlements = granted(readEntitlements(plistOf(...lines)));

			expect(entitlements).not.toEqual(RELEASE_ENTITLEMENTS.map(key => [key, true]));
		});
	}

	it("reads each value the canonical form writes: true, false, a string, arrays of strings", () => {
		const plist = plistOf(
			KEY_LINE,
			"\t<false/>",
			"\t<key>a &amp; b</key>",
			"\t<string>x &lt;y&gt;</string>",
			"\t<key>none</key>",
			"\t<array/>",
			"\t<key>groups</key>",
			"\t<array>",
			"\t\t<string>one</string>",
			"\t\t<string>two</string>",
			"\t</array>",
		);

		expect([...readEntitlements(plist)]).toEqual([
			[KEY, false],
			["a & b", "x <y>"],
			["none", []],
			["groups", ["one", "two"]],
		]);
	});

	describe("refuses every plist but the canonical form", () => {
		/** The checked-in plist's text, edited. */
		const real = async (edit: (text: string) => string | Uint8Array) => {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(await Bun.file(CHECKED_IN).bytes());
			const edited = edit(text);
			return typeof edited === "string" ? new TextEncoder().encode(edited) : edited;
		};
		/** The text with each `—` written as windows-1252's byte for it, 0x97, which is no UTF-8. */
		const windows1252 = (text: string) => {
			const parts = text.split("—").map(part => new TextEncoder().encode(part));
			return Uint8Array.from(parts.flatMap((part, i) => (i === 0 ? [...part] : [0x97, ...part])));
		};
		/** A comment holding `—`, as the plist had before it was written in the canonical form. */
		const COMMENTED = (text: string) =>
			text.replace("<dict>\n", "<dict>\n\t<!-- the entitlements — see ci-macos-sign.sh -->\n");
		const LINES = [KEY_LINE, "\t<true/>"];
		const REFUSED: Array<[string, () => Promise<Uint8Array> | Uint8Array, string]> = [
			// Bytes that are no UTF-8: rcodesign 0.29.0 refuses each ("stream did not contain valid UTF-8").
			[
				"an invalid UTF-8 byte in a comment",
				() => real(t => windows1252(COMMENTED(t)).map(b => (b === 0x97 ? 0xff : b))),
				"no valid UTF-8",
			],
			[
				"windows-1252's byte for `—` in a comment, under a UTF-8 declaration",
				() => real(t => windows1252(COMMENTED(t))),
				"no valid UTF-8",
			],
			[
				"windows-1252's byte for `—` in a comment, under a windows-1252 declaration",
				() => real(t => windows1252(COMMENTED(t).replace('encoding="UTF-8"', 'encoding="windows-1252"'))),
				"no valid UTF-8",
			],
			// Shapes the parse refuses. rcodesign 0.29.0 refuses some and signs others, some of those with a key it reads
			// otherwise (a CDATA key as the empty key): the test does not follow it there.
			["text before the XML declaration", () => real(t => `entitlements\n${t}`), "text outside the root element"],
			["whitespace before the XML declaration", () => real(t => ` ${t}`), "a processing instruction"],
			[
				"a key with no value, `<key/>` at the end of the dict",
				() => plistOf(...LINES, "\t<key/>"),
				'the key "" with no value',
			],
			[
				"a key with no value between entries",
				() => plistOf(KEY_LINE, "\t<key>x</key>", "\t<true/>"),
				"<key> as the value of",
			],
			["text inside <true>", () => plistOf(KEY_LINE, "\t<true>no</true>"), `text "no" inside <true>`],
			["text between a dict's entries", () => plistOf("junk", ...LINES), `text "junk" inside <dict>`],
			["a key inside <true>", () => plistOf(`\t<true>${KEY_LINE.trim()}</true>`), "<true> where <dict> holds a key"],
			[
				"a key inside the value <true>",
				() => plistOf(KEY_LINE, `\t<true><key>x</key></true>`),
				"<key> inside <true>",
			],
			["a key inside <false>", () => plistOf(KEY_LINE, `\t<false><key>x</key></false>`), "<key> inside <false>"],
			["a <plist> inside <true>", () => plistOf(KEY_LINE, "\t<true><plist/></true>"), "<plist> inside <true>"],
			[
				"an element name with a namespace prefix",
				() => plistOf(KEY_LINE, "\t<x:true/>"),
				"<x:true> is no plist element",
			],
			["an element plist does not know", () => plistOf("\t<note/>", ...LINES), "<note> is no plist element"],
			[
				"a value this test does not know",
				() => plistOf(KEY_LINE, "\t<integer>1</integer>"),
				"<integer> is no plist element",
			],
			["a key in a CDATA section", () => plistOf(`\t<key><![CDATA[${KEY}]]></key>`, "\t<true/>"), "a CDATA section"],
			[
				"a CDATA section of whitespace between entries",
				() => plistOf("\t<![CDATA[ ]]>", ...LINES),
				"a CDATA section",
			],
			[
				"a comment at the start of a key",
				() => plistOf(`\t<key><!-- note -->${KEY}</key>`, "\t<true/>"),
				"a comment inside <key>",
			],
			[
				"a comment at the end of a key",
				() => plistOf(`\t<key>${KEY}<!-- note --></key>`, "\t<true/>"),
				"a comment inside <key>",
			],
			[
				"a processing instruction inside a key",
				() => plistOf(`\t<key>${KEY}<?note?></key>`, "\t<true/>"),
				"a processing instruction inside <key>",
			],
			["an element inside a key", () => plistOf(`\t<key><key/>${KEY}</key>`, "\t<true/>"), "<key> inside <key>"],
			[
				"an entity the plist does not define inside a key",
				() => plistOf(`\t<key>com.apple.&x;automation</key>`, "\t<true/>"),
				"an entity &x; the plist does not define",
			],
			[
				"an entity the plist does not define between entries",
				() => plistOf("\t&x;", ...LINES),
				"an entity &x; the plist does not define",
			],
			[
				"an entity the plist does not define inside <true>",
				() => plistOf(KEY_LINE, "\t<true>&x;</true>"),
				"an entity &x; the plist does not define",
			],
			[
				"a second element in <plist>",
				() => real(t => t.replace("</dict>\n</plist>", "</dict>\n<dict/>\n</plist>")),
				"<plist> holds other than one <dict>",
			],
			["a key twice", () => plistOf(...LINES, KEY_LINE, "\t<false/>"), "twice"],
			[
				"a document type with an internal subset",
				() => real(t => t.replace(/<!DOCTYPE[^>]*>/, "<!DOCTYPE plist [ ]>")),
				"an internal subset",
			],
			[
				"an XML declaration of another encoding, over bytes that are ASCII",
				() => real(t => t.replace('encoding="UTF-8"', 'encoding="windows-1252"')),
				"an XML declaration of encoding windows-1252",
			],
			// Shapes the parse reads but that are not the canonical form, which rcodesign 0.29.0 signs: the test holds
			// one form, so it refuses them too.
			["a comment between entries", () => real(COMMENTED), "not in the canonical form"],
			[
				"a key written with a character reference",
				() => plistOf("\t<key>com.apple.security.automation.apple&#45;events</key>", "\t<true/>"),
				"not in the canonical form",
			],
			[
				"whitespace and a comment inside <true>",
				() => plistOf(KEY_LINE, "\t<true> <!-- note --> </true>"),
				"not in the canonical form",
			],
			["<true></true> for <true/>", () => plistOf(KEY_LINE, "\t<true></true>"), "not in the canonical form"],
			["spaces for tabs", () => real(t => t.replaceAll("\t", "  ")), "not in the canonical form"],
			["no line feed at the end", () => real(t => t.trimEnd()), "not in the canonical form"],
			["a byte-order mark", () => real(t => `\uFEFF${t}`), "text outside the root element"],
			[
				"a lowercase encoding name",
				() => real(t => t.replace('encoding="UTF-8"', 'encoding="utf-8"')),
				"not in the canonical form",
			],
			["no document type", () => real(t => t.replace(/<!DOCTYPE[^>]*>\n/, "")), "not in the canonical form"],
			["no XML declaration", () => real(t => t.replace(/<\?xml[^>]*>\n/, "")), "not in the canonical form"],
		];
		for (const [name, plist, why] of REFUSED) {
			it(`refuses ${name}`, async () => {
				const bytes = await plist();
				expect(() => readEntitlements(bytes)).toThrow(why);
			});
		}
	});
});
