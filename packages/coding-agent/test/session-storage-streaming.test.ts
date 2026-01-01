import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

type WriteCallback = (error: NodeJS.ErrnoException | null, written?: number) => void;

describe("FileSessionStorage streamed rewrite durability", () => {
	it("preserves the saved transcript when a pending write later fails with ENOSPC", async () => {
		using tempDir = TempDir.createSync("omp-streamed-rewrite-");
		const sessionPath = path.join(tempDir.path(), "session.jsonl");
		const storage = new FileSessionStorage();
		const saved = '{"type":"session","id":"saved"}\n{"type":"message","text":"durable history"}\n';
		storage.writeTextSync(sessionPath, saved);
		const diskFull = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
		const writeStarted = Promise.withResolvers<void>();
		const completeWrite = Promise.withResolvers<void>();
		// The rewrite stages its body in a `.tmp` sibling and writes it in chunks through `fs.write`: the first chunk's
		// write stays pending until the test fails it.
		const staged = new Set<number>();
		const open = fs.promises.open.bind(fs.promises);
		vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await open(file, flags, mode);
			const name = file.toString();
			if (path.dirname(name) === tempDir.path() && name.endsWith(".tmp")) staged.add(handle.fd);
			return handle;
		});
		const write = fs.write;
		vi.spyOn(fs, "write").mockImplementation(((fd: number, ...rest: unknown[]) => {
			if (!staged.delete(fd)) return Reflect.apply(write, fs, [fd, ...rest]);
			// `fs.write` takes its completion callback last.
			const done = rest.at(-1) as WriteCallback;
			writeStarted.resolve();
			completeWrite.promise.then(
				() => done(null, 0),
				error => done(error),
			);
		}) as typeof fs.write);

		const rewrite = storage.writeLinesAtomic(sessionPath, [
			'{"type":"session","id":"replacement"}\n',
			'{"type":"message","text":"not durably saved"}\n',
		]);
		const outcome = rewrite.then(
			() => null,
			error => error,
		);
		await writeStarted.promise;
		completeWrite.reject(diskFull);
		const error = await outcome;

		expect(await Bun.file(sessionPath).text()).toBe(saved);
		expect(error).toMatchObject({ code: "ENOSPC" });
		expect(fs.readdirSync(tempDir.path()).filter(name => name.endsWith(".tmp"))).toEqual([]);
	});
});
