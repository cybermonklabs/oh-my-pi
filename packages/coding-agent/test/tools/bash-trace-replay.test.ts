/**
 * A bash run whose trace history is more than its result keeps (`SETTLED_TRACE_HISTORY_BYTES`) keeps the newest
 * history in `details.trace` and its whole history in a sealed session artifact (`details.traceArtifact`) with a seek
 * index (`details.traceIndex`). A replay opens the whole history from there on demand: after a restart (a second
 * client of the store opening the session), on file storage and on `session.storage: sql` (SQLite always, PostgreSQL
 * when `OMP_TEST_SQL_POSTGRES_URL` names a throwaway database), and for a session `omp gc --archive` moved to the cold
 * archive. When the artifact is gone the replay keeps the preview and says the rest is missing. A replay started while
 * the artifact's paths resolve holds where it started and plays on from there once the history opens, however long the
 * lookup takes. Closing the inspector with no replay position closes the whole history again; with one, the card keeps
 * it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	defaultSessionStorage,
	FileSessionStorage,
	type SessionStorage,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SqlSessionStorageAdapter } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { Component } from "@oh-my-pi/pi-tui";
import { ToolExecutionComponent, type ToolExecutionUi } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace, type ShellTrace, type ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { useAgentDir } from "../helpers/settings-test-state";
import { LEASE_BACKENDS, openLeaseDb } from "../session/sql-session-lease-fixture";

const TIMEOUT_MS = 120_000;
const FILLER = "x".repeat(64);
/**
 * 400 lines of 75 bytes, a dozen history entries each: far more replay history than a result keeps, so the first lines
 * are cut from it, and well inside the native journal's own 20,000 entries, so the whole snapshot still holds them.
 */
const COMMAND = `i=0; while [ $i -lt 400 ]; do printf 'line-%04d-%s\\n' "$i" '${FILLER}'; i=$((i+1)); done`;
const FIRST = "line-0000-";
const LAST = `line-0399-${FILLER}\n`;

type Backend = { name: "file" } | { name: SqlSessionStorageAdapter; url: string | undefined };
const BACKENDS: readonly Backend[] = [
	{ name: "file" },
	...LEASE_BACKENDS.map(({ adapter, url }) => ({ name: adapter, url })),
];

const context: DescribeContext = {
	cols: 120,
	dark: true,
	reduceMotion: true,
	supports: () => true,
	feature: () => false,
};

beforeAll(async () => {
	const theme = await getThemeByName("dark");
	if (!theme) throw new Error("Missing dark theme");
	setThemeInstance(theme);
});

function toolSession(cwd: string, manager: SessionManager): ToolSession {
	return {
		cwd,
		hasUI: false,
		skills: [],
		getSessionFile: () => manager.getSessionFile() ?? null,
		settings: Settings.isolated({
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bashInterceptor.enabled": false,
		}),
		getClientBridge: () => undefined,
		allocateOutputArtifact: (toolType: string) => manager.allocateArtifactPath(toolType),
	} as unknown as ToolSession;
}

interface Written {
	file: string;
	/** The result's details as the tool returned them. */
	details: { trace?: ShellTrace; traceArtifact?: string; traceIndex?: string };
}

const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Run the long command through the bash tool in a session on `storage`, store the turn (call, result and the closing
 * reply, so the session reads as idle), and close it.
 */
async function writeSession(storage: SessionStorage, cwd: string, sessionDir: string): Promise<Written> {
	const manager = SessionManager.create(cwd, sessionDir, storage);
	const result = await new BashTool(toolSession(cwd, manager)).execute(
		"call-trace",
		{ command: COMMAND },
		undefined,
		() => {},
	);
	const reply = { api: "anthropic-messages", provider: "anthropic", model: "test-model", usage: USAGE } as const;
	manager.appendMessage({ role: "user", content: "print the lines", timestamp: Date.now() });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "call-trace", name: "bash", arguments: { command: COMMAND } }],
		...reply,
		stopReason: "toolUse",
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-trace",
		toolName: "bash",
		content: result.content,
		details: result.details,
		isError: false,
		timestamp: Date.now(),
	});
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "Printed the lines." }],
		...reply,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.flush();
	const file = manager.getSessionFile();
	await manager.close();
	if (!file) throw new Error("the session has no session file");
	return { file, details: (result.details ?? {}) as Written["details"] };
}

/** The stored bash result's details, read back by a session manager that opened the session anew. */
function storedDetails(manager: SessionManager): Written["details"] {
	for (const entry of manager.getEntries()) {
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: string; toolName?: string; details?: unknown };
		if (message.role === "toolResult" && message.toolName === "bash") return message.details as Written["details"];
	}
	throw new Error("the reopened session holds no bash result");
}

function findPresentation(node: NativeNode): ShellVizPresentation | undefined {
	if (node.k === "shell") return node.p?.presentation;
	for (const child of node.c ?? []) {
		const described = "k" in child ? child : child.describe?.(context);
		if (described) {
			const found = findPresentation(described);
			if (found) return found;
		}
	}
	return undefined;
}

function presentation(card: ToolExecutionComponent): ShellVizPresentation {
	const value = findPresentation(card.describe(context));
	if (!value) throw new Error("Expected a native shell presentation");
	return value;
}

/**
 * Wait until a card has taken the answers of every path lookup in `pending`: its reactions run a few promise jobs after
 * the last answer.
 */
async function settle(pending: readonly Promise<unknown>[]): Promise<void> {
	await Promise.allSettled(pending);
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** The files of `manager`'s session artifacts, by their `artifact://` URLs, as the interactive mode looks them up. */
function artifactPaths(manager: SessionManager): (url: string) => Promise<string | null> {
	return url => manager.getArtifactPath(url.replace(/^artifact:\/\//, ""));
}

/**
 * The transcript card of the stored result, as the TUI draws it, with its replay started (`reset`) and the artifact
 * path lookups it asks for awaited, then moved to each cursor `cursors` picks from the replay's length. Returns what the
 * replay shows at each.
 */
async function replay(
	details: Written["details"],
	artifactPath: (url: string) => Promise<string | null>,
	cursors: (length: number) => number[],
): Promise<{ length: number; shown: ShellVizPresentation[]; reads: string[] }> {
	const reads: string[] = [];
	const pending: Promise<string | null>[] = [];
	const card = new ToolExecutionComponent(
		"bash",
		{ command: COMMAND },
		{
			useBuiltInRenderer: true,
			showImages: false,
			artifactPath: url => {
				reads.push(url);
				const lookup = artifactPath(url);
				pending.push(lookup);
				return lookup;
			},
		},
		undefined,
		{ requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
	);
	try {
		card.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
		card.shellVizAction("reset");
		await settle(pending);
		const length = presentation(card).timeline.length;
		const shown = cursors(length).map(cursor => {
			card.shellVizAction(`seek:${cursor}`);
			return presentation(card);
		});
		return { length, shown, reads };
	} finally {
		card.dispose();
	}
}

/** The replay cursor just past the run's first output, the line the result's preview no longer holds. */
function firstOutputCursor(trace: ShellTrace): number {
	const index = (trace.history ?? []).findIndex(
		event => event.kind === "Output" && typeof event.text === "string" && event.text.includes(FIRST),
	);
	if (index < 0) throw new Error(`Expected ${FIRST} in the whole history`);
	return index + 1;
}

/** The whole snapshot the result's artifact holds, read through the session that opened it. */
async function wholeTrace(manager: SessionManager, details: Written["details"]): Promise<ShellTrace> {
	const text = await readArtifactText(manager, details.traceArtifact ?? "");
	if (text === null) throw new Error(`Expected ${details.traceArtifact} to be readable after the restart`);
	const whole: unknown = JSON.parse(text);
	if (!isShellTrace(whole) || !whole.history) throw new Error("Expected the artifact to hold a shell trace");
	// The run is sized for the native journal to keep all of it; a snapshot it cut cannot show the first line.
	if (whole.historyTruncated) throw new Error("Expected the native journal to keep the run's whole history");
	return whole;
}

describe.each([...BACKENDS])("a long bash run's replay on $name storage", backend => {
	const url = "url" in backend ? backend.url : "file";
	let dir: TempDir;
	let written: Written;
	let reopened: SessionManager;
	const cleanup = new AsyncDisposableStack();

	beforeAll(async () => {
		if (!url) return;
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync(`@omp-trace-replay-${backend.name}-`);
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		const cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		let writer: SessionStorage;
		let reader: () => Promise<SessionStorage>;
		if (backend.name === "file") {
			writer = new FileSessionStorage();
			reader = async () => new FileSessionStorage();
		} else {
			const opened = cleanup.use(await openLeaseDb(backend.name, url));
			writer = await opened.open();
			reader = () => opened.open();
		}
		setDefaultSessionStorage(writer);
		written = await writeSession(writer, cwd, dir.join("sessions"));
		await writer.drain?.();
		// The restart: another client of the store, as a later omp process holds, opens the session.
		const storage = await reader();
		setDefaultSessionStorage(storage);
		reopened = await SessionManager.open(written.file, dir.join("sessions"), storage);
		cleanup.defer(() => reopened.close());
	}, TIMEOUT_MS);

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	it.skipIf(!url)(
		"keeps the newest history in the result and the whole snapshot in an artifact",
		() => {
			const { trace, traceArtifact, traceIndex } = written.details;
			if (!trace?.history) throw new Error("Expected the result's trace");
			expect(trace.historyTruncated).toBe(true);
			expect(traceArtifact).toMatch(/^artifact:\/\/\d+$/);
			expect(traceIndex).toMatch(/^artifact:\/\/\d+$/);
			const stored = storedDetails(reopened);
			expect(stored.traceArtifact).toBe(traceArtifact);
			expect(stored.traceIndex).toBe(traceIndex);
			expect(stored.trace?.history).toEqual(trace.history);
		},
		TIMEOUT_MS,
	);

	it.skipIf(!url)(
		"replays the whole history after a restart, opening it from the artifact",
		async () => {
			const stored = storedDetails(reopened);
			const previewLength = stored.trace?.history?.length ?? 0;
			const whole = await wholeTrace(reopened, stored);
			const wholeLength = whole.history?.length ?? 0;
			expect(wholeLength).toBeGreaterThan(previewLength);
			expect(whole.history?.slice(-previewLength)).toEqual(stored.trace?.history ?? []);

			const early = firstOutputCursor(whole);
			const { length, shown, reads } = await replay(stored, artifactPaths(reopened), end => [early, end]);
			expect(reads).toEqual([stored.traceArtifact ?? "", stored.traceIndex ?? ""]);
			expect(length).toBe(wholeLength);
			expect(shown[0]?.output).toContain(`${FIRST}${FILLER}\n`);
			expect(shown[1]?.output).toContain(LAST);
			expect(shown[1]?.message ?? "").not.toContain("missing");
		},
		TIMEOUT_MS,
	);

	it.skipIf(!url)(
		"keeps the preview and says the rest is missing when the artifact is gone",
		async () => {
			const stored = storedDetails(reopened);
			const previewLength = stored.trace?.history?.length ?? 0;
			const artifactPath = await reopened.getArtifactPath((stored.traceArtifact ?? "").replace("artifact://", ""));
			if (!artifactPath) throw new Error(`Expected ${stored.traceArtifact} on disk before removing it`);
			const saved = await fs.readFile(artifactPath);
			await fs.rm(artifactPath);
			try {
				const { length, shown } = await replay(stored, artifactPaths(reopened), end => [1, end]);
				expect(length).toBe(previewLength);
				expect(shown[0]?.output ?? "").not.toContain(FIRST);
				expect(shown[1]?.output).toContain(LAST);
				expect(shown[1]?.output).not.toContain(FIRST);
				expect(shown[1]?.message).toContain(`the rest of the history (${stored.traceArtifact}) is missing`);
			} finally {
				await fs.writeFile(artifactPath, saved);
			}
		},
		TIMEOUT_MS,
	);
});

describe("a long bash run's replay in a session omp gc --archive moved to the cold archive", () => {
	it(
		"comes back with the session and replays the whole history",
		async () => {
			await using cleanup = new AsyncDisposableStack();
			const previousStorage = defaultSessionStorage();
			cleanup.defer(() => setDefaultSessionStorage(previousStorage));
			const dir = TempDir.createSync("@omp-trace-replay-archive-");
			cleanup.defer(() => dir.removeSync());
			const agentDir = dir.join("agent");
			useAgentDir(cleanup, agentDir);
			const cwd = dir.join("work");
			await fs.mkdir(cwd, { recursive: true });
			const storage = new FileSessionStorage();
			setDefaultSessionStorage(storage);
			const bucket = path.join(getSessionsDir(agentDir), "--work--");
			const written = await writeSession(storage, cwd, bucket);

			// Old enough for the archive phase, past its write grace, as in `session-archive.test.ts`.
			const old = new Date(Date.now() - 30 * 86_400_000);
			for (const entry of await fs.readdir(bucket, { recursive: true })) {
				await fs.utimes(path.join(bucket, entry), old, old).catch(() => undefined);
			}
			const gc = await runGcCommand({
				flags: {
					agentDir,
					archive: true,
					apply: true,
					json: true,
					coldArchiveAfterDays: 0,
					retainNewestGlobal: 0,
					retainNewestPerCwd: 0,
				},
			});
			expect(gc.archive).toMatchObject({ archived: 1, errors: [] });
			const archiveFile = path.join(
				agentDir,
				"archive",
				"sessions",
				`${path.relative(getSessionsDir(agentDir), written.file)}.gz`,
			);
			expect(await Bun.file(written.file).exists()).toBe(false);
			expect(await Bun.file(archiveFile).exists()).toBe(true);

			const reopened = await SessionManager.open(archiveFile, undefined, new FileSessionStorage());
			cleanup.defer(() => reopened.close());
			const stored = storedDetails(reopened);
			expect(stored.traceArtifact).toBe(written.details.traceArtifact);
			const whole = await wholeTrace(reopened, stored);
			const early = firstOutputCursor(whole);
			const { length, shown } = await replay(stored, artifactPaths(reopened), end => [early, end]);
			expect(length).toBe(whole.history?.length ?? 0);
			expect(length).toBeGreaterThan(stored.trace?.history?.length ?? 0);
			expect(shown[0]?.output).toContain(`${FIRST}${FILLER}\n`);
			expect(shown[1]?.message ?? "").not.toContain("missing");
		},
		TIMEOUT_MS,
	);
});

/** Fake replay timers on a clock the row moves: `performance.now()` reads what `set` put, `tick` runs one tick. */
function replayClock(): { set(ms: number): void; tick(ms: number): void } {
	vi.useFakeTimers({ now: 0 });
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	return {
		set: ms => {
			now = ms;
		},
		tick: ms => {
			now = ms;
			vi.advanceTimersByTime(80);
		},
	};
}

/** The transcript card of a bash result, its artifact path lookups answered by `artifactPath`. */
function card(
	details: Written["details"],
	artifactPath: (url: string) => Promise<string | null>,
	ui: ToolExecutionUi = { requestRender() {}, requestComponentRender() {}, resetDisplay() {} },
): ToolExecutionComponent {
	const component = new ToolExecutionComponent(
		"bash",
		{ command: COMMAND },
		{ useBuiltInRenderer: true, showImages: false, artifactPath },
		undefined,
		ui,
	);
	component.updateResult({ content: [{ type: "text", text: "lines" }], details }, false);
	return component;
}

/** How many of `history`'s records a replay has applied when its clock reads `ns`. */
function appliedAt(history: readonly { t_ns: number }[], ns: number): number {
	const index = history.findIndex(record => record.t_ns > ns);
	return index < 0 ? history.length : index;
}

describe("a long bash run's card loading its whole history", () => {
	let dir: TempDir;
	let manager: SessionManager;
	let details: Written["details"];
	let preview: NonNullable<ShellTrace["history"]>;
	let whole: ShellTrace;
	/** The files of the result's trace artifact and seek index, by their `artifact://` URLs. */
	const files = new Map<string, string>();
	const cleanup = new AsyncDisposableStack();

	/** Path lookups that answer once `gate` settles: the artifact's files when it resolves true, null when false. */
	function gated(gate: Promise<boolean>): (url: string) => Promise<string | null> {
		return url => gate.then(found => (found ? (files.get(url) ?? null) : null));
	}

	beforeAll(async () => {
		const previousStorage = defaultSessionStorage();
		cleanup.defer(() => setDefaultSessionStorage(previousStorage));
		dir = TempDir.createSync("@omp-trace-replay-load-");
		cleanup.defer(() => dir.removeSync());
		useAgentDir(cleanup, dir.join("agent"));
		const cwd = dir.join("work");
		await fs.mkdir(cwd, { recursive: true });
		const storage = new FileSessionStorage();
		setDefaultSessionStorage(storage);
		manager = SessionManager.create(cwd, dir.join("sessions"), storage);
		cleanup.defer(() => manager.close());
		const result = await new BashTool(toolSession(cwd, manager)).execute(
			"call-trace",
			{ command: COMMAND },
			undefined,
			() => {},
		);
		details = (result.details ?? {}) as Written["details"];
		if (!details.trace?.history || !details.trace.historyTruncated) throw new Error("Expected a cut preview");
		preview = details.trace.history;
		whole = await wholeTrace(manager, details);
		for (const url of [details.traceArtifact ?? "", details.traceIndex ?? ""]) {
			const file = await artifactPaths(manager)(url);
			if (!file) throw new Error(`Expected ${url} on disk`);
			files.set(url, file);
		}
	}, TIMEOUT_MS);

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	afterAll(async () => {
		await cleanup.disposeAsync();
	});

	/**
	 * The replay clock's reading (ns from the replay's start) at the whole history's first output, half a nanosecond
	 * past it so the clock's float arithmetic cannot leave that record unapplied.
	 */
	function firstOutputNs(): number {
		return (whole.history?.[firstOutputCursor(whole) - 1]?.t_ns ?? 0) + 0.5;
	}

	it(
		"plays the whole history from where Play started it when the artifact answers after the preview's span",
		async () => {
			const clock = replayClock();
			const gate = Promise.withResolvers<boolean>();
			const reads: string[] = [];
			const lookup = gated(gate.promise);
			const replay = card(details, url => {
				reads.push(url);
				return lookup(url);
			});
			try {
				replay.shellVizAction("play");
				expect(reads).toEqual([details.traceArtifact ?? "", details.traceIndex ?? ""]);
				expect(presentation(replay).message).toContain("Loading the rest of the replay history");
				expect(presentation(replay).timeline.length).toBe(preview.length);
				// Far more time than the preview spans passes before the lookups answer.
				clock.tick(300_000);
				gate.resolve(true);
				await settle([gate.promise]);
				const loaded = presentation(replay);
				expect(loaded.timeline.length).toBe(whole.history?.length ?? 0);
				expect(loaded.preferences.playing).toBe(true);
				expect(loaded.timeline.cursor).toBe(0);
				// It plays on through the whole history's first output, and has not reached the end.
				clock.tick(300_000 + firstOutputNs() / 1_000_000);
				const playing = presentation(replay);
				expect(playing.output).toContain(`${FIRST}${FILLER}\n`);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(appliedAt(whole.history ?? [], firstOutputNs()));
				expect(playing.timeline.cursor).toBeLessThan(playing.timeline.length);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"plays the whole history from its start when the artifact answers before the replay's first tick",
		async () => {
			const clock = replayClock();
			const gate = Promise.withResolvers<boolean>();
			const replay = card(details, gated(gate.promise));
			try {
				replay.shellVizAction("play");
				gate.resolve(true);
				await settle([gate.promise]);
				const loaded = presentation(replay);
				expect(loaded.timeline.length).toBe(whole.history?.length ?? 0);
				expect(loaded.preferences.playing).toBe(true);
				expect(loaded.timeline.cursor).toBe(0);
				clock.tick(firstOutputNs() / 1_000_000);
				const playing = presentation(replay);
				expect(playing.output).toContain(`${FIRST}${FILLER}\n`);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(appliedAt(whole.history ?? [], firstOutputNs()));
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	/** The preview's middle record: the replay clock's reading there (ns past the first record) and the cursor. */
	function previewMidpoint(): { ns: number; cursor: number } {
		const first = preview[0]?.t_ns ?? 0;
		const ns = (preview[Math.floor(preview.length / 2)]?.t_ns ?? first) + 0.5;
		const cursor = appliedAt(preview, ns);
		// A midpoint the replay could not stop short of, or that ends it, could not tell a held replay from a run one.
		if (cursor <= 0 || cursor >= preview.length)
			throw new Error(`Expected a cursor inside the preview, got ${cursor}`);
		return { ns: ns - first, cursor };
	}

	it(
		"plays the preview from where Play started it, with the missing notice, when the lookups answer null late",
		async () => {
			const clock = replayClock();
			const gate = Promise.withResolvers<boolean>();
			const replay = card(details, gated(gate.promise));
			try {
				replay.shellVizAction("play");
				clock.tick(300_000);
				gate.resolve(false);
				await settle([gate.promise]);
				const answered = presentation(replay);
				expect(answered.message).toContain(`the rest of the history (${details.traceArtifact}) is missing`);
				expect(answered.timeline.length).toBe(preview.length);
				expect(answered.preferences.playing).toBe(true);
				expect(answered.timeline.cursor).toBe(0);
				const middle = previewMidpoint();
				clock.tick(300_000 + middle.ns / 1_000_000);
				const playing = presentation(replay);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(middle.cursor);
				clock.tick(600_000);
				const ended = presentation(replay);
				expect(ended.preferences.playing).toBe(false);
				expect(ended.timeline.cursor).toBe(preview.length);
				expect(ended.output).toContain(LAST);
				expect(ended.output).not.toContain(FIRST);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"keeps the replay's position through a Pause while the history loads",
		async () => {
			const clock = replayClock();
			const gate = Promise.withResolvers<boolean>();
			const replay = card(details, gated(gate.promise));
			try {
				replay.shellVizAction("play");
				clock.set(300_000);
				replay.shellVizAction("pause");
				gate.resolve(false);
				await settle([gate.promise]);
				clock.set(400_000);
				replay.shellVizAction("play");
				const middle = previewMidpoint();
				clock.tick(400_000 + middle.ns / 1_000_000);
				const playing = presentation(replay);
				expect(playing.preferences.playing).toBe(true);
				expect(playing.timeline.cursor).toBe(middle.cursor);
			} finally {
				replay.dispose();
			}
		},
		TIMEOUT_MS,
	);

	/** A card that can open its inspector, the artifact paths looked up in the session; `read` awaits the lookups. */
	function inspectable(): { card: ToolExecutionComponent; inspector(): Component; read(): Promise<unknown> } {
		let inspector: Component | undefined;
		const pending: Promise<string | null>[] = [];
		const shown = card(
			details,
			url => {
				const lookup = artifactPaths(manager)(url);
				pending.push(lookup);
				return lookup;
			},
			{
				requestRender() {},
				requestComponentRender() {},
				resetDisplay() {},
				setFocus() {},
				showOverlay(component) {
					inspector = component;
					return { hide() {}, setHidden() {}, isHidden: () => false };
				},
			},
		);
		return {
			card: shown,
			inspector: () => {
				if (!inspector) throw new Error("Expected the inspector to be open");
				return inspector;
			},
			read: () => settle(pending),
		};
	}

	it(
		"closes the whole history when the inspector closes with no replay position",
		async () => {
			const { card: shown, inspector, read } = inspectable();
			try {
				expect(presentation(shown).timeline.length).toBe(preview.length);
				shown.openShellVisualizer();
				await read();
				// The inspector shows the whole history it loaded.
				expect(presentation(shown).timeline.length).toBe(whole.history?.length ?? 0);
				inspector().handleInput?.("q");
				const closed = presentation(shown);
				expect(closed.timeline.length).toBe(preview.length);
				expect(closed.timeline.cursor).toBe(preview.length);
				// Opened again, it opens the whole history again.
				shown.openShellVisualizer();
				await read();
				expect(presentation(shown).timeline.length).toBe(whole.history?.length ?? 0);
				inspector().handleInput?.("q");
				expect(presentation(shown).timeline.length).toBe(preview.length);
			} finally {
				shown.dispose();
			}
		},
		TIMEOUT_MS,
	);

	it(
		"keeps the whole history and the replay position when the inspector closes after a seek",
		async () => {
			const { card: shown, inspector, read } = inspectable();
			try {
				shown.openShellVisualizer();
				await read();
				const early = firstOutputCursor(whole);
				shown.shellVizAction(`seek:${early}`);
				inspector().handleInput?.("q");
				const closed = presentation(shown);
				expect(closed.timeline.length).toBe(whole.history?.length ?? 0);
				expect(closed.timeline.cursor).toBe(early);
				expect(closed.output).toContain(`${FIRST}${FILLER}\n`);
				// Going live afterwards closes it.
				shown.shellVizAction("live");
				expect(presentation(shown).timeline.length).toBe(preview.length);
			} finally {
				shown.dispose();
			}
		},
		TIMEOUT_MS,
	);
});
