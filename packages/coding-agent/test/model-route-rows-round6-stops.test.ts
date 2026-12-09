/**
 * Model-route regression tests (round 6)
 * that hold how a turn the router blocks ends for the caller that asked for it: findings 12 to 15, each
 * named after it (`round 6, finding N (...)`). Each row drives a production entry point (the extension API
 * as an extension calls it, a file-backed session closed and opened again, RPC mode's `steer` and
 * `prompt`, a `triggerTurn` aside, print mode) and fails at 9aa51ddd for the reason its finding gives.
 */
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as telemetryExport from "@oh-my-pi/pi-coding-agent/telemetry-export";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	clockAt,
	expectCooldownStop,
	HOUR_MS,
	lastRouteStopOf,
	OK,
	OPUS_ROUTE,
	type RouteStopShape,
	requestText,
	routesOf,
	rpcPrompt,
	SOL_ROUTE,
	seedTurns,
	settle,
	stopOfError,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round6-stops" });

const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };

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

describe("model-route rows: review round 6, the blocked turn's ending", () => {
	it("round 6, finding 12 (deliver the stop to the extension that requested the turn): an extension's pi.sendMessage with triggerTurn, while every route cools past the bound, rejects with the retryable stop, its route and its deadline, and the host still reports the failure", async () => {
		const PROBE = "act on the probe";
		let probe: (() => Promise<{ delivered: boolean; stop?: RouteStopShape }>) | undefined;
		// The extension asks for a turn and reads what its send settles with.
		const triggersATurn: ExtensionFactory = pi => {
			probe = async () => {
				try {
					await pi.sendMessage({ customType: "probe", content: PROBE, display: false }, { triggerTurn: true });
					return { delivered: true };
				} catch (error) {
					return { delivered: false, stop: stopOfError(error) };
				}
			};
		};
		const { live, requests } = await rows.start(
			{ model: rows.sol, extensions: [triggersATurn] },
			{ "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS },
		);
		// The RPC and print hosts' extension actions.
		const reported: string[] = [];
		await initializeExtensions(live, {
			mode: "rpc",
			drainSends: false,
			reportSendError: action => reported.push(action),
			reportRuntimeError: () => {},
		});
		const cooldownEnd = Date.now() + HOUR_MS;
		rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd + 1_000);
		rows.registry.suppressSelector(OPUS_ROUTE, cooldownEnd);

		const outcome = await probe!();
		await live.waitForIdle();

		expect(routesOf(requests)).toEqual([]);
		expect(outcome.delivered).toBe(false);
		expectCooldownStop(outcome.stop, OPUS_ROUTE, cooldownEnd);
		expect(live.messages.some(message => message.role === "custom" && message.customType === "probe")).toBe(true);
		expect(reported).toEqual(["extension_send"]);
	});

	it("round 6, finding 13 (keep the first blocked prompt on disk or return it to the editor): a fresh persistent session's first prompt that no route can serve is in its file once the session is closed", async () => {
		const FIRST_PROMPT = "A first prompt no route can serve now";
		const dir = TempDir.createSync("@pi-model-route-rows-r6f13-");
		rows.onCleanup(() => dir.removeSync());
		const cooldownEnd = coolEveryRoute();
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			sessionManager,
			answer: () => OK,
		});

		await turn(live, FIRST_PROMPT);
		expect(routesOf(requests)).toEqual([]);
		expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, cooldownEnd);
		const file = sessionManager.getSessionFile();
		// Closing the session, as an exit does.
		await live.dispose();

		expect(file).toBeTruthy();
		expect(fs.existsSync(file!)).toBe(true);
		const reopened = await SessionManager.open(file!);
		rows.onCleanup(() => reopened.close());
		expect(JSON.stringify(reopened.buildSessionContext().messages)).toContain(FIRST_PROMPT);
	});

	describe("round 6, finding 14 (let a recovered idle session receive queued work)", () => {
		it("an RPC steer after the deadline of the route stop that ended the last run starts a run, and the steer reaches the provider", async () => {
			const STEER = "A steer after the deadline";
			const cooldownEnd = coolEveryRoute();
			const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
			await turn(live, "Every route cools");
			expect(routesOf(requests)).toEqual([]);
			expectCooldownStop(lastRouteStopOf(live), SOL_ROUTE, cooldownEnd);

			clockAt(cooldownEnd + 1_000);
			// RPC mode's `steer` command.
			await live.steer(STEER, undefined, { origin: "outside" });
			const started = await eventually(() => requests.length > 0);
			await live.waitForIdle();

			expect(started).toBe(true);
			expect(routesOf(requests)).toEqual([SOL_ROUTE]);
			expect(requestText(requests[0])).toContain(STEER);
			expect(live.queuedMessageCount).toBe(0);
		});

		it("a triggerTurn aside that arrives while a prompt's run chooses a route and is blocked: the run's end is terminal and the RPC session settles, and the aside reaches a request after the deadline", async () => {
			const ASIDE = "An aside sent while the run chose its route";
			const cooldownEnd = Date.now() + HOUR_MS;
			rows.registry.suppressSelector(SOL_ROUTE, cooldownEnd);
			const { live, requests } = rows.session({ model: rows.sol, chains: SOL_TO_OPUS, answer: () => OK });
			// What an RPC client waits on: whether each end is terminal, and `session_settled`. An `agent_end` is emitted
			// only once nothing can resume the run (terminal); a model loop that stops while the run goes on emits
			// `agent_pause` (not terminal).
			const terminalEnds: boolean[] = [];
			const settledFrames: string[] = [];
			const settleWatcher = new RpcSessionSettleWatcher(live, frame => settledFrames.push(frame.type));
			live.subscribe(event => {
				settleWatcher.observe(event);
				if (event.type === "agent_end") terminalEnds.push(true);
				else if (event.type === "agent_pause") terminalEnds.push(false);
			});
			// While the run reads Opus's key, an extension's triggerTurn aside arrives; Opus then has no key, so
			// the run is blocked on Sol's cooldown.
			let asideQueued = false;
			const getApiKey = rows.registry.getApiKey.bind(rows.registry);
			vi.spyOn(rows.registry, "getApiKey").mockImplementation(async (model, ...rest) => {
				if (asideQueued || model.provider !== "anthropic" || !live.agent.state.isStreaming) {
					return getApiKey(model, ...rest);
				}
				asideQueued = true;
				await live.sendCustomMessage(
					{ customType: "probe-aside", content: ASIDE, display: false },
					{ deliverAs: "aside", triggerTurn: true },
				);
				return undefined;
			});

			const prompted = await settle(rpcPrompt(live, "Every route cools"));
			await live.waitForIdle();
			const settled = await eventually(() => settledFrames.length > 0);

			expect(asideQueued).toBe(true);
			expect(routesOf(requests)).toEqual([]);
			expect(prompted.error).toBeUndefined();
			expect(prompted.value?.status).toBe("error");
			expect(prompted.value?.error?.code).toBe("model_cooldown");
			expect(prompted.value?.error?.route).toBe(SOL_ROUTE);
			expect(prompted.value?.error?.retryAtMs).toBe(cooldownEnd);
			// The run promised no resume it does not run: its last end is terminal, and the session settles.
			expect(terminalEnds.at(-1)).toBe(true);
			expect(settled).toBe(true);
			expect(live.isStreaming).toBe(false);

			clockAt(cooldownEnd + 1_000);
			await turn(live, "After the deadline");

			expect(requests.length).toBeGreaterThan(0);
			expect(new Set(routesOf(requests))).toEqual(new Set([SOL_ROUTE]));
			expect(requests.some(request => requestText(request).includes(ASIDE))).toBe(true);
		}, 20_000);
	});

	it("round 6, finding 15 (make print mode report the outcome of this prompt): omp -p on a session with an earlier answer, while every route cools past the bound, prints no answer, writes the stop's reason to stderr and exits non-zero", async () => {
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
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			seed: manager => seedTurns(manager, rows.sol, 1),
			answer: () => OK,
		});
		const cooldownEnd = coolEveryRoute();

		const exitCode = await runPrintMode(live, { mode: "text", initialMessage: "A prompt no model receives" });
		const stop = lastRouteStopOf(live);

		expect(routesOf(requests)).toEqual([]);
		expectCooldownStop(stop, SOL_ROUTE, cooldownEnd);
		// The earlier answer (`reply 0`) is not this prompt's.
		expect(stdout.join("")).not.toContain("reply 0");
		expect(stderr.join("")).toContain(stop?.reason ?? "the stop's reason");
		expect(exitCode).toBe(1);
	});
});
