/**
 * Round-12 rows of the trace replay and the live trace.
 * - S: a background child one minimizer segment starts writes while the next segment runs; its assignment is recorded.
 * - L: lineage losses that grow while the root waits move the trace revision, so a poller reads the new notice.
 * - R: a session store the system refuses to read reads "could not be read", and the next seek loads the history.
 * - F: a read fault is told by the native error's code, never by its text: a damaged trailer under a file name that
 *   holds OS-error text reads damaged, and the card does not load it again.
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { RunTrace, Shell, ShellHistoryReplay } from "@oh-my-pi/pi-natives";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import type { DescribeContext, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { readShellHistory, rebuildShellHistory } from "@oh-my-pi/pi-tui/tools/shell-viz";
import { type ShellTrace, type ShellVizPresentation, shellTraceReplayNotice } from "@oh-my-pi/pi-wire";
import { sessionArtifactPath } from "../../src/modes/controllers/tool-call-block";
import { ArtifactManager } from "../../src/session/artifacts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "bash-trace-r12-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

async function seal(command: string, history: string, index: string) {
	const trace = new RunTrace(command, { historyPath: history, indexPath: index, maxBytes: 0 });
	const run = await new Shell().run({ command, cwd: path.dirname(history), trace }, () => {});
	expect(run.exitCode).toBe(0);
	const length = Number(trace.sealHistory());
	const stored = JSON.parse(trace.snapshot()) as ShellTrace;
	return { length, stored };
}

const cx: DescribeContext = { cols: 80, dark: true, reduceMotion: true, supports: () => true, feature: () => false };
function presentation(node: NativeNode): ShellVizPresentation | undefined {
	if (node.k === "shell") return node.p?.presentation;
	for (const child of node.c ?? []) {
		const value = "k" in child ? child : child.describe?.(cx);
		const shown = value && presentation(value);
		if (shown) return shown;
	}
	return undefined;
}

interface CardFixture {
	component: ToolExecutionComponent;
	lookups(): number;
	nextRender(): Promise<void>;
}

/** A bash card whose result keeps the newest 16 events of `stored`; its paths resolve through `resolve`. */
function card(
	command: string,
	stored: ShellTrace,
	urls: { traceArtifact: string; traceIndex: string },
	resolve: (url: string) => Promise<string | null>,
): CardFixture {
	let lookups = 0;
	let next = Promise.withResolvers<void>();
	const component = new ToolExecutionComponent(
		"bash",
		{ command },
		{
			useBuiltInRenderer: true,
			showImages: false,
			artifactPath: url => {
				lookups++;
				return resolve(url);
			},
		},
		undefined,
		{
			requestRender() {
				next.resolve();
				next = Promise.withResolvers<void>();
			},
			requestComponentRender() {},
			resetDisplay() {},
			terminal: { rows: 24 },
		} as never,
	);
	component.updateResult(
		{
			content: [{ type: "text", text: "done" }],
			details: { trace: { ...stored, history: stored.history?.slice(-16) }, ...urls },
		},
		false,
	);
	return { component, lookups: () => lookups, nextRender: () => next.promise };
}

async function until(host: CardFixture, accept: (p: ShellVizPresentation) => boolean, what: string) {
	for (let i = 0; i < 20; i++) {
		const notified = host.nextRender();
		const result = presentation(host.component.describe(cx));
		if (result && accept(result)) return result;
		await Promise.race([notified, Bun.sleep(250)]);
	}
	const shown = presentation(host.component.describe(cx));
	throw new Error(
		`${what} did not appear: ${JSON.stringify({ length: shown?.timeline.length, message: shown?.message })}`,
	);
}

describe("S: a background child of one minimizer segment that writes during the next", () => {
	const late =
		'( sleep 0.3; SEG_LATE_ASSIGNMENT=executed; printf %s "$SEG_LATE_ASSIGNMENT" > seg-late-finished ) >/dev/null 2>&1 &';

	async function lateBackground(form: "semicolon" | "and", minimize: boolean) {
		const dir = fs.mkdtempSync(path.join(root, `s-${form}-${minimize ? "seg" : "one"}-`));
		const shell = new Shell(minimize ? { minimizer: { enabled: true } } : {});
		// An earlier call of the same session defines the helper, as an agent's earlier bash call can: a call of it is a
		// plain simple command, so the minimizer may split a chain around it.
		const defined = await shell.run({ command: `bgjob() { ${late} }`, cwd: dir, timeoutMs: 60_000 }, () => {});
		expect(defined.exitCode).toBe(0);
		const command = form === "semicolon" ? "bgjob; sleep 2" : "bgjob && sleep 2";
		const trace = new RunTrace(command);
		const result = await shell.run({ command, cwd: dir, trace, timeoutMs: 60_000 }, () => {});
		const finishedPath = path.join(dir, "seg-late-finished");
		for (let i = 0; i < 100 && !fs.existsSync(finishedPath); i++) await Bun.sleep(50);
		const snapshot = JSON.parse(trace.snapshot()) as ShellTrace;
		const history = snapshot.history ?? [];
		const segments = new Set(
			history.map(event => (event as { segment?: unknown }).segment).filter(segment => segment !== undefined),
		);
		return {
			exitCode: result.exitCode,
			finished: fs.existsSync(finishedPath) ? fs.readFileSync(finishedPath, "utf8") : undefined,
			segments: [...segments],
			assigns: history.filter(
				event => event.kind === "Assign" && (event as { name?: unknown }).name === "SEG_LATE_ASSIGNMENT",
			).length,
			lineageEventsDropped: snapshot.lineageEventsDropped,
			notice: shellTraceReplayNotice(snapshot) ?? "",
		};
	}

	for (const form of ["semicolon", "and"] as const) {
		it(`S-${form}: the child's assignment during the next segment is recorded`, async () => {
			const control = await lateBackground(form, false);
			const segmented = await lateBackground(form, true);
			console.log(`R12_S ${JSON.stringify({ form, control, segmented })}`);
			// Controls: the child ran its assignment in both runs; without the minimizer the trace records it; with it the
			// run was segmented.
			expect([control.exitCode, segmented.exitCode]).toEqual([0, 0]);
			expect([control.finished, segmented.finished]).toEqual(["executed", "executed"]);
			expect(control.assigns).toBe(1);
			if (segmented.segments.length < 2)
				throw new Error(`UNKNOWN: the minimizer run was not segmented: ${JSON.stringify(segmented.segments)}`);
			expect({ assigns: segmented.assigns, lineageEventsDropped: segmented.lineageEventsDropped }).toEqual({
				assigns: 1,
				lineageEventsDropped: undefined,
			});
		}, 120_000);
	}
});

describe("L: lineage losses while the root waits move the trace revision", () => {
	async function witness(iterations: number) {
		const dir = fs.mkdtempSync(path.join(root, `l-${iterations}-`));
		const pipeline = Array.from({ length: 10 }, () => ":").join(" | ");
		const command = `
			(
				: > child-started
				while [ ! -f start-late ]; do sleep 0.02; done
				LIVE_LATE_CHILD=executed
				printf '%s' "$LIVE_LATE_CHILD" > child-witness
				while [ ! -f finish ]; do sleep 0.02; done
			) & child=$!
			while [ ! -f child-started ]; do sleep 0.02; done
			i=0; while [ "$i" -lt ${iterations} ]; do ${pipeline}; i=$((i+1)); done
			: > parent-ready
			wait "$child"
		`;
		const trace = new RunTrace(command, {
			historyPath: path.join(dir, "trace.json"),
			indexPath: path.join(dir, "trace.index"),
			maxBytes: 0,
		});
		const run = new Shell().run({ command, cwd: dir, trace, timeoutMs: 150_000 }, () => {});
		try {
			const deadline = performance.now() + 120_000;
			while (!fs.existsSync(path.join(dir, "parent-ready"))) {
				if (performance.now() > deadline) throw new Error("UNKNOWN: the root never reached the gate");
				await setImmediate();
			}
			let before: ShellTrace;
			for (;;) {
				if (performance.now() > deadline) throw new Error("UNKNOWN: the root never reached wait");
				before = JSON.parse(trace.snapshot()) as ShellTrace;
				if (before.history?.some(e => e.kind === "CmdExpanded" && e.argv?.[0] === "wait")) break;
				await setImmediate();
			}
			const beforeVersion = trace.version();
			fs.writeFileSync(path.join(dir, "start-late"), "go");
			for (;;) {
				const text = fs.existsSync(path.join(dir, "child-witness"))
					? fs.readFileSync(path.join(dir, "child-witness"), "utf8")
					: undefined;
				if (text === "executed") break;
				if (performance.now() > deadline)
					throw new Error(`UNKNOWN: the child witness reads ${JSON.stringify(text)}`);
				await setImmediate();
			}
			// The poller (bash-executor) reads a snapshot only when the revision differs from its last reading.
			const afterVersion = trace.version();
			const after = JSON.parse(trace.snapshot()) as ShellTrace;
			return {
				beforeVersion,
				afterVersion,
				beforeDropped: Number(before.lineageEventsDropped ?? 0),
				afterDropped: Number(after.lineageEventsDropped ?? 0),
				lineageDropped: Number(after.lineageDropped ?? 0),
				lateEvent: after.history?.some(e => e.kind === "Assign" && e.name === "LIVE_LATE_CHILD") ?? false,
				rootEnded: after.history?.some(e => e.kind === "RunEnd" && e.vpid === after.rootVpid) ?? false,
				notice: shellTraceReplayNotice(after) ?? "",
			};
		} finally {
			fs.writeFileSync(path.join(dir, "start-late"), "go");
			fs.writeFileSync(path.join(dir, "finish"), "go");
			await run;
			trace.sealHistory();
		}
	}

	it("L: a new lineage loss notice moves the revision while the owning shell waits", async () => {
		// Control: under the lineage limit the late event folds and moves the revision.
		const control = await witness(3);
		console.log("R12_L_CONTROL", JSON.stringify(control));
		expect(control).toMatchObject({ rootEnded: false, lateEvent: true, afterDropped: 0 });
		expect(control.afterVersion).toBeGreaterThan(control.beforeVersion);
		const eviction = await witness(2100);
		console.log("R12_L_EVICTION", JSON.stringify(eviction));
		expect(eviction).toMatchObject({ rootEnded: false, lateEvent: false });
		if (eviction.lineageDropped === 0) throw new Error("UNKNOWN: the run evicted no lineage entry");
		expect(eviction.afterDropped).toBeGreaterThan(eviction.beforeDropped);
		expect(eviction.notice).toContain("lineage limit");
		expect(eviction.afterVersion).toBeGreaterThan(eviction.beforeVersion);
	}, 300_000);
});

describe("R: a session store the system refuses to read", () => {
	it("R: reads could-not-be-read while refused, and the next seek loads every event once access returns", async () => {
		const dir = fs.mkdtempSync(path.join(root, "r-"));
		const manager = new ArtifactManager(dir);
		const trace = await manager.allocatePath("bash-trace");
		const index = await manager.allocatePath("bash-trace-index");
		const command = "for i in {1..160}; do echo $i; done";
		const { stored, length } = await seal(command, trace.path, index.path);
		expect(length).toBeGreaterThan(500);
		const urls = { traceArtifact: `artifact://${trace.id}`, traceIndex: `artifact://${index.id}` };
		// The production resolver over the production store.
		const session = { getArtifactPath: (id: string) => manager.getPath(id) };
		const existing = card(command, stored, urls, url => sessionArtifactPath(session, url));
		try {
			let lookup: unknown;
			let refused: ShellVizPresentation;
			fs.chmodSync(dir, 0o000);
			try {
				const denied = await fsp.readdir(dir).then(
					() => undefined,
					(error: NodeJS.ErrnoException) => error.code,
				);
				if (denied !== "EACCES") throw new Error(`UNKNOWN: chmod 000 did not refuse the read (${denied})`);
				lookup = await sessionArtifactPath(session, urls.traceArtifact).then(
					found => ({ resolved: found }),
					(error: NodeJS.ErrnoException) => ({ rejected: error.code }),
				);
				existing.component.shellVizAction("reset");
				refused = await until(
					existing,
					p => /missing|could not be read|damaged/.test(p.message ?? ""),
					"the refusal",
				);
			} finally {
				fs.chmodSync(dir, 0o700);
			}
			const refusal = {
				lookup,
				message: refused.message,
				length: refused.timeline.length,
				lookups: existing.lookups(),
			};
			console.log("R12_R_REFUSED", JSON.stringify(refusal));
			// Control: with access back, a new card loads every event.
			const control = card(command, stored, urls, url => sessionArtifactPath(session, url));
			try {
				control.component.shellVizAction("seek:1");
				const loaded = await until(control, p => p.timeline.length === length, "the control's load");
				expect(loaded.timeline.length).toBe(length);
			} finally {
				control.component.dispose();
			}
			existing.component.shellVizAction("seek:1");
			const retried =
				existing.lookups() > 2
					? await until(existing, p => p.timeline.length === length, "the retried load").catch(() =>
							presentation(existing.component.describe(cx)),
						)
					: presentation(existing.component.describe(cx));
			const observed = {
				lookup: refusal.lookup,
				refusedNotice: /could not be read/.test(refusal.message ?? ""),
				refusedLength: refusal.length,
				length: retried?.timeline.length,
				lookups: existing.lookups(),
			};
			console.log("R12_R_RETRY", JSON.stringify({ ...observed, message: retried?.message }));
			expect(observed).toEqual({
				lookup: { rejected: "EACCES" },
				refusedNotice: true,
				refusedLength: 16,
				length,
				lookups: 4,
			});
		} finally {
			existing.component.dispose();
		}
	}, 120_000);
});

describe("F: a read fault is told by the error's code, never its text", () => {
	it("F: a damaged trailer under a name holding OS-error text reads damaged; a missing file reads unreadable", async () => {
		const dir = fs.mkdtempSync(path.join(root, "f-"));
		const history = path.join(dir, "trace.json");
		const index = path.join(dir, "trace.index");
		const { stored } = await seal("echo once", history, index);
		const missing = path.join(dir, "missing.json");
		const broken = path.join(dir, "broken.json");
		const named = path.join(dir, "inbox (os error 2).json");
		const truncated = fs.readFileSync(history, "utf8").slice(0, -2);
		fs.writeFileSync(broken, truncated);
		fs.writeFileSync(named, truncated);
		const code = (open: () => unknown) => {
			try {
				open();
				return "opened";
			} catch (error) {
				return (error as { code?: unknown }).code;
			}
		};
		const rejected = (open: () => Promise<unknown>) =>
			open().then(
				() => "opened",
				error => (error as { code?: unknown }).code,
			);
		const codes = {
			missing: code(() => new ShellHistoryReplay(missing, index)),
			named: code(() => new ShellHistoryReplay(named, index)),
			namedRebuilt: await rejected(() => ShellHistoryReplay.open(named, index)),
			missingRebuilt: await rejected(() => ShellHistoryReplay.open(missing, null)),
		};
		const kinds = {
			plain: readShellHistory(broken, index, stored).kind,
			missing: readShellHistory(missing, index, stored).kind,
			named: readShellHistory(named, index, stored).kind,
			namedRebuilt: (await rebuildShellHistory(named, index, stored)).kind,
		};
		console.log("R12_F_KINDS", JSON.stringify({ codes, kinds }));
		expect({ codes, kinds }).toEqual({
			codes: {
				missing: "TRACE_UNREADABLE",
				named: "TRACE_DAMAGED",
				namedRebuilt: "TRACE_DAMAGED",
				missingRebuilt: "TRACE_UNREADABLE",
			},
			kinds: { plain: "damaged", missing: "unreadable", named: "damaged", namedRebuilt: "damaged" },
		});
	}, 60_000);

	it("F-card: the card holds damage under such a name and loads an unreadable artifact again", async () => {
		const dir = fs.mkdtempSync(path.join(root, "f-card-"));
		const history = path.join(dir, "trace.json");
		const index = path.join(dir, "trace.index");
		const command = "for i in {1..40}; do echo $i; done";
		const { stored } = await seal(command, history, index);
		const named = path.join(dir, "inbox (os error 2).json");
		fs.writeFileSync(named, fs.readFileSync(history, "utf8").slice(0, -2));
		const urls = { traceArtifact: "artifact://1", traceIndex: "artifact://2" };
		const watch = async (artifact: string) => {
			const host = card(command, stored, urls, async url => (url === urls.traceIndex ? index : artifact));
			try {
				host.component.shellVizAction("seek:1");
				const first = await until(host, p => /damaged|could not be read/.test(p.message ?? ""), "the fault");
				const afterFirst = host.lookups();
				host.component.shellVizAction("seek:2");
				await Bun.sleep(100);
				const again = presentation(host.component.describe(cx));
				return { message: first.message, lookups: [afterFirst, host.lookups()], againMessage: again?.message };
			} finally {
				host.component.dispose();
			}
		};
		const damaged = await watch(named);
		// Control: an artifact that is gone between the lookup and the open reads unreadable, and loads again.
		const gone = await watch(path.join(dir, "gone.json"));
		console.log("R12_F_CARD", JSON.stringify({ damaged, gone }));
		expect({
			damaged: (damaged.message ?? "").startsWith("The trace artifact is damaged: "),
			damagedLookups: damaged.lookups,
			gone: (gone.message ?? "").startsWith("The trace artifact could not be read: "),
			goneLookups: gone.lookups,
		}).toEqual({ damaged: true, damagedLookups: [2, 2], gone: true, goneLookups: [2, 4] });
	}, 60_000);
});
