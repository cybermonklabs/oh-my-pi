/**
 * The five-day integration fixture loads the actual pi-envoy and pi-legion declarations in a separate process.
 * Without explicit plugin paths it skips rather than substituting modeled relay rules. Every four-hour record
 * must retain its id set, fit the writer's byte cap and have no resumeLeftOut marker. The plugins must lie in one Git
 * checkout with no change, whose commit the run's receipt records; under a Legion-commit control
 * (OMP_TEST_REPLAY_CONTROL) the checkout's commit must be that control's verified patch, and the records are built
 * under the head's plugin reducers less exactly the one it removes. Each five-day run writes its receipt to
 * OMP_TEST_RESUME_SIZE_RECEIPT.
 * The cap boundary uses fixed entry ids: a record of exactly
 * 262,144 bytes is written whole and without a warning, one of 262,145 is written without its id set, and one that is
 * over the cap without its id set is left out, each of the two with its warning; those sessions use fixed entry ids.
 * The growth case writes sessions with 100, 1,000 and 10,000 entries before the cut and the same window, and one with
 * 1,000 and a wider window, and holds each record's growth to the figures resume-record.ts states. It runs in every
 * memory mode (memory off; Hindsight `full-session`, `last-turn` and `append`; Mnemopi), each session written with the
 * records that mode's retains write at its default cadence: the memory transcript's state stays within its stated
 * spread whatever the window and the entries before the cut. A Hindsight `append` session of one user turn followed by
 * 1,000 and by 10,000 entries, every turn retained with no overlap, is held to the same figures. In `append` mode a
 * session with 20 MB of tool results before the cut keeps its record, within the cap and the memory range limit.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, spyOn } from "bun:test";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	appendDocumentId,
	persistAppendClaim,
	persistAppendMarker,
} from "@oh-my-pi/pi-coding-agent/hindsight/append-entry";
import {
	MEMORY_TRANSCRIPT_RANGE_GAP,
	MEMORY_TRANSCRIPT_RANGE_LIMIT,
	MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE,
	type MemoryTranscriptState,
	memoryTranscriptReducer,
} from "@oh-my-pi/pi-coding-agent/hindsight/memory-transcript";
import { persistRetainedThrough, toCodes } from "@oh-my-pi/pi-coding-agent/hindsight/retain-entry";
import { cfgHindsightRetainEveryNTurns } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMnemopiRetainEveryNTurns } from "@oh-my-pi/pi-coding-agent/mnemopi/settings";
import {
	RESUME_RECORD_MAX_BYTES,
	RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
	RESUME_RECORD_PRE_CUT_ENTRY_BYTES,
	readResumeRecord,
	recordWithinCap,
} from "@oh-my-pi/pi-coding-agent/session/resume-record";
import type { CompactionEntry, ResumeRecord } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { coalesceStoredSessionLines } from "@oh-my-pi/pi-coding-agent/session/session-entry-ranges";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeReducerState } from "@oh-my-pi/pi-coding-agent/session/session-reducers";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type PackedOriginBuckets,
	USAGE_ORIGIN_STORED_BYTES,
	unpackOrigins,
	usageReducer,
} from "@oh-my-pi/pi-coding-agent/session/session-usage";
import {
	TURN_PERSISTENCE_STORED_MAX_BYTES,
	turnPersistenceReducer,
} from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { logger, stringifyDeepJson, TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { replayControlPatchFile } from "./resume-replay/controls";
import {
	declarationMismatch,
	declaredAsHead,
	PLUGIN_REDUCERS,
	type PluginSizeFixtureResult,
	pluginSizeReceipt,
	rowFaults,
} from "./resume-replay/plugin-size-fixture";

const START = Date.parse("2026-12-01T00:00:00.000Z");
const SIZE_FIXTURE = path.join(import.meta.dir, "resume-replay/plugin-size-fixture.ts");
const SIZE_PLUGINS = (process.env.OMP_TEST_RESUME_EXTENSIONS ?? "").split(path.delimiter).filter(Boolean);
const SIZE_CONTROL = process.env.OMP_TEST_REPLAY_CONTROL ?? "";
const SIZE_RECEIPT = process.env.OMP_TEST_RESUME_SIZE_RECEIPT;
afterEach(() => setSystemTime());

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-5",
		stopReason: "stop",
		timestamp: Date.now(),
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
		},
	};
}

/** The record's bytes as `buildResumeRecord` measures them. */
const writerBytes = (record: unknown) => Buffer.byteLength(stringifyDeepJson(record) ?? "", "utf8");

async function pluginSizeFixture(
	mode: "source" | "five-day" | "declarations",
	plugins: readonly string[] = SIZE_PLUGINS,
	control = SIZE_CONTROL,
) {
	using dir = TempDir.createSync("@omp-plugin-record-size-");
	const root = dir.path();
	const child = Bun.spawn([process.execPath, SIZE_FIXTURE, mode, root, ...plugins], {
		cwd: root,
		env: {
			PATH: process.env.PATH ?? "",
			LANG: process.env.LANG ?? "C.UTF-8",
			HOME: path.join(root, "home"),
			TMPDIR: path.join(root, "tmp"),
			XDG_CONFIG_HOME: path.join(root, "config"),
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
			XDG_CACHE_HOME: path.join(root, "cache"),
			OMP_CONFIG_ROOT: path.join(root, "config"),
			PI_CODING_AGENT_DIR: path.join(root, "agent"),
			DISPATCH_STATE_DIR: path.join(root, "dispatch"),
			LEGION_STATE_DIR: path.join(root, "legion-state"),
			LEGION_WORKSPACE: root,
			OMP_TEST_REPLAY_CONTROL: control,
			...(process.env.OMP_TEST_REPLAY_SMOKE === "1" && { OMP_TEST_REPLAY_SMOKE: "1" }),
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		signal: AbortSignal.timeout(mode === "source" ? 55_000 : 295_000),
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exitCode };
}

function assertPluginSizeFixture(result: PluginSizeFixtureResult, hours: number) {
	expect(result.hours).toBe(hours);
	expect(result.cards).toBe(hours * 12);
	expect(result.turns).toBe(hours * 4);
	expect(result.people).toBe(hours);
	expect(result.commands).toBe(hours);
	expect(result.writes).toBe(hours);
	expect(result.phaseStalls).toBe(hours * 2);
	expect(result.legacyGateEntries).toBe(hours);
	expect(result.legacyGateRecordEntries).toBe(0);
	expect(result.legacyGatePayloadBytes).toBe(hours * 2_500);
	expect(result.followChanges).toBe(Math.floor((hours + 4) / 6));
	expect(result.phaseReminders).toBe(result.followChanges);
	expect(result.vendorExposures).toBe(result.followChanges);
	expect(result.todoLists).toBe(hours / 4);
	expect(result.rows).toHaveLength(hours / 4);
	expect(result.rows.map((row, index) => rowFaults(row, index, result))).toEqual(result.rows.map(() => []));
}

describe("the actual-plugin record size fixture", () => {
	it("refuses to generate acceptance records without both actual plugin declarations", async () => {
		const run = await pluginSizeFixture("source", []);
		expect(run.exitCode).toBe(1);
		expect(JSON.parse(run.stdout)).toEqual({ failure: "plugin-input" });
	});

	describe("takes plugins only from a checkout that pins the rules a run used, and records the tree it saw", () => {
		/** Git with no configuration but this checkout's, so no pod setting or hook changes a commit. */
		const git = (cwd: string, ...args: string[]) =>
			$`git -c user.name=fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false ${args}`
				.cwd(cwd)
				.env({ PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
				.quiet();
		const patchFile = replayControlPatchFile("legion-phase-stall-removed");
		/**
		 * Stand-in pi-envoy and pi-legion entries under `root`, neither of which loads as a plugin; pi-legion's holds the
		 * lines the phase-stall control's one hunk changes, at the line it names.
		 */
		const standIns = async (root: string) => {
			const lines = (await Bun.file(patchFile).text()).split("\n");
			const hunk = lines.findIndex(line => line.startsWith("@@ "));
			const start = Number(/^@@ -(\d+)/.exec(lines[hunk]!)![1]);
			const changed = lines
				.slice(hunk + 1)
				.filter(line => line.startsWith(" ") || line.startsWith("-"))
				.map(line => line.slice(1));
			const plugins = ["pi-envoy/extensions/envoy.ts", "pi-legion/extensions/legion.ts"].map(file =>
				path.join(root, "packages", file),
			);
			await Bun.write(plugins[0]!, "export default function plugin() {}\n");
			const before = Array.from({ length: start - 1 }, (_, n) => `// ${n + 1}`);
			await Bun.write(plugins[1]!, `${[...before, ...changed].join("\n")}\n`);
			return plugins;
		};
		const committed = async (root: string) => {
			const plugins = await standIns(root);
			await git(root, "init", "-q");
			await git(root, "add", "-A");
			await git(root, "commit", "-qm", "plugins");
			return plugins;
		};
		const controlCommit = async (root: string) => {
			const plugins = await committed(root);
			await git(
				root,
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"replay control legion-phase-stall-removed",
				"-m",
				`Replay-Control: legion-phase-stall-removed\nReplay-Control-Patch: ${"0".repeat(64)}`,
			);
			return plugins;
		};
		const verifiedControl = async (root: string) => {
			const plugins = await committed(root);
			await git(root, "apply", patchFile);
			await git(root, "add", "-A");
			const digest = new Bun.CryptoHasher("sha256").update(await Bun.file(patchFile).bytes()).digest("hex");
			await git(
				root,
				"commit",
				"-q",
				"-m",
				"replay control legion-phase-stall-removed",
				"-m",
				`Replay-Control: legion-phase-stall-removed\nReplay-Control-Patch: ${digest}`,
			);
			return plugins;
		};

		const planted = { control: { name: "legion-phase-stall-removed" } };
		it.each([
			["outside any Git checkout", standIns, "", "plugin-tree-unknown", { commit: null }],
			[
				"with a change not committed",
				async (root: string) => {
					const plugins = await committed(root);
					await Bun.write(path.join(root, "packages/pi-legion/extensions/extra.ts"), "export {};\n");
					return plugins;
				},
				"",
				"plugin-tree-unclean",
				{ clean: false },
			],
			["at a control commit when no control is named", controlCommit, "", "control-commit-unexpected", planted],
			[
				"without the commit of the control named",
				committed,
				"legion-phase-stall-removed",
				"control-commit-missing",
				{ clean: true, control: null },
			],
			[
				"at a commit that is not its control's patch",
				controlCommit,
				"legion-phase-stall-removed",
				"control-patch-unverified",
				planted,
			],
			[
				"at the verified commit of the control named, going on to load the plugins",
				verifiedControl,
				"legion-phase-stall-removed",
				"plugin-load",
				{ clean: true, control: { name: "legion-phase-stall-removed", patch: "verified" } },
			],
			["under a control that removes no plugin reducer", committed, "range-from-zero", "control-unsupported", null],
			["under a control the harness does not define", committed, "no-such-control", "control-unknown", null],
		] as const)("%s", async (_name, setup, control, failure, legion) => {
			using dir = TempDir.createSync("@omp-plugin-tree-");
			const plugins = await setup(dir.path());
			const run = await pluginSizeFixture("source", plugins, control);
			expect(run.exitCode).toBe(1);
			const receipt = pluginSizeReceipt(run.stdout, control, plugins);
			expect(receipt.failure).toBe(failure);
			if (legion === null) expect(receipt.trees).toBeNull();
			else expect(receipt.trees?.legion).toMatchObject(legion);
		});
	});

	const declared = (ids: readonly string[]) => new Map(ids.map(id => [id, {}]));
	const registered = (ids: readonly string[]) =>
		ids.map(id => ({ id, owner: `/legion/${id}.ts`, moduleHash: "0".repeat(64) }));

	it("accepts the head's plugin reducers less exactly the one a control removes", () => {
		const stall = "pi-legion.phase-stall";
		const less = PLUGIN_REDUCERS.filter(id => id !== stall);
		const lessAnother = less.filter(id => id !== "pi-legion.trial-journal");
		const extra = [...PLUGIN_REDUCERS, "pi-envoy.extra"];
		expect(declaredAsHead(declared(PLUGIN_REDUCERS), registered(PLUGIN_REDUCERS), [])).toBe(true);
		expect(declaredAsHead(declared(less), registered(less), [stall])).toBe(true);
		// The removed reducer still declared, or still registered.
		expect(declaredAsHead(declared(PLUGIN_REDUCERS), registered(PLUGIN_REDUCERS), [stall])).toBe(false);
		expect(declaredAsHead(declared(less), registered(PLUGIN_REDUCERS), [stall])).toBe(false);
		// Another reducer gone too, or gone with no control.
		expect(declaredAsHead(declared(lessAnother), registered(lessAnother), [stall])).toBe(false);
		expect(declaredAsHead(declared(less), registered(less), [])).toBe(false);
		// A reducer the head does not declare, or one registered without its module's hash.
		expect(declaredAsHead(declared(extra), registered(extra), [])).toBe(false);
		const unhashed = registered(PLUGIN_REDUCERS).map(item =>
			item.id === stall ? { ...item, moduleHash: undefined } : item,
		);
		expect(declaredAsHead(declared(PLUGIN_REDUCERS), unhashed, [])).toBe(false);
	});

	it("names the reducers that Legion declares and the harness does not expect, and those it expects and Legion lacks", () => {
		const stall = "pi-legion.phase-stall";
		const ids = [...PLUGIN_REDUCERS.filter(id => id !== "pi-envoy.stale-asks"), "pi-envoy.extra"];
		const lines = (removed: readonly string[]) =>
			declarationMismatch(declared(ids), registered(ids), removed).split("\n");
		expect(lines([])).toContain("Declared by Legion, not expected by the harness: pi-envoy.extra");
		expect(lines([])).toContain("Expected by the harness, not declared by Legion: pi-envoy.stale-asks");
		// A checkout that still declares the reducer its control removes.
		expect(lines([stall])).toContain(`Declared by Legion, not expected by the harness: ${stall}, pi-envoy.extra`);
	});

	it.skipIf(SIZE_PLUGINS.length === 0 || SIZE_CONTROL !== "")(
		"declarations: takes the actual plugins with no control and with one that leaves them whole, not with one that removes a reducer they declare",
		async () => {
			for (const control of ["", "range-from-zero"]) {
				expect(await pluginSizeFixture("declarations", SIZE_PLUGINS, control)).toEqual({
					stdout: "",
					stderr: "",
					exitCode: 0,
				});
			}
			const refused = await pluginSizeFixture("declarations", SIZE_PLUGINS, "legion-phase-stall-removed");
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr).toContain("Declared by Legion, not expected by the harness: pi-legion.phase-stall\n");
		},
		180_000,
	);

	it.skipIf(SIZE_PLUGINS.length === 0)(
		"source fixture: preserves plugin reads and legacy none rules at the first four-hour cut",
		async () => {
			const run = await pluginSizeFixture("source");
			expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
			assertPluginSizeFixture(JSON.parse(run.stdout) as PluginSizeFixtureResult, 4);
		},
		60_000,
	);
});

describe.skipIf(SIZE_PLUGINS.length === 0)(
	"the record of a 5-day long role session at 12 cards an hour, under the actual plugin rules",
	() => {
		it("keeps all 30 records with their id sets within the writer cap and preserves actual reader answers", async () => {
			const run = await pluginSizeFixture("five-day");
			const receipt = pluginSizeReceipt(run.stdout, SIZE_CONTROL, SIZE_PLUGINS);
			if (SIZE_RECEIPT) await Bun.write(SIZE_RECEIPT, `${JSON.stringify(receipt)}\n`);
			console.log(`PLUGIN_RECORD_SIZE ${JSON.stringify(receipt)}`);
			expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
			assertPluginSizeFixture(JSON.parse(run.stdout) as PluginSizeFixtureResult, 120);
		}, 300_000);
	},
);

describe("the cap the writer uses", () => {
	/** The `n`th of a fixed sequence of UUIDs: entry ids are their last 8 characters. */
	const fixedUuid = (n: number): `${string}-${string}-${string}-${string}-${string}` =>
		`00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

	/**
	 * A session whose record carries one unruled entry with `pad` characters, compacted at a fixed time, with the same
	 * entry ids every time. The record's compressed reducer states hold entry ids, and their stored size moves by a
	 * base64 step or two with the ids, so two sessions with random ids differ by a few bytes besides the pad.
	 */
	function padded(pad: number) {
		setSystemTime(new Date(START));
		let next = 0;
		const ids = spyOn(crypto, "randomUUID").mockImplementation(() => fixedUuid(next++));
		try {
			const s = SessionManager.inMemory();
			s.appendCustomEntry("rv3.unruled-pad", { pad: "p".repeat(pad) });
			const kept = s.appendMessage({ role: "user", content: "kept", timestamp: START });
			const id = s.appendCompaction("c", undefined, kept, 1);
			return (s.getEntry(id) as CompactionEntry).resume;
		} finally {
			ids.mockRestore();
		}
	}

	let warn: Mock<typeof logger.warn>;
	beforeEach(() => {
		warn = spyOn(logger, "warn");
	});
	afterEach(() => warn.mockRestore());
	/** The warnings the writer gave for records past the cap, as `[message, details]`. */
	const capWarnings = () => warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction"));

	it("is 262,144 bytes: at it the record is whole, one byte over it goes without its id set, then is left out", () => {
		expect(RESUME_RECORD_MAX_BYTES).toBe(262_144);
		const base = writerBytes(padded(1000));
		const exact = 1000 + (RESUME_RECORD_MAX_BYTES - base);
		const atCap = padded(exact);
		expect(writerBytes(atCap)).toBe(RESUME_RECORD_MAX_BYTES);
		expect(atCap?.ids).toBeDefined();
		expect(capWarnings()).toEqual([]);
		const over = padded(exact + 1);
		expect(over).toBeDefined();
		expect(over?.ids).toBeUndefined();
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction resume record written without its id set: the id set takes it past its size cap",
		]);
		expect(capWarnings()[0]?.[1]).toMatchObject({
			bytes: RESUME_RECORD_MAX_BYTES + 1,
			capBytes: RESUME_RECORD_MAX_BYTES,
		});
		const idBytes = writerBytes(atCap) - writerBytes({ ...atCap, ids: undefined });
		expect(padded(exact + idBytes + 10)).toBeUndefined();
		expect(capWarnings().map(([message]) => message)).toEqual([
			"Compaction resume record written without its id set: the id set takes it past its size cap",
			"Compaction written without its resume record: the record passes its size cap",
		]);
	});

	it("marks a compaction whose record passes it, and builds no record past it at two later compactions", () => {
		setSystemTime(new Date(START));
		const s = SessionManager.inMemory();
		const turns = (round: number) => {
			for (let index = 0; index < 20; index++) {
				// Unruled entries are copied wherever they lie: 20 of them pass the cap.
				s.appendCustomEntry("rv3.unruled-pad", { pad: `${round}/${index} `.padEnd(14_000, "p") });
				s.appendMessage({ role: "user", content: `request ${round}/${index}`, timestamp: START });
				s.appendMessage(assistant(`reply ${round}/${index}`));
			}
			return s.appendMessage({ role: "user", content: `kept ${round}`, timestamp: START });
		};
		const step = usageReducer.step;
		let folded = 0;
		const steps = spyOn(usageReducer, "step").mockImplementation((state, entry, context) => {
			folded++;
			step(state, entry, context);
		});
		try {
			const builds: { compaction: CompactionEntry; folded: number }[] = [];
			for (const round of [1, 2, 3]) {
				const kept = turns(round);
				folded = 0;
				const id = s.appendCompaction(`c${round}`, undefined, kept, 1);
				builds.push({ compaction: s.getEntry(id) as CompactionEntry, folded });
			}
			const [first] = builds;
			for (const { compaction, folded } of builds) {
				expect(readResumeRecord(compaction)).toBeUndefined();
				expect(compaction.resumeLeftOut).toEqual({
					reason: "size",
					sessionId: s.getSessionId(),
					rules: first!.compaction.resumeLeftOut!.rules,
					reducers: first!.compaction.resumeLeftOut!.reducers,
					host: first!.compaction.resumeLeftOut!.host,
					cause: "copies",
					compactionId: first!.compaction.id,
				});
				// The first build folds no reducer once its copies pass the cap; the later two build nothing.
				expect(folded).toBe(0);
			}
			expect(capWarnings().map(([message]) => message)).toEqual([
				"Compaction written without its resume record: the record passes its size cap",
				"Compaction written without its resume record: an earlier compaction's record passed its size cap",
				"Compaction written without its resume record: an earlier compaction's record passed its size cap",
			]);
			const [details] = capWarnings().map(([, detail]) => detail as { bytes: number; kinds: string[] });
			// Past the cap the build copies nothing more and sums the stored size of every copy left in the span.
			const pads = s
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === "rv3.unruled-pad")
				.slice(0, 20);
			const padBytes = pads.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
			expect(details!.bytes).toBeGreaterThan(RESUME_RECORD_MAX_BYTES);
			expect(Math.abs(details!.bytes - padBytes)).toBeLessThanOrEqual(pads.length);
			expect(details!.kinds[0]).toStartWith("custom:rv3.unruled-pad (");
		} finally {
			steps.mockRestore();
		}
	});
});

describe("the record's growth with the entries before its cut and with its window", () => {
	/** The last turns before the cut: the window of the default memory settings (3 retain turns, 2 overlap, 1 more). */
	const LAST_TURNS = 6;
	/**
	 * The memory modes the case runs in, each with the default settings but for its backend and retain mode, and a
	 * Mnemopi session whose retains never ran (no cursor, as with `mnemopi.autoRetain` off).
	 */
	const MODES = [
		"memory-off",
		"hindsight-full-session",
		"hindsight-last-turn",
		"hindsight-append",
		"mnemopi",
		"mnemopi-unretained",
	] as const;
	type Mode = (typeof MODES)[number];
	/** The scope the Hindsight records name: a state's for bank `bank` on the default server. */
	const HINDSIGHT_SCOPE = JSON.stringify(["hindsight", "http://localhost:8888", "bank", []]);
	/** The scope a Mnemopi retain cursor names. */
	const MNEMOPI_SCOPE = JSON.stringify(["mnemopi", "memory.db", "bank"]);

	let settingsDir: TempDir | undefined;
	afterEach(() => {
		resetSettingsForTest();
		settingsDir?.removeSync();
		settingsDir = undefined;
	});

	/** This thread's settings for `mode`, the same for every session of a case; none for memory off. */
	async function initMode(mode: Mode): Promise<void> {
		resetSettingsForTest();
		if (mode === "memory-off") return;
		settingsDir = TempDir.createSync("@omp-record-growth-settings-");
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: mode.startsWith("mnemopi")
				? { "memory.backend": "mnemopi" }
				: { "memory.backend": "hindsight", "hindsight.retainMode": mode.slice("hindsight-".length) },
		});
	}

	/**
	 * What `mode`'s retains write into the session: every `cadence` user turns, its default, `entries` records. An
	 * `append` retain writes its claim and, once the bank answers, its marker; a `last-turn` retain its marker; a
	 * Mnemopi retain its cursor. A `full-session` retain writes none.
	 */
	function retainsOf(mode: Mode): { cadence: number; entries: number } | undefined {
		if (mode === "hindsight-append") return { cadence: cfgHindsightRetainEveryNTurns.default, entries: 2 };
		if (mode === "hindsight-last-turn") return { cadence: cfgHindsightRetainEveryNTurns.default, entries: 1 };
		if (mode === "mnemopi") return { cadence: cfgMnemopiRetainEveryNTurns.default, entries: 1 };
		return undefined;
	}

	interface Generated {
		/** The record the compaction's stored line holds, if any. */
		record: ResumeRecord | undefined;
		/** Characters of tool-result text before the cut. */
		toolResultChars: number;
	}

	/**
	 * A session written through `SessionManager` on file storage under `mode`'s settings, so its window items carry their
	 * stored line ranges as a production record's do, and the record its compaction stores, read back from the
	 * compaction's stored line. `beforeCut` entries come before the kept request the compaction keeps from: a model
	 * change, a few request/reply entries that make the count exact, filler turns (a request, a reply with one tool
	 * call, its result of `resultChars` characters, and a reply; each reply with usage, as a model's reply has), then
	 * {@link LAST_TURNS} last turns, each a request, `toolCalls` tool calls with their results, and a reply. After every
	 * `cadence`-th turn, counted back from the last one so that every size ends the same way, come the records `mode`'s
	 * retains write ({@link retainsOf}).
	 */
	async function generatedSession(
		mode: Mode,
		beforeCut: number,
		toolCalls: number,
		resultChars = 9,
	): Promise<Generated> {
		using dir = TempDir.createSync("@omp-record-growth-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			manager.appendModelChange("anthropic/claude-opus-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const retains = retainsOf(mode);
			const lastTurnEntries = 2 + 2 * toolCalls;
			const entriesOf = (fillerTurns: number) => {
				const turns = fillerTurns + LAST_TURNS;
				const retained = retains ? Math.floor((turns - 1) / retains.cadence) + 1 : 0;
				return 1 + 4 * fillerTurns + LAST_TURNS * lastTurnEntries + retained * (retains?.entries ?? 0);
			};
			let fillerTurns = 0;
			while (entriesOf(fillerTurns + 1) <= beforeCut) fillerTurns++;
			const turns = fillerTurns + LAST_TURNS;
			let userTurns = 0;
			let toolResultChars = 0;
			const request = (content: string) => {
				userTurns++;
				return manager.appendMessage({ role: "user", content, timestamp: Date.now() });
			};
			const calling = (text: string): string => {
				// An Anthropic-shaped tool call id.
				const id = `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
				const reply: AssistantMessage = {
					...assistant(text),
					content: [
						{ type: "text", text },
						{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } },
					],
					stopReason: "toolUse",
				};
				manager.appendMessage(reply);
				return id;
			};
			const result = (id: string, text: string) => {
				toolResultChars += text.length;
				manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text", text }],
					isError: false,
					timestamp: Date.now(),
				});
			};
			for (let n = 0; n < beforeCut - entriesOf(fillerTurns); n++) {
				if (n % 2 === 0) request(`request ${n}`);
				else manager.appendMessage(assistant(`reply ${n}`));
			}
			const document = appendDocumentId(manager.getSessionId(), HINDSIGHT_SCOPE);
			let firstUser: string | undefined;
			for (let turn = 1; turn <= turns; turn++) {
				const last = turn - fillerTurns - 1;
				const user = request(last < 0 ? `filler request ${turn}` : `last request ${last}`);
				firstUser ??= user;
				if (last < 0) {
					const id = calling(`calling ${turn}`);
					result(id, resultChars === 9 ? "the notes" : `notes ${turn} `.padEnd(resultChars, "n"));
				} else {
					for (let call = 0; call < toolCalls; call++) result(calling(`calling ${call}`), "the notes");
				}
				const answer = manager.appendMessage(assistant(last < 0 ? `filler reply ${turn}` : `last reply ${last}`));
				if (!retains || (turns - turn) % retains.cadence !== 0) continue;
				if (mode === "hindsight-append") {
					const operation = crypto.randomUUID();
					persistAppendClaim(manager, {
						version: 1,
						scopeCodes: toCodes(HINDSIGHT_SCOPE),
						documentCodes: toCodes(document),
						operationCodes: toCodes(operation),
						lastEntryCodes: toCodes(answer),
						firstEntryCodes: toCodes(firstUser),
						replace: false,
						parts: [`turns through ${turn}`],
						sourceTime: Date.now(),
						sessionIdCodes: toCodes(manager.getSessionId()),
						metadata: {},
						entities: [],
					});
					persistAppendMarker(manager, {
						version: 1,
						scopeCodes: toCodes(HINDSIGHT_SCOPE),
						documentCodes: toCodes(document),
						lastEntryCodes: toCodes(answer),
						lastOperationCodes: toCodes(operation),
						openOperationCodes: [],
						replaceNext: false,
						refused: false,
					});
				} else if (mode === "hindsight-last-turn") {
					persistRetainedThrough(manager, HINDSIGHT_SCOPE, answer, Date.now());
				} else {
					manager.appendCustomEntry(MNEMOPI_RETAIN_CURSOR_ENTRY_TYPE, { scope: MNEMOPI_SCOPE, userTurns });
				}
				firstUser = undefined;
			}
			// Every line is written, so the record's window items carry their stored ranges.
			await manager.flush();
			const kept = request("kept");
			const compactionId = manager.appendCompaction("summary", undefined, kept, 10);
			await manager.flush();
			const stored = (await Bun.file(file).text())
				.split("\n")
				.filter(text => text.includes(compactionId))
				.map(text => JSON.parse(text) as { type?: string; id?: string })
				.find((entry): entry is CompactionEntry => entry.type === "compaction" && entry.id === compactionId);
			return { record: stored?.resume, toolResultChars };
		} finally {
			await manager.close();
		}
	}

	async function generatedRecord(mode: Mode, beforeCut: number, toolCalls: number): Promise<ResumeRecord> {
		const { record } = await generatedSession(mode, beforeCut, toolCalls);
		if (!record) throw new Error(`Expected the ${mode} compaction of ${beforeCut} entries to carry its record`);
		return record;
	}

	/**
	 * What the case bounds of `record`, printed as one `RECORD_GROWTH` line as the measurement probe prints it: its
	 * counts, its bytes, `core.memory-transcript`'s and `core.turn-persistence`'s stored bytes, and `core.usage`'s origins
	 * with its stored bytes.
	 */
	function partsOf(mode: Mode, point: string, record: ResumeRecord) {
		const states: Record<string, { raw: number; stored: number }> = {};
		for (const [id, stored] of Object.entries(record.reducers.states)) {
			const raw = Bun.zstdDecompressSync(Buffer.from(stored, "base64")).byteLength;
			states[id] = { raw, stored: Buffer.byteLength(stored, "utf8") };
		}
		const { journal } = decodeReducerState(record.reducers, memoryTranscriptReducer.id) as { journal: unknown[] };
		const { origins: packed } = decodeReducerState(record.reducers, usageReducer.id) as {
			origins: PackedOriginBuckets;
		};
		const origins =
			Object.keys(unpackOrigins(packed.older) ?? {}).length + Object.keys(unpackOrigins(packed.newer) ?? {}).length;
		const parts = {
			series: "generated",
			mode,
			point,
			entriesBeforeCut: record.entryCount,
			windowEntries: journal.length,
			recordBytes: writerBytes(record),
			idSet: { count: record.ids?.count ?? 0, bytes: record.ids ? writerBytes(record.ids) : 0 },
			states,
			usageOrigins: { count: origins, bytes: writerBytes(packed) },
		};
		console.log(`RECORD_GROWTH ${JSON.stringify(parts)}`);
		return {
			...parts,
			memory: states[memoryTranscriptReducer.id]!.stored,
			filters: states[turnPersistenceReducer.id]!.stored,
			usage: { origins, stored: states[usageReducer.id]!.stored },
		};
	}

	for (const mode of MODES) {
		it(`${mode}: keeps its growth within the stated figures, under a quarter of its cap at 10,000 entries`, async () => {
			// The clock moves, as a real session's does: an earlier case of this file left it fixed.
			setSystemTime();
			await initMode(mode);
			const at100 = partsOf(mode, "pre-cut-100", await generatedRecord(mode, 100, 0));
			const at1000 = partsOf(mode, "pre-cut-1000", await generatedRecord(mode, 1_000, 0));
			const at10000 = partsOf(mode, "pre-cut-10000", await generatedRecord(mode, 10_000, 0));
			const wider = partsOf(mode, "window-tool-calls-4", await generatedRecord(mode, 1_000, 4));
			// The curve of record bytes against entries before the cut, one line a mode.
			console.log(
				`RECORD_GROWTH_CURVE ${JSON.stringify({
					mode,
					capBytes: RESUME_RECORD_MAX_BYTES,
					points: [at100, at1000, at10000].map(point => ({
						entriesBeforeCut: point.entriesBeforeCut,
						recordBytes: point.recordBytes,
					})),
				})}`,
			);
			// The last pair varies the window with the entries before the cut fixed. The memory transcript's state keeps
			// no frame of a window's entries, so neither the window nor the entries before the cut change its journal,
			// and its stored bytes stay within their stated spread. The id set and the turn-persistence filters fill
			// with the same count of entries either way, but each session has entry ids of its own, so their
			// compressed bytes differ by what those ids hash to, not by the window.
			expect(wider.entriesBeforeCut).toBe(at1000.entriesBeforeCut);
			expect(wider.idSet.count).toBe(at1000.idSet.count);
			for (const point of [at100, at10000, wider]) {
				expect(point.windowEntries).toBe(at1000.windowEntries);
				expect(Math.abs(point.memory - at1000.memory)).toBeLessThanOrEqual(
					RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
				);
			}
			// The turn-persistence filters are one fixed allowance, within their stated maximum at every size.
			for (const point of [at100, at1000, at10000, wider]) {
				expect(point.filters).toBeLessThanOrEqual(TURN_PERSISTENCE_STORED_MAX_BYTES);
			}
			expect(wider.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
				RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES +
					(wider.filters - at1000.filters) +
					Math.max(0, wider.idSet.bytes - at1000.idSet.bytes) +
					Math.max(0, wider.usage.stored - at1000.usage.stored),
			);
			expect(at10000.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
				RESUME_RECORD_PRE_CUT_ENTRY_BYTES * (at10000.entriesBeforeCut - at1000.entriesBeforeCut) +
					TURN_PERSISTENCE_STORED_MAX_BYTES +
					RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
			);
			// `core.usage` keeps the origins of its newest two buckets, each in at most the bytes session-usage.ts states.
			expect(at10000.usage.stored - at1000.usage.stored).toBeLessThanOrEqual(
				USAGE_ORIGIN_STORED_BYTES * (at10000.usage.origins - at1000.usage.origins),
			);
			// Room for long sessions: a record past its cap means a full open on every resume.
			expect(at10000.recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 4);
		}, 600_000);
	}

	/**
	 * A Hindsight `append` session as a long-running role writes one: one user turn, whose append (its claim, and a
	 * marker with the document's entity union) left the scope's position at its reply, then `entries` entries of tool
	 * calls, their results and replies with no user turn among them, and a compaction that keeps from the next user
	 * turn. The record the compaction's stored line holds.
	 */
	async function stretchRecord(entries: number): Promise<ResumeRecord> {
		using dir = TempDir.createSync("@omp-record-stretch-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			manager.appendModelChange("anthropic/claude-opus-4-5");
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			const first = manager.appendMessage({ role: "user", content: "the one request", timestamp: Date.now() });
			const answer = manager.appendMessage(assistant("the first reply"));
			const common = {
				version: 1 as const,
				scopeCodes: toCodes(HINDSIGHT_SCOPE),
				documentCodes: toCodes(appendDocumentId(manager.getSessionId(), HINDSIGHT_SCOPE)),
				lastEntryCodes: toCodes(answer),
			};
			const operation = crypto.randomUUID();
			persistAppendClaim(manager, {
				...common,
				operationCodes: toCodes(operation),
				firstEntryCodes: toCodes(first),
				replace: true,
				parts: ["the first turn"],
				sourceTime: Date.now(),
				sessionIdCodes: toCodes(manager.getSessionId()),
				metadata: {},
				entities: [],
			});
			persistAppendMarker(manager, {
				...common,
				lastOperationCodes: toCodes(operation),
				openOperationCodes: [],
				replaceNext: false,
				refused: false,
				entities: [],
				entityClaims: 1,
			});
			for (let call = 0; 3 * (call + 1) <= entries; call++) {
				const id = `toolu_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
				manager.appendMessage({
					...assistant(`calling ${call}`),
					content: [
						{ type: "text", text: `calling ${call}` },
						{ type: "toolCall", id, name: "read", arguments: { path: "notes.md" } },
					],
					stopReason: "toolUse",
				});
				manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "read",
					content: [{ type: "text", text: "the notes" }],
					isError: false,
					timestamp: Date.now(),
				});
				manager.appendMessage(assistant(`reply ${call}`));
			}
			await manager.flush();
			const kept = manager.appendMessage({ role: "user", content: "the next request", timestamp: Date.now() });
			const compactionId = manager.appendCompaction("summary", undefined, kept, 10);
			await manager.flush();
			const stored = (await Bun.file(file).text())
				.split("\n")
				.filter(text => text.includes(compactionId))
				.map(text => JSON.parse(text) as { type?: string; id?: string })
				.find((entry): entry is CompactionEntry => entry.type === "compaction" && entry.id === compactionId);
			if (!stored?.resume) throw new Error(`Expected the compaction after ${entries} entries to carry its record`);
			return stored.resume;
		} finally {
			await manager.close();
		}
	}

	it("hindsight-append, every user turn and no overlap: one user turn followed by 1,000 and by 10,000 entries keeps its growth within the stated figures", async () => {
		setSystemTime();
		resetSettingsForTest();
		settingsDir = TempDir.createSync("@omp-record-growth-settings-");
		await Settings.init({
			agentDir: settingsDir.path(),
			inMemory: true,
			overrides: {
				"memory.backend": "hindsight",
				"hindsight.retainMode": "append",
				"hindsight.retainEveryNTurns": 1,
				"hindsight.retainOverlapTurns": 0,
			},
		});
		const at1000 = partsOf("hindsight-append", "stretch-1000", await stretchRecord(1_000));
		const at10000 = partsOf("hindsight-append", "stretch-10000", await stretchRecord(10_000));
		// The stretch since the scope's position is a stored position, not frames: the memory transcript's state stays
		// within its spread, and the record within the per-entry figure of the other states.
		expect(Math.abs(at10000.memory - at1000.memory)).toBeLessThanOrEqual(
			RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
		);
		expect(at10000.recordBytes - at1000.recordBytes).toBeLessThanOrEqual(
			RESUME_RECORD_PRE_CUT_ENTRY_BYTES * (at10000.entriesBeforeCut - at1000.entriesBeforeCut) +
				TURN_PERSISTENCE_STORED_MAX_BYTES +
				RESUME_RECORD_MEMORY_TRANSCRIPT_SPREAD_BYTES,
		);
		expect(at10000.recordBytes).toBeLessThan(RESUME_RECORD_MAX_BYTES / 4);
	}, 600_000);

	it("hindsight-append: a session with 20 MB of tool results before the cut keeps its record, within its cap and the memory range limit", async () => {
		setSystemTime();
		await initMode("hindsight-append");
		const warn = spyOn(logger, "warn");
		try {
			const { record, toolResultChars } = await generatedSession("hindsight-append", 2_000, 0, 50_000);
			expect(toolResultChars).toBeGreaterThan(20_000_000);
			expect(warn.mock.calls.filter(([message]) => String(message).startsWith("Compaction"))).toEqual([]);
			expect(record).toBeDefined();
			expect(recordWithinCap(record!)).toBe(record);
			const state = decodeReducerState(record!.reducers, memoryTranscriptReducer.id) as MemoryTranscriptState;
			// The lines a read takes by id (pending records and entity unions, with their digests, and the patches that
			// name them) fit one read; every other item is a position a stream starts at.
			const read = Object.entries(state.items).filter(
				([id, item]) => item.digest !== undefined || state.mutations.some(mutation => mutation.id === id),
			);
			const plan = coalesceStoredSessionLines(
				read.map(([, item]) => item.line!),
				MEMORY_TRANSCRIPT_RANGE_GAP,
			);
			console.log(
				`APPEND_20MB ${JSON.stringify({
					toolResultChars,
					recordBytes: writerBytes(record),
					rangeBytes: plan.bytes,
					items: Object.keys(state.items).length,
				})}`,
			);
			expect(plan.bytes).toBeLessThanOrEqual(MEMORY_TRANSCRIPT_RANGE_LIMIT);
		} finally {
			warn.mockRestore();
		}
	}, 600_000);
});
