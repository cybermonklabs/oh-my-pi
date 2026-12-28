import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildStage1RolloutItems } from "@oh-my-pi/pi-coding-agent/memories";
import { CURRENT_SESSION_VERSION, type FileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { readRestoreTranscripts } from "@oh-my-pi/pi-coding-agent/task/restore-transcripts";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LEASE_BACKENDS, openLeaseDb } from "./sql-session-lease-fixture";

const AT = "2026-01-01T00:00:00.000Z";
const SESSION_ID = "01a1f900-0000-7000-8000-0000000000c0";
const RAW = "disputed inline literal";
const PATCHED = "disputed patch literal";
const VISIBLE = "ordinary visible prompt";
const TARGET = "withheld-target";
const CONFLICT = "conflict-marker";

function user(id: string, parentId: string | null, content: string): FileEntry {
	return { type: "message", id, parentId, timestamp: AT, message: { role: "user", content, timestamp: 1 } };
}

function assistant(id: string, parentId: string | null, overrides: Partial<AssistantMessage> = {}): FileEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: AT,
		message: {
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			content: [{ type: "text", text: RAW }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 2,
			...overrides,
		},
	};
}

function record(id: string, parentId: string | null, customType: string, data: unknown): FileEntry {
	return { type: "custom", id, parentId, timestamp: AT, customType, data };
}

function conflict(parentId: string | null, path: string): FileEntry {
	return record(CONFLICT, parentId, "fork_conflict", {
		conflictId: CONFLICT,
		entryId: TARGET,
		journal: { path, sessionId: SESSION_ID },
		linePosition: 1,
	});
}

function patch(parentId: string, content: string | AssistantMessage["content"]): FileEntry {
	return record("patch", parentId, "entry_patch", { patches: [{ entryId: TARGET, message: { content } }] });
}

function padding(parentId: string, bytes: number): FileEntry {
	return record("padding", parentId, "fixture_padding", "x".repeat(bytes));
}

function jsonl(entries: FileEntry[]): string {
	return entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
}

async function writeTranscript(storage: SessionStorage, file: string, cwd: string, body: string): Promise<void> {
	const header = jsonl([{ type: "session", version: CURRENT_SESSION_VERSION, id: SESSION_ID, cwd, timestamp: AT }]);
	await storage.writeTextAtomic(file, header + body, { expectedSize: null });
	await storage.drain();
}

function expectPlaceholder(text: string): void {
	expect(text).not.toContain(RAW);
	expect(text).not.toContain(PATCHED);
	expect(text).toContain(`Entry ${TARGET} withheld`);
}

for (const { adapter, url } of [{ adapter: "file" as const, url: "file" }, ...LEASE_BACKENDS]) {
	describe.skipIf(!url)(`withheld journal readers on ${adapter}`, () => {
		async function withStorage(run: (dir: TempDir, storage: SessionStorage) => Promise<void>): Promise<void> {
			if (adapter === "file") {
				using dir = TempDir.createSync("@omp-fork4b-extra-readers-");
				await run(dir, new FileSessionStorage());
				return;
			}
			await using db = await openLeaseDb(adapter, url!);
			await run(db.dir, await db.open());
		}

		for (const location of ["prefix", "line scan"] as const) {
			it(`hides a ${location} picker prompt when its deciding record is between the display windows`, async () => {
				await withStorage(async (dir, storage) => {
					const file = dir.join("picker.jsonl");
					const head =
						location === "line scan" ? [record("leading", null, "fixture_padding", "x".repeat(5_000))] : [];
					const body = jsonl([
						...head,
						user(TARGET, location === "line scan" ? "leading" : null, RAW),
						record("before-conflict", TARGET, "fixture_padding", "x".repeat(5_000)),
						conflict("before-conflict", file),
						padding(CONFLICT, 40_000),
						patch("padding", PATCHED),
					]);
					await writeTranscript(storage, file, dir.path(), body);
					const row = (await listSessions(dir.path(), storage)).find(info => info.path === file);
					expectPlaceholder(row?.firstMessage ?? "");
					expectPlaceholder(row?.allMessagesText ?? "");
				});
			});
		}

		it("withholds a memory prompt in the back window when its deciding record is over a megabyte earlier", async () => {
			await withStorage(async (dir, storage) => {
				const file = dir.join("memory.jsonl");
				const body = jsonl([
					user("head", null, `${VISIBLE} ${"x".repeat(6_000)}`),
					conflict("head", file),
					padding(CONFLICT, 1024 * 1024 + 1_000),
					user(TARGET, "padding", RAW),
					patch(TARGET, PATCHED),
					user("tail", "patch", VISIBLE),
				]);
				await writeTranscript(storage, file, dir.path(), body);
				const items = await buildStage1RolloutItems(file, 1_000, storage);
				expect(items).toContain("...[truncated]...");
				expect(items).toContain(VISIBLE);
				expectPlaceholder(items.split("...[truncated]...")[1] ?? "");
			});
		});

		it("omits the held entry and its patch payload from a restored worker transcript", async () => {
			await withStorage(async (dir, storage) => {
				const parent = dir.join("parent.jsonl");
				const child = dir.join("parent", "Worker.jsonl");
				const calls: AssistantMessage["content"] = [{ type: "toolCall", id: "call", name: "bash", arguments: {} }];
				const body = jsonl([
					user("prompt", null, VISIBLE),
					assistant(TARGET, "prompt", { stopReason: "toolUse", content: [...calls, { type: "text", text: RAW }] }),
					conflict(TARGET, child),
					patch(CONFLICT, [...calls, { type: "text", text: PATCHED }]),
				]);
				await writeTranscript(storage, child, dir.path(), body);
				const restored = await readRestoreTranscripts(parent, storage, sub => ({ entries: sub.entries }));
				const transcript = JSON.stringify(restored.subSessions.Worker?.entries ?? []);
				expect(transcript).toContain(VISIBLE);
				expectPlaceholder(transcript);
			});
		});

		it("does not let a withheld tail reply hide an earlier restorable credential error", async () => {
			await withStorage(async (dir, storage) => {
				const parent = dir.join("parent.jsonl");
				const child = dir.join("parent", "Worker.jsonl");
				const body = jsonl([
					conflict(null, child),
					padding(CONFLICT, 70_000),
					assistant("credential-error", "padding", {
						content: [],
						stopReason: "error",
						credentialUnavailable: true,
					}),
					assistant(TARGET, "credential-error"),
					patch(TARGET, [{ type: "text", text: PATCHED }]),
					record("exit", "patch", "session_exit", { kind: "normal", reason: "dispose", recordedAt: AT }),
				]);
				await writeTranscript(storage, child, dir.path(), body);
				const restored = await readRestoreTranscripts(parent, storage, (sub, _branch, restorable) => ({
					restorable,
					entries: sub.entries,
				}));
				expect(restored.subSessions.Worker?.restorable).toBe(true);
				expectPlaceholder(JSON.stringify(restored.subSessions.Worker?.entries ?? []));
			});
		});
	});
}
