/**
 * The Agent Hub transcript viewer reads a parked subagent's transcript through
 * the session storage. Under `session.storage: sql` the transcript is a row
 * with no file behind it; a viewer that stats and reads the filesystem treats
 * it as missing and shows an empty transcript.
 */
import { SQL } from "bun";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource, createAgentHubRuntime } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AgentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-transcript-viewer";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentTranscriptViewer } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import { initTheme } from "../src/ui/theme/service";
import { mountLayer } from "./helpers/layer-terminal";
import { LEASE_BACKENDS, openLeaseDb, STILL } from "./session/sql-session-lease-fixture";

const TS = "2026-11-02T00:00:00.000Z";
const AGENT_ID = "Worker";

function userLine(id: string, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: TS,
		message: { role: "user", content: text, attribution: "user", timestamp: 0 },
	});
}

async function openStorage(kind: "file" | "sql"): Promise<{ storage: SessionStorage; close(): Promise<void> }> {
	if (kind === "file") return { storage: new FileSessionStorage(), close: async () => {} };
	const client = new SQL("sqlite::memory:");
	return { storage: await SqlSessionStorage.create({ client }), close: () => client.end() };
}

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	initTheme();
});

afterAll(() => {
	resetSettingsForTest();
});

describe("Agent Hub transcript viewer storage", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		vi.useRealTimers();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	for (const kind of ["file", "sql"] as const) {
		it(`renders a parked subagent transcript held by ${kind} storage and tails what it appends`, async () => {
			const previous = defaultSessionStorage();
			const { storage, close } = await openStorage(kind);
			setDefaultSessionStorage(storage);
			cleanups.push(async () => {
				setDefaultSessionStorage(previous);
				await close();
			});
			const dir = TempDir.createSync("@omp-hub-transcript-storage-");
			cleanups.push(() => dir.removeSync());
			const sessionFile = dir.join("main", `${AGENT_ID}.jsonl`);
			const header = JSON.stringify({
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: AGENT_ID,
				timestamp: TS,
				cwd: "/tmp",
			});
			await storage.writeText(sessionFile, `${header}\n${userLine("u1", "FIRSTVIEWMARKER")}\n`);

			const agents = new AgentRegistry();
			agents.register({
				id: AGENT_ID,
				displayName: AGENT_ID,
				kind: "sub",
				parentId: "Main",
				session: null,
				sessionFile,
				status: "parked",
			});
			vi.useFakeTimers();
			const reads = vi.spyOn(agentTranscriptSource, "readFrom");
			const settleReads = async () => {
				for (let index = 0; index < reads.mock.results.length; index++) {
					await Promise.resolve(reads.mock.results[index]!.value).catch(() => {});
				}
				await Promise.resolve();
				await Promise.resolve();
			};
			const model = new AgentTranscriptViewerModel({
				transcript: agentTranscriptSource,
				agentId: AGENT_ID,
				registry: agents,
				terminalRows: () => 24,
				expandKeys: ["ctrl+o"],
				hubKeys: ["ctrl+s"],
				onClose: () => {},
				onHubClose: () => {},
			});
			const viewer = mountLayer(() => AgentTranscriptViewer({ model }), {
				columns: 100,
				rows: 24,
				focusKind: "editor",
			});
			cleanups.push(() => {
				viewer.dispose();
				model.dispose();
			});
			const body = () =>
				viewer
					.render(100)
					.map(line => Bun.stripANSI(line))
					.join("\n");

			await settleReads();
			expect(body()).toContain("FIRSTVIEWMARKER");

			const writer = storage.openWriter(sessionFile, { flags: "a" });
			await writer.append(`${userLine("u2", "APPENDEDVIEWMARKER")}\n`);
			await writer.close();
			// One poll interval notices the growth.
			vi.advanceTimersByTime(250);
			await settleReads();
			expect(body()).toContain("APPENDEDVIEWMARKER");
			// The tail appends the new entry; it does not replay what was already shown.
			expect(body().match(/FIRSTVIEWMARKER/g)).toHaveLength(1);
		});
	}

	it("reads on at each poll from a source that answers a long transcript in windows", async () => {
		const WINDOW = 16 * 1024;
		const LINES = 100;
		const header = JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: AGENT_ID,
			timestamp: TS,
			cwd: "/tmp",
		});
		const lines = [header];
		for (let n = 0; n < LINES; n++) lines.push(userLine(`u${n}`, `WINDOWLINE${n}MARK ${"w".repeat(300)}`));
		const content = Buffer.from(`${lines.join("\n")}\n`);
		// Each read answers one window (or the fewer bytes a capped read asks for), as the source over a
		// long stored transcript does.
		const readEnds: number[] = [];
		const reads: Promise<string>[] = [];
		const source: AgentTranscriptSource = {
			stat: () => ({ size: content.byteLength, mtimeMs: 1 }),
			readFrom: (_file, offset, maxBytes) => {
				const end = Math.min(content.byteLength, offset + Math.min(WINDOW, maxBytes ?? WINDOW));
				readEnds.push(end);
				const read = Promise.resolve(content.subarray(offset, end).toString("utf-8"));
				reads.push(read);
				return read;
			},
			parseEntries: agentTranscriptSource.parseEntries,
		};
		// Every read the viewer started has been handled and its load has settled: a poll skips while one loads.
		const settle = async () => {
			for (let i = 0; i < reads.length; i++) await reads[i];
			for (let tick = 0; tick < 10; tick++) await Promise.resolve();
		};
		const agents = new AgentRegistry();
		agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: "/sessions/main/Worker.jsonl",
			status: "parked",
		});
		vi.useFakeTimers();
		const model = new AgentTranscriptViewerModel({
			transcript: source,
			agentId: AGENT_ID,
			registry: agents,
			terminalRows: () => 24,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			onClose: () => {},
			onHubClose: () => {},
		});
		const viewer = mountLayer(() => AgentTranscriptViewer({ model }), {
			columns: 100,
			rows: 24,
			focusKind: "editor",
		});
		cleanups.push(() => {
			viewer.dispose();
			model.dispose();
		});
		await settle();
		while (readEnds.length <= LINES) {
			const before = readEnds.length;
			vi.advanceTimersByTime(250);
			if (readEnds.length === before) break;
			await settle();
		}

		// No poll idled while a window stopped short of the end: the reads reached it.
		expect(readEnds.at(-1)).toBe(content.byteLength);
		const body = viewer
			.render(100)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(body.match(new RegExp(`WINDOWLINE${LINES - 1}MARK`, "g"))).toHaveLength(1);
	});

	it("shows a transcript that replaced another one of the same length", async () => {
		using dir = TempDir.createSync("@omp-hub-replaced-");
		const file = dir.join("Worker.jsonl");
		const transcript = (middle: string) =>
			`${[userLine("a", "h".repeat(6_000)), userLine("b", middle), userLine("c", "t".repeat(6_000))].join("\n")}\n`;
		await Bun.write(file, transcript("OLDMIDDLE"));
		const agents = new AgentRegistry();
		agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: file,
			status: "parked",
		});
		const model = new AgentTranscriptViewerModel({
			transcript: agentTranscriptSource,
			agentId: AGENT_ID,
			registry: agents,
			terminalRows: () => 24,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			onClose: () => {},
			onHubClose: () => {},
		});
		cleanups.push(() => model.dispose());
		const shown = () => model.blocks().flatMap(block => (block.kind === "user" ? [block.text] : []));
		const until = async (holds: () => boolean) => {
			while (!holds()) {
				model.poll();
				await Bun.sleep(5);
			}
		};
		await until(() => shown().length === 3);
		expect(shown()[1]).toBe("OLDMIDDLE");

		await Bun.write(`${file}.next`, `${transcript("NEWMIDDLE")}${userLine("d", "one more")}\n`);
		await fs.rename(`${file}.next`, file);
		await until(() => shown().length === 4);
		expect(shown()[1]).toBe("NEWMIDDLE");
	});

	it("returns the next line to a read that starts inside rendered text, though that line is longer than a read window", async () => {
		const dir = TempDir.createSync("@omp-hub-transcript-window-");
		cleanups.push(() => dir.removeSync());
		const sessionFile = dir.join("main", `${AGENT_ID}.jsonl`);
		const header = JSON.stringify({
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: AGENT_ID,
			timestamp: TS,
			cwd: "/tmp",
		});
		const shown = [header];
		for (let n = 0; n < 20; n++) shown.push(userLine(`u${n}`, `shown ${n} ${"s".repeat(400)}`));
		const rendered = `${shown.join("\n")}\n`;
		await Bun.write(
			sessionFile,
			`${rendered}${userLine("long", "l".repeat(9 * 1024 * 1024))}\n${userLine("tail", "after")}\n`,
		);
		const { transcript } = createAgentHubRuntime({
			storage: new FileSessionStorage(),
			registry: new AgentRegistry(),
		});

		// The viewer reads again from up to 4096 characters before the end of what it rendered.
		const anchor = 4096;
		const text = await transcript.readFrom(sessionFile, Buffer.byteLength(rendered) - anchor);
		const unseen = text.slice(anchor, text.lastIndexOf("\n") + 1);
		const ids = unseen
			.split("\n")
			.filter(line => line.length > 0)
			.map(line => {
				const entry: unknown = JSON.parse(line);
				return typeof entry === "object" && entry !== null && "id" in entry ? entry.id : undefined;
			});
		expect(ids).toEqual(["long", "tail"]);
	});

	for (const { adapter, url } of LEASE_BACKENDS) {
		it.skipIf(!url)(
			`renders one body of a long SQL transcript another store rewrites between two polls of its windowed read (${adapter})`,
			async () => {
				// If this regresses, the Agent Hub shows a parked subagent whose long SQL transcript another
				// process rewrote with turns of the old transcript above turns of the new one.
				await using db = await openLeaseDb(adapter, url ?? "");
				const sessionFile = path.join(db.dir.path(), "sessions", "main", `${AGENT_ID}.jsonl`);
				const header = JSON.stringify({
					type: "session",
					version: CURRENT_SESSION_VERSION,
					id: AGENT_ID,
					timestamp: TS,
					cwd: "/tmp",
				});
				const marker = (tag: string, n: number) => `${tag}${String(n).padStart(2, "0")}VIEWMARK`;
				// Past the 8 MiB a read window holds: a turn after each 1 MiB entry the viewer does not render.
				const body = (tag: string) => [
					`${header}\n`,
					...Array.from({ length: 12 }, (_, n) => [
						`${JSON.stringify({ type: "custom", customType: "pad", id: `p${n}`, parentId: null, timestamp: TS, data: tag.repeat(1024 * 1024) })}\n`,
						`${userLine(`u${n}`, marker(tag, n))}\n`,
					]).flat(),
				];
				const holder = await db.open({ lease: STILL });
				await holder.writeLinesAtomic(sessionFile, body("a"));
				await holder.drain();
				const reader = await db.open({ lease: STILL });
				const { transcript } = createAgentHubRuntime({ storage: reader, registry: new AgentRegistry() });
				const reads: Promise<string>[] = [];
				const source: AgentTranscriptSource = {
					...transcript,
					readFrom: (file, offset, maxBytes) => {
						const read = transcript.readFrom(file, offset, maxBytes);
						reads.push(read);
						return read;
					},
				};
				// Every read the viewer started has been handled and its load has settled: a poll skips while one loads.
				const settle = async () => {
					for (let i = 0; i < reads.length; i++) await reads[i];
					for (let tick = 0; tick < 10; tick++) await Promise.resolve();
				};
				const agents = new AgentRegistry();
				agents.register({
					id: AGENT_ID,
					displayName: AGENT_ID,
					kind: "sub",
					parentId: "Main",
					session: null,
					sessionFile,
					status: "parked",
				});
				vi.useFakeTimers();
				// Tall enough to show every turn, so a render shows all the rows the viewer holds.
				const model = new AgentTranscriptViewerModel({
					transcript: source,
					agentId: AGENT_ID,
					registry: agents,
					terminalRows: () => 10_000,
					expandKeys: ["ctrl+o"],
					hubKeys: ["ctrl+s"],
					onClose: () => {},
					onHubClose: () => {},
				});
				const viewer = mountLayer(() => AgentTranscriptViewer({ model }), {
					columns: 100,
					rows: 10_000,
					focusKind: "editor",
				});
				cleanups.push(() => {
					viewer.dispose();
					model.dispose();
				});
				await settle();
				const shown = (tag: string) => {
					const rendered = viewer
						.render(100)
						.map(line => Bun.stripANSI(line))
						.join("\n");
					return Array.from({ length: 12 }, (_, n) => marker(tag, n)).filter(mark => rendered.includes(mark))
						.length;
				};
				const firstWindow = shown("a");

				await holder.writeLinesAtomic(sessionFile, body("b"), { expectedSize: holder.statSync(sessionFile).size });
				await holder.drain();
				for (let poll = 0; poll < 8; poll++) {
					vi.advanceTimersByTime(250);
					await settle();
				}

				expect({ firstWindow: firstWindow > 0 && firstWindow < 12, reads: reads.length > 2 }).toEqual({
					firstWindow: true,
					reads: true,
				});
				expect([
					{ a: 12, b: 0 },
					{ a: 0, b: 12 },
				]).toContainEqual({ a: shown("a"), b: shown("b") });
			},
			120_000,
		);
	}
});
