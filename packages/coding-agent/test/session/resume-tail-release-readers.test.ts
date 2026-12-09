/**
 * The readers the published release added after the session-store members' bases, after a resume that read a session
 * from its newest compaction on: each gives what it gives after a resume that read the session whole, without a
 * walk past the cut (the fence), and the readers that run at open or every turn read no entry before the cut. Ids and
 * the clock are fixed, and each open starts from the same bytes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Tool } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	assistant,
	deterministic,
	FullReadStorage,
	type OpenedSession,
	openAgentSession,
	REOPEN_IDS,
	user,
} from "./resume-tail-fixture";

const KiB = 1024;

/** What {@link generateCompactedSession} wrote. */
interface Fixture {
	dir: string;
	file: string;
	bytes: Uint8Array<ArrayBuffer>;
}

/**
 * A compacted session of about 1.2 MB at a new file under `dir`, written through `SessionManager` on file storage
 * while {@link deterministic}: `beforeCut` appends at the start, about 1,200 KiB of requests and replies follow (a
 * resume reads a session of 1 MiB or more from its newest compaction's cut on), then a compaction that keeps the last
 * 25 of them, then `afterCut` appends.
 */
async function generateCompactedSession(
	dir: string,
	steps: { beforeCut?: (manager: SessionManager) => void; afterCut?: (manager: SessionManager) => void },
): Promise<Fixture> {
	const undo = deterministic();
	try {
		const manager = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
		manager.appendModelChange("anthropic/claude-opus-5-5");
		await manager.ensureOnDisk();
		const file = manager.getSessionFile()!;
		steps.beforeCut?.(manager);
		const storage = new FileSessionStorage();
		const until = storage.statSync(file).size + 1200 * KiB;
		const ids: string[] = [];
		for (let n = 0; storage.statSync(file).size < until; n++) {
			const text = `message ${n} `.repeat(320);
			ids.push(manager.appendMessage(n % 2 === 0 ? user(text) : assistant(text, "anthropic")));
		}
		manager.appendCompaction("summary", undefined, ids.at(-25)!, 1000);
		steps.afterCut?.(manager);
		await manager.close();
		return { dir, file, bytes: await Bun.file(file).bytes() };
	} finally {
		undo();
	}
}

/** One run of a feature: its result, the history fence hits during it, and whether the history was loaded after it. */
interface Run<T> {
	result: T;
	fences: number;
	loaded: boolean;
}

/** `feature` on an `AgentSession` over the fixture, once after a partial resume and once after a full one. */
async function onBothPaths<T>(f: Fixture, feature: (opened: OpenedSession) => Promise<T>): Promise<[Run<T>, Run<T>]> {
	const runs: Run<T>[] = [];
	for (const [storage, expected] of [
		[new FileSessionStorage(), "partial"],
		[new FullReadStorage(), "full"],
	] as const) {
		await Bun.write(f.file, f.bytes);
		const undo = deterministic(REOPEN_IDS);
		const fences = SessionManager.historyFenceHits.total;
		let opened: OpenedSession | undefined;
		try {
			opened = await openAgentSession(f.file, f.dir, storage);
			expect(opened.path).toBe(expected);
			expect(opened.manager.isHistoryLoaded()).toBe(expected === "full");
			const result = await feature(opened);
			runs.push({
				result,
				fences: SessionManager.historyFenceHits.total - fences,
				loaded: opened.manager.isHistoryLoaded(),
			});
		} finally {
			await opened?.close();
			undo();
		}
	}
	return [runs[0]!, runs[1]!];
}

/** A tool definition as a `tool-definitions` entry stores it. */
function definition(name: string, description: string): Tool {
	return { name, description, parameters: { type: "object", properties: { path: { type: "string" } } } };
}

describe("release readers after a partial resume", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// The definitions a session stored for the tools its requests sent are given to the agent as sent at open
	// (`SessionTools.#restoreSentToolDefinitions`), so a tool withdrawn before a restart keeps its bytes. Read by a
	// whole-branch walk, a partial resume failed to open at all.
	it("gives the agent the tool definitions a full resume gives it, without reading the entries before the cut", async () => {
		using dir = TempDir.createSync("@omp-resume-release-tools-");
		const f = await generateCompactedSession(dir.path(), {
			beforeCut: manager => {
				manager.appendCustomEntry("tool-definitions", [
					definition("probe", "first probe"),
					definition("lint", "lint"),
				]);
			},
			afterCut: manager => {
				manager.appendCustomEntry("tool-definitions", [definition("probe", "second probe")]);
				manager.appendMessage(user("the last request"));
				manager.appendMessage(assistant("the last answer", "anthropic"));
			},
		});
		const [partial, full] = await onBothPaths(f, async ({ session, requests }) => {
			const atOpen = {
				probe: session.agent.sentToolDefinition("probe") ?? null,
				lint: session.agent.sentToolDefinition("lint") ?? null,
			};
			await session.prompt("the next request");
			expect(requests).toHaveLength(1);
			return JSON.stringify({ atOpen, request: requests[0] });
		});
		// The partial resume reads no entry before the cut, at open or for the first request.
		expect(partial).toMatchObject({ fences: 0, loaded: false });
		expect(partial.result).toBe(full.result);
		expect(JSON.parse(partial.result).atOpen).toEqual({
			probe: definition("probe", "second probe"),
			lint: definition("lint", "lint"),
		});
	}, 120_000);
});
