import { expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import {
	awaitSessionArtifactsCopied,
	pendingArtifactCopyInto,
} from "@oh-my-pi/pi-coding-agent/session/artifact-copies";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

it("a second process refuses a partial destination while a copy is pending", async () => {
	using dir = TempDir.createSync("@omp-cross-process-copy-");
	const source = dir.join("source.jsonl");
	const destination = dir.join("destination.jsonl");
	await Bun.write(dir.join("source", "worker.md"), "source output");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const cp = fs.promises.cp;
	const spy = vi.spyOn(fs.promises, "cp").mockImplementation(async (...args) => {
		entered.resolve();
		await release.promise;
		return cp(...args);
	});
	const childPath = dir.join("child.ts");
	await Bun.write(
		childPath,
		`import { awaitSessionArtifactsCopied } from ${JSON.stringify(new URL("../../src/session/artifact-copies.ts", import.meta.url).href)};
try {
	await awaitSessionArtifactsCopied(process.argv[2]);
	console.log(JSON.stringify({ refused: false, filePresent: await Bun.file(process.argv[3]).exists() }));
} catch (error) {
	console.log(JSON.stringify({ refused: error.name === "SessionArtifactsPendingError", filePresent: await Bun.file(process.argv[3]).exists() }));
}`,
	);
	const copied = copySessionArtifacts(source, destination, new FileSessionStorage());
	try {
		await entered.promise;
		expect(pendingArtifactCopyInto(destination)).toBeDefined();
		const child = Bun.spawnSync([process.execPath, childPath, destination, dir.join("destination", "worker.md")], {
			timeout: 5_000,
		});
		expect(child.exitCode, child.stderr.toString()).toBe(0);
		expect(JSON.parse(child.stdout.toString())).toEqual({ refused: true, filePresent: false });
	} finally {
		release.resolve();
		await copied;
		spy.mockRestore();
	}
	expect(await Bun.file(dir.join("destination", "worker.md")).text()).toBe("source output");
});

it("recovers staged artifacts after their copier dies", async () => {
	using dir = TempDir.createSync("@omp-killed-artifact-copy-");
	const source = dir.join("source.jsonl");
	const destination = dir.join("destination.jsonl");
	const payload = dir.join("destination", "worker.md");
	await Bun.write(dir.join("source", "worker.md"), "source output");
	const moduleUrl = (name: string) => JSON.stringify(new URL(`../../src/session/${name}.ts`, import.meta.url).href);
	const copier = dir.join("copier.ts");
	await Bun.write(
		copier,
		`import * as fs from "node:fs";
import { copySessionArtifacts } from ${moduleUrl("session-manager")};
import { FileSessionStorage } from ${moduleUrl("session-storage")};
const cp = fs.promises.cp;
fs.promises.cp = async (...args) => {
	await cp(...args);
	console.log("staged");
	await new Response(Bun.stdin.stream()).arrayBuffer();
};
await copySessionArtifacts(process.argv[2], process.argv[3], new FileSessionStorage());`,
	);
	const child = Bun.spawn([process.execPath, copier, source, destination], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	try {
		const output = child.stdout.getReader();
		try {
			expect(new TextDecoder().decode((await output.read()).value)).toBe("staged\n");
		} finally {
			output.releaseLock();
		}
		expect(await Bun.file(payload).exists()).toBe(false);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
	}
	await awaitSessionArtifactsCopied(destination);
	expect(await Bun.file(payload).text()).toBe("source output");
});
