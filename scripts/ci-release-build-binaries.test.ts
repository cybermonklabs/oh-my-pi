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
/**
 * The entitlements the signer reads from an XML property list: the keys of the top-level dict and their boolean
 * values. scripts/ci-macos-sign.sh signs with rcodesign 0.29.0, which reads the plist with the Rust `plist` crate
 * (`plist::Value::from_reader_xml`, plist 1.7.0). Python's plistlib decodes the values, but it reads on through
 * shapes that rcodesign refuses or reads otherwise, so a strict pass with expat (the XML parser plistlib itself
 * uses) runs first and refuses them; see READ_AS_THE_SIGNER. The rows of "read as the signer reads them" came from
 * rcodesign 0.29.0 itself: it signed a Mach-O binary with each row's plist, and `rcodesign print-signature-info`
 * read back the entitlements it embedded; each row's name says what it did. Known plists this reader refuses while
 * rcodesign 0.29.0 signs them with every entitlement: whitespace before the XML declaration (expat refuses it), a
 * CDATA section of whitespace between entries, a comment at the start or end of a key, a `<plist>` inside `<true>`,
 * and an element name with a namespace prefix. A value other than a boolean throws, so an entry of a shape this test
 * does not know fails it. With no python3 on PATH it throws: the test fails, it never skips.
 */
function readEntitlements(plist: string): Map<string, boolean> {
	const python = Bun.which("python3");
	if (python === null) throw new Error("entitlements: no python3 on PATH, so plistlib cannot read the plist");
	const read = Bun.spawnSync([python, "-I", "-c", READ_AS_THE_SIGNER], {
		stdin: Buffer.from(plist),
		stdout: "pipe",
		stderr: "pipe",
	});
	const why = read.stderr.toString().trim();
	if (read.exitCode === 3) throw new Error(`entitlements: the plist is no well-formed XML: ${why}`);
	if (read.exitCode === 4) throw new Error(`entitlements: rcodesign 0.29.0 refuses or misreads the plist: ${why}`);
	if (read.exitCode === 5) throw new Error(`entitlements: plistlib refuses the plist: ${why}`);
	if (read.exitCode !== 0) throw new Error(`entitlements: the reader exited ${read.exitCode}: ${why}`);
	const dict: unknown = JSON.parse(read.stdout.toString());
	if (typeof dict !== "object" || dict === null || Array.isArray(dict)) {
		throw new Error(`entitlements: the plist's top level is no dict: ${read.stdout.toString()}`);
	}
	const entitlements = new Map<string, boolean>();
	for (const [key, value] of Object.entries(dict)) {
		if (typeof value !== "boolean") {
			throw new Error(`entitlements: ${key} holds ${JSON.stringify(value)}, no boolean`);
		}
		entitlements.set(key, value);
	}
	return entitlements;
}

/**
 * A Python program that reads the XML plist on stdin. First a strict pass with expat refuses, exiting 4 with the
 * reason on stderr, each shape that rcodesign 0.29.0 refuses or reads otherwise while plistlib reads on:
 * - a CDATA section: rcodesign skips it, so a key written in one reads as the empty key;
 * - text other than whitespace outside the elements whose text is their value (key, string, data, date, integer,
 *   real): rcodesign refuses it, plistlib skips it (`<true>no</true>`, text between a dict's entries);
 * - an element plist does not know: rcodesign refuses it, plistlib skips it;
 * - a comment, a processing instruction or an element inside such an element's text: rcodesign refuses an element
 *   there and text after a comment or a processing instruction, plistlib joins the text around it;
 * - an element inside `<true>` or `<false>`: rcodesign refuses it, plistlib reads a key there as the entry's key
 *   (`<true><key>...</key></true>` reads as that key, true);
 * - an entity reference the plist does not define (`&x;`): rcodesign refuses it, while expat skips it (the DOCTYPE
 *   names an external DTD, which it does not read) and plistlib joins the text on either side of it;
 * - a `<plist>` that does not hold exactly one element: rcodesign refuses a second, plistlib reads the last.
 * XML that is not well-formed exits 3. Then plistlib (FMT_XML) decodes the plist, exiting 5 when it refuses it, and
 * the program writes the value as JSON (a value JSON has no form for is written as its repr).
 */
const READ_AS_THE_SIGNER = `
import json, plistlib, sys
from xml.parsers import expat

TEXT_VALUES = {"key", "string", "data", "date", "integer", "real"}
EMPTY_VALUES = {"true", "false"}
ELEMENTS = TEXT_VALUES | EMPTY_VALUES | {"plist", "dict", "array"}
raw = sys.stdin.buffer.read()
parser = expat.ParserCreate()
parser.buffer_text = True
open_elements = []  # [name, child elements so far], innermost last

class Refused(Exception):
    pass

def refuse(why):
    raise Refused(f"{why} (line {parser.CurrentLineNumber})")

def in_text_value():
    return bool(open_elements) and open_elements[-1][0] in TEXT_VALUES

def start(name, attributes):
    if name not in ELEMENTS:
        refuse(f"<{name}> is no plist element")
    if open_elements and open_elements[-1][0] in TEXT_VALUES | EMPTY_VALUES:
        refuse(f"<{name}> inside <{open_elements[-1][0]}>")
    if open_elements:
        open_elements[-1][1] += 1
    open_elements.append([name, 0])

def end(name):
    name, children = open_elements.pop()
    if name == "plist" and children != 1:
        refuse(f"<plist> holds {children} elements, not one")

def text(data):
    if open_elements and not in_text_value() and data.strip():
        refuse(f"text {data.strip()!r} inside <{open_elements[-1][0]}>")

def inside_text_value(what):
    def handler(*_):
        if in_text_value():
            refuse(f"{what} inside <{open_elements[-1][0]}>")
    return handler

def cdata():
    refuse("a CDATA section")

def skipped_entity(name, is_parameter_entity):
    refuse(f"an entity &{name}; the plist does not define")

parser.StartElementHandler = start
parser.EndElementHandler = end
parser.CharacterDataHandler = text
parser.CommentHandler = inside_text_value("a comment")
parser.ProcessingInstructionHandler = inside_text_value("a processing instruction")
parser.StartCdataSectionHandler = cdata
parser.SkippedEntityHandler = skipped_entity
try:
    parser.Parse(raw, True)
except expat.ExpatError as error:
    sys.stderr.write(str(error))
    sys.exit(3)
except Refused as why:
    sys.stderr.write(str(why))
    sys.exit(4)
try:
    value = plistlib.loads(raw, fmt=plistlib.FMT_XML)
except Exception as error:
    sys.stderr.write(repr(error))
    sys.exit(5)
json.dump(value, sys.stdout, default=repr)
`;

/** An XML property list whose top-level dict holds `lines`. */
function plistOf(...lines: string[]): string {
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		...lines,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

describe("macOS release binary entitlements", () => {
	it("allows Xcode MCP automation through Apple Events", async () => {
		const entitlements = readEntitlements(
			await Bun.file(path.join(repoRoot, "scripts/macos-entitlements.plist")).text(),
		);

		expect(entitlements.get("com.apple.security.automation.apple-events")).toBe(true);
	});

	describe("read as the signer reads them", () => {
		const KEY = "com.apple.security.automation.apple-events";
		const LINE = `<key>${KEY}</key>`;

		it("refuses text before the XML declaration: rcodesign 0.29.0 refuses it", () => {
			const plist = `entitlements\n${plistOf(LINE, "<true/>")}`;

			expect(() => readEntitlements(plist)).toThrow("the plist is no well-formed XML");
		});

		it("reads a key written with a character reference as that key: rcodesign 0.29.0 decodes it", () => {
			const plist = plistOf("<key>com.apple.security.automation.apple&#45;events</key>", "<true/>");

			expect([...readEntitlements(plist)]).toEqual([[KEY, true]]);
		});

		it("reads <false/> as false: rcodesign 0.29.0 reads it so", () => {
			expect([...readEntitlements(plistOf(LINE, "<false/>"))]).toEqual([[KEY, false]]);
		});

		it("reads no entry inside a comment: rcodesign 0.29.0 skips comments", () => {
			expect([...readEntitlements(plistOf("<!--", LINE, "<true/>", "-->"))]).toEqual([]);
		});

		it("reads whitespace and a comment inside <true> as true: rcodesign 0.29.0 skips them", () => {
			expect([...readEntitlements(plistOf(LINE, "<true> \u00a0 <!-- note --> </true>"))]).toEqual([[KEY, true]]);
		});

		it("refuses an entry that is no boolean, which rcodesign 0.29.0 signs as it reads it: this test knows only booleans", () => {
			const plist = plistOf(LINE, "<true/>", "<key>groups</key>", "<array/>");

			expect(() => readEntitlements(plist)).toThrow("groups holds [], no boolean");
		});

		// Each plist here passed plistlib alone; what rcodesign 0.29.0 did with it is in its name.
		const REFUSED: Array<[string, string, string]> = [
			[
				"a key in a CDATA section: rcodesign 0.29.0 signs it as the empty key, without the entitlement",
				plistOf(`<key><![CDATA[${KEY}]]></key>`, "<true/>"),
				"a CDATA section",
			],
			[
				"a key split by a CDATA section: rcodesign 0.29.0 signs it as `com.apple.security.automation.`",
				plistOf("<key>com.apple.security.automation.<![CDATA[apple-events]]></key>", "<true/>"),
				"a CDATA section",
			],
			[
				"text inside <true>: rcodesign 0.29.0 refuses it",
				plistOf(LINE, "<true>no</true>"),
				"text 'no' inside <true>",
			],
			[
				"text between a dict's entries: rcodesign 0.29.0 refuses it",
				plistOf("junk", LINE, "<true/>"),
				"text 'junk' inside <dict>",
			],
			[
				"a second element in <plist>: rcodesign 0.29.0 refuses it",
				plistOf(LINE, "<false/>").replace("</dict>\n</plist>", `</dict>\n<dict>${LINE}<true/></dict>\n</plist>`),
				"<plist> holds 2 elements, not one",
			],
			[
				"an element plist does not know: rcodesign 0.29.0 refuses it",
				plistOf("<note/>", LINE, "<true/>"),
				"<note> is no plist element",
			],
			[
				"a key split by a comment: rcodesign 0.29.0 refuses the text after it",
				plistOf("<key>com.apple.security.automation.<!-- note -->apple-events</key>", "<true/>"),
				"a comment inside <key>",
			],
			[
				"a key split by a processing instruction: rcodesign 0.29.0 refuses the text after it",
				plistOf("<key>com.apple.security.automation.<?note?>apple-events</key>", "<true/>"),
				"a processing instruction inside <key>",
			],
			[
				"an element inside a key: rcodesign 0.29.0 refuses it",
				plistOf(`<key><key/>${KEY}</key>`, "<true/>"),
				"<key> inside <key>",
			],
			[
				"a key inside <true>, which plistlib reads as the entry's key: rcodesign 0.29.0 refuses it",
				plistOf(`<true>${LINE}</true>`),
				"<key> inside <true>",
			],
			[
				"a key inside <false>, which plistlib reads as the entry's key: rcodesign 0.29.0 refuses it",
				plistOf(`<false>${LINE}</false>`),
				"<key> inside <false>",
			],
			[
				"an entity the plist does not define inside a key, which plistlib skips: rcodesign 0.29.0 refuses it",
				plistOf("<key>com.apple.security.automation.&x;apple-events</key>", "<true/>"),
				"an entity &x; the plist does not define",
			],
			[
				"an entity the plist does not define between a dict's entries: rcodesign 0.29.0 refuses it",
				plistOf("&x;", LINE, "<true/>"),
				"an entity &x; the plist does not define",
			],
			[
				"an entity the plist does not define inside <true>: rcodesign 0.29.0 refuses it",
				plistOf(LINE, "<true>&x;</true>"),
				"an entity &x; the plist does not define",
			],
		];
		for (const [name, plist, why] of REFUSED) {
			it(`refuses ${name}`, () => {
				expect(() => readEntitlements(plist)).toThrow(`rcodesign 0.29.0 refuses or misreads the plist: ${why}`);
			});
		}
	});
});
