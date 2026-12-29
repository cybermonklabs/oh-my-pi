/**
 * Model-route regression tests (round 7) that hold how a
 * turn ends for the caller that asked for it: findings 18 to 20 and earlier finding 15, each named after it
 * (`round 7, finding N (...)`). Each row drives a production entry point (startup's extension initialization,
 * the extension API as an extension calls it, a triggerTurn aside, print mode) and fails at e23d9142 for the
 * reason its finding gives. ba438879, the code before the member, runs the same rows as their control.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { EXTENSION_HANDLER_TIMEOUT_MS } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as telemetryExport from "@oh-my-pi/pi-coding-agent/telemetry-export";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	HOUR_MS,
	lastRouteStopOf,
	OK,
	OPUS_ROUTE,
	requestText,
	SOL_ROUTE,
	seedTurns,
	settle,
	stopOfError,
	stopOfEvent,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round7-stops" });

const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

/** The image an extension's message carries: its normalization is the await {@link holdImageNormalization} holds. */
const PIXEL: ImageContent = { type: "image", data: "iVBORw0KGgo=r7stops", mimeType: "image/png" };

/** Cools both routes of the chain until an hour from now, past `retry.maxDelayMs`; returns that deadline. */
function coolEveryRoute(): number {
	const cooldownEnd = Date.now() + HOUR_MS;
	rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
	rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);
	return cooldownEnd;
}

/**
 * Whether `predicate` holds within `ms`. Polled on the real clock: the session's runs wait on real timers, so
 * fake timers would stop them, and a row must see a run that never starts as `false`, not hang.
 */
async function eventually(predicate: () => boolean, ms = 3_000): Promise<boolean> {
	const end = performance.now() + ms;
	while (!predicate()) {
		if (performance.now() > end) return false;
		await Bun.sleep(20);
	}
	return true;
}

/**
 * Holds the normalization of {@link PIXEL} (`normalizeModelContextImages`, which a custom message's images go
 * through before it is queued or prompted) until `release()`. Other images, and prompts without any, pass.
 */
function holdImageNormalization(): { reached: () => boolean; release: () => void } {
	const gate = Promise.withResolvers<void>();
	let reached = false;
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (images?.some(image => image.data === PIXEL.data)) {
			reached = true;
			await gate.promise;
		}
		return images;
	});
	return { reached: () => reached, release: () => gate.resolve() };
}

/** What print mode writes to stdout and stderr. */
function capturePrintOutput(): { stdout: string[]; stderr: string[] } {
	vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
	const stdout: string[] = [];
	const stderr: string[] = [];
	const capture = (into: string[], args: unknown[]): boolean => {
		into.push(String(args[0]));
		// Print mode waits on each stdout write's callback before it returns.
		const callback = args.at(-1);
		if (typeof callback === "function") callback();
		return true;
	};
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => capture(stdout, args));
	vi.spyOn(process.stderr, "write").mockImplementation((...args: unknown[]) => capture(stderr, args));
	return { stdout, stderr };
}

/**
 * An extension's `pi.sendMessage` with `triggerTurn` and an image, in RPC mode's startup. While its image is
 * normalizing, another prompt runs while Sol cools past the bound (no fallback); the cooldown then ends and the
 * image is ready, so the extension's own turn goes out.
 */
async function sendWhileAnotherPromptStops() {
	const PROBE = "The extension's request, with a screenshot";
	let send: (() => unknown) | undefined;
	const sendsAProbe: ExtensionFactory = pi => {
		send = () =>
			pi.sendMessage(
				{ customType: "probe", content: [{ type: "text" as const, text: PROBE }, PIXEL], display: false },
				{ triggerTurn: true },
			);
	};
	const { live, requests } = await rows.start({ model: rows.sol, extensions: [sendsAProbe] });
	// The RPC and print hosts' extension actions; a failed send is reported to the host.
	const reported: string[] = [];
	await initializeExtensions(live, {
		mode: "rpc",
		drainSends: false,
		reportSendError: (action, error) => reported.push(`${action}: ${error.message}`),
		reportRuntimeError: () => {},
	});
	const cooldownEnd = Date.now() + HOUR_MS;
	rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
	const held = holdImageNormalization();

	// What `pi.sendMessage` returns: a promise at e23d9142, nothing at ba438879.
	const returned = send!();
	const sent = settle(Promise.resolve(returned));
	const reached = await eventually(() => held.reached());
	await turn(live, "Another prompt");
	const otherStop = lastRouteStopOf(live);
	clockAt(cooldownEnd + 1_000);
	held.release();
	const outcome = await sent;
	await live.waitForIdle();
	return { PROBE, requests, reported, returned, outcome, reached, otherStop };
}

describe("model-route rows: review round 7, the blocked turn's ending", () => {
	it(
		"round 7, finding 18 (break the startup-handler delivery cycle): a resources_discover handler that awaits pi.sendMessage before it returns its skill directory finishes inside the handler timeout, its skill is the session's, and its message is delivered",
		async () => {
			const NOTE = "Found a skill directory";
			const skills = TempDir.createSync("@pi-model-route-rows-r7f18-");
			rows.onCleanup(() => skills.removeSync());
			fs.mkdirSync(path.join(skills.path(), "announced-skill"));
			fs.writeFileSync(
				path.join(skills.path(), "announced-skill", "SKILL.md"),
				"---\nname: announced-skill\ndescription: Contributed by a resources_discover handler that announces it first.\n---\n\nbody\n",
			);
			// The extension tells the session what it found, then returns the directory.
			const announcesItsSkill: ExtensionFactory = pi => {
				pi.on("resources_discover", async () => {
					await pi.sendMessage({ customType: "announced-skill", content: NOTE, display: false });
					return { skillPaths: [skills.path()] };
				});
			};
			// Startup discovers skills (no fixed list), so a handler's directory reaches the session's skills.
			const { live } = await rows.start({ model: rows.sol, extensions: [announcesItsSkill], skills: undefined });
			const runtimeErrors: string[] = [];
			const startedAt = performance.now();
			// Print and RPC modes' startup: `session_start`, then the startup `resources_discover` round.
			await initializeExtensions(live, {
				reportSendError: () => {},
				reportRuntimeError: error => runtimeErrors.push(`${error.event}: ${error.error}`),
			});
			const elapsedMs = performance.now() - startedAt;

			expect(runtimeErrors).toEqual([]);
			expect(elapsedMs).toBeLessThan(EXTENSION_HANDLER_TIMEOUT_MS);
			expect(live.skills.map(skill => skill.name)).toContain("announced-skill");
			expect(
				live.messages.some(message => message.role === "custom" && message.customType === "announced-skill"),
			).toBe(true);
		},
		EXTENSION_HANDLER_TIMEOUT_MS + 20_000,
	);

	describe("round 7, finding 19 (report the stop for the extension's own run)", () => {
		it("an extension's awaited pi.sendMessage with triggerTurn resolves once its own turn was answered, though another prompt was stopped while the send's image was normalizing", async () => {
			const run = await sendWhileAnotherPromptStops();

			expect(run.reached).toBe(true);
			// The send's result is a promise the extension can await.
			expect(run.returned).toBeInstanceOf(Promise);
			// The other prompt's run was stopped; the extension's own turn went out and was answered.
			expect(run.otherStop?.code).toBe("model_cooldown");
			expect(run.requests.some(request => requestText(request).includes(run.PROBE))).toBe(true);
			expect(stopOfError(run.outcome.error)).toBeUndefined();
			expect(run.outcome.error).toBeUndefined();
		}, 20_000);

		it("outcome only: the host reports no failed sendMessage for an extension's triggerTurn send whose turn was answered, though another prompt ran while the send's image was normalizing", async () => {
			const run = await sendWhileAnotherPromptStops();

			expect(run.reached).toBe(true);
			expect(run.requests.some(request => requestText(request).includes(run.PROBE))).toBe(true);
			// Print mode writes a reported send as `Extension sendMessage failed: ...` on stderr.
			expect(run.reported).toEqual([]);
		}, 20_000);
	});

	it("round 7, finding 20 (do not publish a terminal end while an admitted aside can still start): a triggerTurn aside sent as a prompt's run starts, whose image is still normalizing when that run ends blocked, runs after it, and no agent_end before the aside's run is terminal", async () => {
		const ASIDE = "An aside with a screenshot";
		const cooldownEnd = coolEveryRoute();
		const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
		// What a UI or RPC client reads off each run: its start, and whether its end is terminal (`agent_end`, emitted
		// only once nothing can resume the run) or not (`agent_pause`, a loop that stops while the run goes on).
		const timeline: string[] = [];
		live.subscribe(event => {
			if (event.type === "agent_start") timeline.push("start");
			else if (event.type === "agent_pause") timeline.push("end");
			else if (event.type === "agent_end") timeline.push("terminal end");
		});
		const held = holdImageNormalization();
		// An extension's triggerTurn aside, sent as the prompt's run starts: it is admitted at once, and its
		// image normalization outlasts the run.
		let aside: Promise<{ value?: boolean; error?: unknown }> | undefined;
		const unsubscribe = live.agent.subscribe(event => {
			if (event.type !== "agent_start" || aside) return;
			aside = settle(
				live.sendCustomMessage(
					{ customType: "probe-aside", content: [{ type: "text" as const, text: ASIDE }, PIXEL], display: false },
					{ deliverAs: "aside", triggerTurn: true },
				),
			);
		});
		rows.onCleanup(() => {
			unsubscribe();
		});

		const prompted = await settle(live.prompt("Every route cools"));
		await live.waitForIdle();
		const reached = held.reached();
		// The image is ready after the deadline: the aside's own run can go out.
		clockAt(cooldownEnd + 1_000);
		held.release();
		// What the aside's own send settles with is finding 19's question, not this row's.
		await aside;
		const asideRan = await eventually(() => requests.some(request => requestText(request).includes(ASIDE)));
		await live.waitForIdle();

		expect(reached).toBe(true);
		expect(prompted.error).toBeUndefined();
		expect(asideRan).toBe(true);
		// An end published terminal settles the work it ends: no run starts after it.
		expect(timeline.slice(0, timeline.lastIndexOf("start"))).not.toContain("terminal end");
		expect(timeline.at(-1)).toBe("terminal end");
	}, 20_000);

	describe("round 7, earlier finding 15 (make print mode report the outcome of this prompt)", () => {
		it("omp -p with a prompt no model receives, then a local extension command, on a session with an earlier answer: prints no earlier answer, and where no model received the prompt writes the stop's reason to stderr and exits 1", async () => {
			const output = capturePrintOutput();
			let noted = false;
			const notesLocally: ExtensionFactory = pi => {
				pi.registerCommand("note", {
					description: "Notes something without a turn",
					handler: async () => {
						noted = true;
					},
				});
			};
			const sessionManager = SessionManager.inMemory();
			seedTurns(sessionManager, rows.sol, 1);
			const { live, requests } = await rows.start({ model: rows.sol, sessionManager, extensions: [notesLocally] });
			rows.registry.suppressSelector(SOL_ROUTE, Date.now() + HOUR_MS);

			const exitCode = await runPrintMode(live, {
				mode: "text",
				initialMessage: "A prompt no model receives",
				messages: ["/note"],
			});
			const stdout = output.stdout.join("");
			const stderr = output.stderr.join("");

			expect(noted).toBe(true);
			// The earlier answer (`reply 0`) is not this invocation's.
			expect(stdout).not.toContain("reply 0");
			if (requests.length === 0) {
				// No model received the prompt: print mode says why, and fails.
				const stop = lastRouteStopOf(live);
				expect(stop?.code).toBe("model_cooldown");
				expect(stderr).toContain(stop?.reason ?? "the stop's reason");
				expect(exitCode).toBe(1);
			} else {
				// A model answered the prompt: print mode prints that answer.
				expect(stdout).toContain("ok");
				expect(exitCode).toBe(0);
			}
		});

		it("omp -p with a prompt no model receives, then a second prompt that runs once the cooldown has ended: prints the second prompt's answer and exits 0", async () => {
			const SECOND = "A second prompt, after the cooldown";
			const output = capturePrintOutput();
			const sessionManager = SessionManager.inMemory();
			seedTurns(sessionManager, rows.sol, 1);
			const { live, requests } = await rows.start(
				{ model: rows.sol, sessionManager },
				{},
				(_model, _attempt, context) => ({
					content: [
						JSON.stringify(context.messages.at(-1)).includes(SECOND) ? "the second prompt's answer" : "an answer",
					],
				}),
			);
			const cooldownEnd = Date.now() + HOUR_MS;
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			// The cooldown ends as the first prompt's run is stopped.
			live.subscribe(event => {
				if (event.type === "agent_end" && stopOfEvent(event)) clockAt(cooldownEnd + 1_000);
			});

			const exitCode = await runPrintMode(live, {
				mode: "text",
				initialMessage: "A prompt no model receives",
				messages: [SECOND],
			});
			const stdout = output.stdout.join("");

			expect(requests.some(request => requestText(request).includes(SECOND))).toBe(true);
			expect(stdout).toContain("the second prompt's answer");
			expect(stdout).not.toContain("reply 0");
			expect(exitCode).toBe(0);
		});
	});
});
