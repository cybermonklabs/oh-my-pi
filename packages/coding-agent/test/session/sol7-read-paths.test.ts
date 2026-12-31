import { expect, it } from "bun:test";
import * as path from "node:path";
import * as fs from "node:fs";
import { RedisClient } from "bun";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	loadSessionFile,
	loadEntriesFromFileStream,
	snapshotFingerprint,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	storedSessionId,
	SessionReadConflictError,
	type SessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { overlayTitleSlotContent } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { collectThreads } from "@oh-my-pi/pi-coding-agent/memories/index";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useAgentDir } from "../helpers/settings-test-state";
import { openLeaseDb } from "./sql-session-lease-fixture";
const X = "06a6fb00-6666-7000-8000-000000000006",
	Y = "07b7fc00-7777-7000-8000-000000000007",
	Z = "08c8fd00-8888-7000-8000-000000000008";
const A = { title: "before é漢😀", source: "user", updatedAt: "2026-12-06T00:00:00.000Z" } as const;
const B = { title: "after 😀漢é".repeat(30), source: "user", updatedAt: "2026-12-06T00:00:01.000Z" } as const;
const header = (id: string, pad = "") =>
	JSON.stringify({ type: "session", version: 3, id, cwd: "/", timestamp: "2026-12-06T00:00:00.000Z", pad }) + "\n";
const turn =
	JSON.stringify({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: "2026-12-06T00:00:01.000Z",
		message: { role: "user", content: "hello", timestamp: 1 },
	}) + "\n";
function titleAt(size: number) {
	const base = JSON.stringify({ type: "title", v: 1, title: "stored", updatedAt: "t0", pad: "" }) + "\n";
	return (
		JSON.stringify({
			type: "title",
			v: 1,
			title: "stored",
			updatedAt: "t0",
			pad: " ".repeat(size - Buffer.byteLength(base)),
		}) + "\n"
	);
}
const configs = [
	["sqlite", "sqlite"],
	["postgres", process.env.OMP_TEST_SQL_POSTGRES_URL],
	["postgres C", process.env.OMP_TEST_SQL_POSTGRES_C_URL],
	["mysql", process.env.OMP_TEST_SQL_MYSQL_URL],
	["redis", process.env.OMP_TEST_REDIS_URL],
] as const;
async function open(scope: AsyncDisposableStack, kind: string, url: string) {
	const tmp = scope.adopt(TempDir.createSync("@sol7-paths-"), t => t.remove());
	useAgentDir(scope, tmp.join("agent"));
	const dir = tmp.join("sessions");
	fs.mkdirSync(dir, { recursive: true });
	let writer: SessionStorage, reader: SessionStorage, raw: (p: string) => Promise<string | undefined>;
	if (kind === "redis") {
		const prefix = "sol7:" + crypto.randomUUID() + ":",
			c1 = new RedisClient(url),
			c2 = new RedisClient(url);
		scope.defer(async () => {
			try {
				const ks = (await c1.send("KEYS", [prefix + "*"])) as string[];
				if (ks.length) await c1.send("DEL", ks);
			} finally {
				c1.close();
				c2.close();
			}
		});
		writer = await RedisSessionStorage.create({ client: c1, prefix });
		reader = await RedisSessionStorage.create({ client: c2, prefix });
		raw = async p => (await c1.get(prefix + "file:" + p)) ?? undefined;
	} else {
		const db = scope.use(
			await openLeaseDb(kind === "postgres C" ? "postgres" : (kind as "sqlite" | "mysql" | "postgres"), url),
		);
		writer = await db.open({ claims: false });
		reader = await db.open({ claims: false });
		raw = async p => (await db.row(p))?.content;
	}
	return { writer, reader, raw, dir, file: path.join(dir, "current.jsonl") };
}
function proxied(storage: SessionStorage, special: Record<string, unknown>): SessionStorage {
	return new Proxy(storage, {
		get(t, k) {
			if (typeof k === "string" && k in special) return special[k];
			const v = Reflect.get(t, k, t);
			return typeof v === "function" ? v.bind(t) : v;
		},
	});
}
for (const [kind, url] of configs) {
	it.skipIf(!url)(
		`SOL7 DISPLAY ${kind}: two stores keep display full, sliced, streamed, and offset bytes at the slot boundary`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { writer, reader, file, raw } = await open(scope, kind, url!);
			let reads = 0;
			// Redis reads a transcript whole only.
			const chunked = reader.readChunks !== undefined;
			for (const size of [70, 255, 256, 257, 787]) {
				const physical = titleAt(size) + header(X) + turn;
				await writer.writeText(file, physical);
				await reader.refresh?.();
				await writer.updateSessionTitle(file, B);
				const expected = Buffer.from(overlayTitleSlotContent(physical, B));
				expect(await reader.readText(file)).toBe(expected.toString());
				reads++;
				for (const n of [0, 1, 254, 255, 256, 257, expected.length, expected.length + 1]) {
					const [head, tail] = await reader.readTextSlices(file, n, 23, true);
					expect(head).toBe(expected.subarray(0, n).toString());
					expect(tail).toBe(Buffer.from(physical).subarray(-23).toString());
					reads++;
					expect(await reader.readTextFrom!(file, n, 31)).toEqual({
						text: expected.subarray(n, n + 31).toString(),
						size: expected.length,
					});
					reads++;
					if (!chunked) continue;
					expect(Buffer.concat(await Array.fromAsync(reader.readChunks!(file, n))).toString()).toBe(
						expected.subarray(n).toString(),
					);
					reads++;
				}
				expect(await raw(file)).toBe(physical);
			}
			console.log("SOL7_DISPLAY", JSON.stringify({ kind, reads }));
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL7 SNAPSHOT ${kind}: full and streamed loads keep the title read with physical header bytes`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { writer, reader, file } = await open(scope, kind, url!);
			const physical = titleAt(70) + header(X) + turn;
			await writer.writeText(file, physical);
			await reader.refresh?.();
			const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
			const results = [];
			for (const mode of reader.readChunks ? (["full", "stream"] as const) : (["full"] as const)) {
				await writer.updateSessionTitle(file, A);
				let fired = false;
				const wrapped = proxied(
					reader,
					mode === "full"
						? {
								readText: async (...args: unknown[]) => {
									const result = await Reflect.apply(reader.readText, reader, args);
									if (!fired) {
										fired = true;
										await writer.updateSessionTitle(file, B);
									}
									return result;
								},
							}
						: {
								readChunks: async function* (...args: unknown[]) {
									for await (const chunk of Reflect.apply(reader.readChunks!, reader, args)) {
										if (!fired) {
											fired = true;
											await writer.updateSessionTitle(file, B);
										}
										yield chunk;
									}
								},
							},
				);
				try {
					const loaded =
						mode === "full"
							? await loadSessionFile(file, wrapped, { digest: true })
							: await loadEntriesFromFileStream(file, { storage: wrapped, digest: true });
					const result = {
						mode,
						fired,
						id: loaded.entries[0]?.id,
						title: loaded.titleSlot?.title,
						size: loaded.sourceSize,
						fingerprint: loaded.sourceFingerprint,
					};
					results.push(result);
					expect(result).toEqual({
						mode,
						fired: true,
						id: X,
						title: A.title,
						size: Buffer.byteLength(physical),
						fingerprint: snapshotFingerprint(sha256(physical), sha256(overlayTitleSlotContent(physical, A))),
					});
				} catch (e) {
					if (mode === "stream" && e instanceof SessionReadConflictError) {
						results.push({ mode, fired, conflict: true });
						expect(fired).toBe(true);
					} else {
						console.log("SOL7_SNAPSHOT", JSON.stringify({ kind, results }));
						throw e;
					}
				}
			}
			console.log("SOL7_SNAPSHOT", JSON.stringify({ kind, results }));
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL7 HIDDEN-HEADER ${kind}: fail-closed adoption detects a changed physical header hidden by the same display slot`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { writer, reader, file, raw, dir } = await open(scope, kind, url!);
			const title = titleAt(70);
			const padding = 256 - Buffer.byteLength(title + header(X));
			expect(padding).toBeGreaterThanOrEqual(0);
			const before = title + header(X, "p".repeat(padding)) + header(Z) + turn;
			const after = title + header(Y, "p".repeat(padding)) + header(Z) + turn;
			await writer.writeText(file, before);
			await reader.refresh?.();
			const shown = await reader.readText(file);
			// The write of Y races the open's read of the stored header, which the same-size title slot hides from the
			// reader's view. SQL: the open's preliminary probe reads the stored text (`readText`), and Y lands after that
			// read, so the open must find its preloaded snapshot stale and adopt what storage now holds. Redis: the open
			// takes no probe; its one read is the refreshing read it adopts (`readTextRefreshing`), and Y lands as that
			// read starts, so the open must take Y's bytes from the store, not the reader's view, which still holds X's
			// row of the same size from the refresh above. Only a reader that has that read gets it.
			let fired = false;
			const refreshing = reader.readTextRefreshing;
			const wrapped = proxied(reader, {
				readText: async (...args: unknown[]) => {
					const result = await Reflect.apply(reader.readText, reader, args);
					if (!fired) {
						fired = true;
						await writer.writeText(file, after);
					}
					return result;
				},
				...(refreshing && {
					readTextRefreshing: async (...args: unknown[]) => {
						if (!fired) {
							fired = true;
							await writer.writeText(file, after);
						}
						return await Reflect.apply(refreshing, reader, args);
					},
				}),
			});
			const manager = await SessionManager.open(file, dir, wrapped, {
				throwIfMissing: true,
				suppressBreadcrumb: true,
			});
			let actual;
			try {
				actual = {
					kind,
					fired,
					opened: manager.getSessionId(),
					physical: storedSessionId((await raw(file))!),
					sameDisplay: shown === (await reader.readText(file)),
				};
			} finally {
				await manager.close();
			}
			console.log("SOL7_HIDDEN_HEADER", JSON.stringify(actual));
			expect(actual).toEqual({ kind, fired: true, opened: Y, physical: Y, sameDisplay: true });
		},
		60000,
	);
	it.skipIf(!url)(
		`SOL7 MEMORY-ID ${kind}: memory thread enumeration does not substitute a later display header for the physical id`,
		async () => {
			await using scope = new AsyncDisposableStack();
			const { writer, reader, file, dir } = await open(scope, kind, url!);
			const title = titleAt(70),
				pad = 256 - Buffer.byteLength(title + header(Y));
			const physical = title + header(Y, "p".repeat(pad)) + header(X) + turn;
			await writer.writeText(file, physical);
			await reader.refresh?.();
			const session = {
				sessionManager: { getSessionDir: () => dir, getStorage: () => reader },
			} as unknown as AgentSession;
			const threads = await collectThreads(session);
			console.log(
				"SOL7_MEMORY",
				JSON.stringify({ kind, physical: storedSessionId(physical), ids: threads.map(t => t.id) }),
			);
			expect(threads.map(t => t.id)).toEqual([Y]);
		},
		60000,
	);
}
