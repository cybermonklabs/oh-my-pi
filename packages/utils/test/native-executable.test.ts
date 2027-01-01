import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isNativeExecutable, isNativeExecutableSync } from "@oh-my-pi/pi-utils";

let tempDir: string;
beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-native-executable-"));
});
afterEach(() => fs.rm(tempDir, { recursive: true, force: true }));

it.each([
	{ kind: "ELF", bytes: [0x7f, 0x45, 0x4c, 0x46, 2, 1], native: true },
	{ kind: "PE", bytes: [0x4d, 0x5a, 0x90, 0x00], native: true },
	{ kind: "Mach-O 64-bit", bytes: [0xcf, 0xfa, 0xed, 0xfe], native: true },
	{ kind: "Mach-O universal", bytes: [0xca, 0xfe, 0xba, 0xbe], native: true },
	{ kind: "shell script", bytes: [...Buffer.from("#!/bin/sh\n")], native: false },
	{ kind: "file shorter than a magic", bytes: [0x7f, 0x45], native: false },
])("tells a $kind file by its first bytes (native: $native)", async ({ bytes, native }) => {
	const file = path.join(tempDir, "tool");
	await fs.writeFile(file, new Uint8Array(bytes));
	expect(isNativeExecutableSync(file)).toBe(native);
	expect(await isNativeExecutable(file)).toBe(native);
});

it("does not count a file it cannot read as native", async () => {
	const missing = path.join(tempDir, "missing");
	expect(isNativeExecutableSync(missing)).toBe(false);
	expect(await isNativeExecutable(missing)).toBe(false);
});

it("does not count a directory as native", async () => {
	expect(isNativeExecutableSync(tempDir)).toBe(false);
	expect(await isNativeExecutable(tempDir)).toBe(false);
});

it.skipIf(process.platform === "win32")(
	"does not open a named pipe, which blocks until a writer comes",
	async () => {
		const fifo = path.join(tempDir, "tsc");
		expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
		// A child runs the checks: an open that blocks would hold this process past any test timeout.
		const source = path.join(import.meta.dir, "..", "src", "executable.ts");
		const script = `const { isNativeExecutable, isNativeExecutableSync } = await import(${JSON.stringify(source)});
console.log(isNativeExecutableSync(${JSON.stringify(fifo)}), await isNativeExecutable(${JSON.stringify(fifo)}));`;
		const child = Bun.spawnSync([process.execPath, "-e", script], { stderr: "pipe", timeout: 15_000 });
		expect({ timedOut: child.exitedDueToTimeout ?? false, stdout: child.stdout.toString().trim() }).toEqual({
			timedOut: false,
			stdout: "false false",
		});
	},
	30_000,
);
