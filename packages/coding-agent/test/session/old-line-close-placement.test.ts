import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { transcript } from "./sql-session-lease-fixture";

const A = "01a1f000-0000-7000-8000-0000000000a1";
const B = "01a1f000-0000-7000-8000-0000000000b2";
const WORKER = "01a1f000-0000-7000-8000-0000000000c3";
const REFUSAL = "the probe backend refused ";
const BODY = "artifact launched by the probe";

class GateBackend implements SessionStorageBackend {
	readonly files = new Map<string, string>();
	readonly reached = Promise.withResolvers<void>();
	readonly release = Promise.withResolvers<void>();
	held: string | undefined;
	refused = new Set<string>();

	async init(): Promise<void> {}
	async loadIndex(): Promise<Iterable<SessionStorageIndexEntry>> {
		return Array.from(this.files, ([path, text]) => ({
			path,
			size: Buffer.byteLength(text),
			mtimeMs: Date.now(),
		}));
	}
	async readFull(file: string): Promise<{ text: string; title: undefined } | null> {
		const text = this.files.get(file);
		return text === undefined ? null : { text, title: undefined };
	}
	async readSlices(file: string, prefix: number, suffix: number): Promise<[string, string, undefined]> {
		const bytes = Buffer.from(this.files.get(file) ?? "");
		return [bytes.subarray(0, prefix).toString(), suffix > 0 ? bytes.subarray(-suffix).toString() : "", undefined];
	}
	async writeFull(file: string, content: string): Promise<void> {
		if (file === this.held) {
			this.reached.resolve();
			await this.release.promise;
		}
		if (this.refused.has(file)) throw new Error(REFUSAL + path.basename(file));
		this.files.set(file, content);
	}
	async append(file: string, line: string): Promise<void> {
		await this.writeFull(file, (this.files.get(file) ?? "") + line);
	}
	async updateSessionTitle(): Promise<void> {}
	async truncate(): Promise<void> {}
	async remove(files: readonly string[], prefix?: string): Promise<void> {
		for (const file of files) this.files.delete(file);
		if (prefix !== undefined) {
			for (const file of this.files.keys()) if (file.startsWith(prefix)) this.files.delete(file);
		}
	}
	async move(from: string, to: string): Promise<void> {
		const text = this.files.get(from);
		if (text !== undefined) this.files.set(to, text);
		this.files.delete(from);
	}
}

async function fixture(dir: string) {
	const a = path.join(dir, `2026-11-17T00-00-00-000Z_${A}.jsonl`);
	const b = path.join(dir, `2026-11-17T00-00-00-000Z_${B}.jsonl`);
	const artifact = path.join(a.slice(0, -".jsonl".length), "Worker.jsonl");
	const backend = new GateBackend();
	const store = new IndexedSessionStorage(backend);
	await store.initialize();
	await store.writeText(a, transcript(A, "A's turn"));
	await store.writeText(b, transcript(B, "B's turn"));
	return { a, b, artifact, store, backend };
}

async function open(file: string, dir: string, store: SessionStorage): Promise<SessionManager> {
	const manager = await SessionManager.open(file, undefined, store, {
		initialCwd: dir,
		suppressBreadcrumb: true,
	});
	assert.equal(manager.getSessionFile(), file);
	return manager;
}

for (const which of ["rejected path drain", "drop", "same-ID switch during close"] as const) {
	test(
		which,
		async () => {
			const dir = await mkdtemp(path.join(tmpdir(), "old-line-close-path-"));
			const { a: fixturePath, store, backend } = await fixture(dir);
			const a = which === "same-ID switch during close" ? path.join(dir, "current.jsonl") : fixturePath;
			const b = path.join(dir, "alternate.jsonl");
			if (which === "same-ID switch during close") {
				await store.writeText(a, transcript(A, "A in the original path"));
				await store.writeText(b, transcript(A, "A in an alternate path"));
			}
			const artifact = path.join(a.slice(0, -".jsonl".length), "Worker.jsonl");
			const owner = await open(a, dir, store);
			const finalDrainStarted = Promise.withResolvers<void>();
			const releaseFinalDrain = Promise.withResolvers<void>();
			const drain = store.drain.bind(store);
			let closingPathDrains = 0;
			const scoped: string[][] = [];
			const drainSessions = typeof store.drainSessions === "function" ? store.drainSessions.bind(store) : undefined;
			if (drainSessions) {
				store.drainSessions = files =>
					drainSessions(() => {
						const paths = [...files()];
						scoped.push(paths.map(file => path.basename(file)));
						return paths;
					});
			}
			let closing: Promise<void> | undefined;
			try {
				if (which === "drop") {
					await owner.dropSession(a);
					expect(owner.getSessionFile()).toBeUndefined();
				}
				backend.held = artifact;
				store.writeTextSync(artifact, transcript(WORKER, BODY));
				await backend.reached.promise;
				if (which !== "drop") {
					store.drain = async file => {
						if (file === a && ++closingPathDrains === 2) {
							if (which === "rejected path drain") throw new Error("final path drain refused");
							finalDrainStarted.resolve();
							await releaseFinalDrain.promise;
						}
						await drain(file);
					};
				}
				let committedAtClose = false;
				closing = owner.close().then(() => {
					committedAtClose = backend.files.get(artifact)?.includes(BODY) ?? false;
				});
				if (which === "same-ID switch during close") {
					await finalDrainStarted.promise;
					await owner.setSessionFile(b);
					expect(owner.getSessionFile()).toBe(b);
					// The switch leaves a tree whose filename holds no id, so the departure is recorded BY FILE: a
					// close that kept no record of it would scan the new file alone and leave the old worker behind
					// (same-id-switch-idless.test.ts). Before the drain member this list was empty here.
					expect(owner.getLeftSessions()).toEqual([{ file: a, id: A }]);
					releaseFinalDrain.resolve();
				}
				const returnedWhileHeld = await Promise.race([closing.then(() => true), Bun.sleep(250).then(() => false)]);
				backend.release.resolve();
				await closing;
				console.log(
					JSON.stringify({ scenario: which, closingPathDrains, scoped, returnedWhileHeld, committedAtClose }),
				);
				if (which === "rejected path drain") expect(closingPathDrains).toBe(2);
				expect(returnedWhileHeld).toBe(false);
				expect(committedAtClose).toBe(true);
			} finally {
				backend.release.resolve();
				releaseFinalDrain.resolve();
				await closing?.catch(() => undefined);
				await rm(dir, { recursive: true, force: true });
			}
		},
		5_000,
	);
}
