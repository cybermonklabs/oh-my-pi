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
 * values, as Python's plistlib reads them. scripts/ci-macos-sign.sh signs with rcodesign 0.29.0, which reads the
 * plist with the Rust `plist` crate (`plist::Value::from_reader_xml`, plist 1.7.0); plistlib agrees with it on what
 * this test needs: text other than whitespace outside the elements (before the XML declaration too) is refused, a
 * comment holds no entry, and a key's character references are decoded. They part on whitespace before the
 * declaration, which rcodesign skips and plistlib refuses, so this test may refuse a plist the signer takes, never
 * the reverse. A value other than a boolean throws, so an entry of a shape this test does not know fails it. With
 * no python3 on PATH it throws: the test fails, it never skips.
 */
function readEntitlements(plist: string): Map<string, boolean> {
	const python = Bun.which("python3");
	if (python === null) throw new Error("entitlements: no python3 on PATH, so plistlib cannot read the plist");
	const read = Bun.spawnSync([python, "-I", "-c", PLISTLIB_READ], {
		stdin: Buffer.from(plist),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (read.exitCode !== 0) {
		throw new Error(`entitlements: plistlib refuses the plist: ${read.stderr.toString().trim()}`);
	}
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

/** plistlib's reading of the XML plist on stdin, as JSON; a value JSON has no form for is written as its repr. */
const PLISTLIB_READ =
	"import json, plistlib, sys; json.dump(plistlib.load(sys.stdin.buffer, fmt=plistlib.FMT_XML), sys.stdout, default=repr)";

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

		it("refuses text before the XML declaration: rcodesign (plist::Value::from_reader_xml) refuses it; plistlib agrees", () => {
			const plist = `entitlements\n${plistOf(`<key>${KEY}</key>`, "<true/>")}`;

			expect(() => readEntitlements(plist)).toThrow("plistlib refuses");
		});

		it("reads a key written with a character reference as that key: rcodesign decodes it; plistlib agrees", () => {
			const plist = plistOf("<key>com.apple.security.automation.apple&#45;events</key>", "<true/>");

			expect([...readEntitlements(plist)]).toEqual([[KEY, true]]);
		});

		it("reads <false/> as false: rcodesign reads it so; plistlib agrees", () => {
			expect([...readEntitlements(plistOf(`<key>${KEY}</key>`, "<false/>"))]).toEqual([[KEY, false]]);
		});

		it("reads no entry inside a comment: rcodesign skips comments; plistlib agrees", () => {
			expect([...readEntitlements(plistOf("<!--", `<key>${KEY}</key>`, "<true/>", "-->"))]).toEqual([]);
		});

		it("refuses an entry that is no boolean, which rcodesign signs as it reads it: this test knows only booleans", () => {
			const plist = plistOf(`<key>${KEY}</key>`, "<true/>", "<key>groups</key>", "<array/>");

			expect(() => readEntitlements(plist)).toThrow("groups holds [], no boolean");
		});
	});
});
