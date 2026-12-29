/**
 * The rows of LINUX-2309's round-9 triage of the member (53d7e365) for Kimi K3.1 Pro's blocking finding 3 (review
 * comment 44983280): a turn an extension asks for (`sendCustomMessage` / `pi.sendMessage` with `triggerTurn`) that a
 * fail-closed usage policy refuses before any request must reject with the stop the run's route hook gives when no
 * route may serve (`no_route`), and keep the message for the next turn. Each row drives a production entry point
 * (the session's `sendCustomMessage`; an extension's `pi.sendMessage` through the RPC host's extension actions) and
 * asserts what the caller sees. ba438879, the code before the member, runs the same rows as their control; the
 * outcome-only row asserts what the code before the member answers too.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	OK,
	OPUS_ROUTE,
	routesOf,
	SOL_ROUTE,
	settle,
	stopOfError,
	storedOnBranch,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-rows-round9-stops" });

const SOL_TO_OPUS = { [SOL_ROUTE]: [OPUS_ROUTE] };
const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };
const PROBE = "act on the probe";

/** Every account of every provider has spent its usage: a fail-closed policy refuses to spend it. */
function usageDepleted(): void {
	vi.spyOn(rows.authStorage.health, "model").mockResolvedValue({
		state: "depleted",
		accounts: [{ credentialId: 1, credentialType: "oauth", state: "depleted" }],
	});
}

describe("c-member-tests rows: review round 9 of the member (53d7e365), stops", () => {
	it("round 9, Kimi finding 3 (reject an extension's triggerTurn with the fail-closed no_route stop): with every route's usage depleted under the fail-closed policy, sendCustomMessage with triggerTurn sends nothing, rejects with ModelCooldownError whose stop is no_route naming Sol, not retryable, and the message stays in the session", async () => {
		const { live, requests } = rows.session({
			model: rows.sol,
			chains: SOL_TO_OPUS,
			settings: FAIL_CLOSED,
			answer: () => OK,
		});
		usageDepleted();

		const sent = await settle(
			live.sendCustomMessage({ customType: "probe", content: PROBE, display: false }, { triggerTurn: true }),
		);
		await live.waitForIdle();
		const stop = stopOfError(sent.error);

		expect({
			requests: routesOf(requests),
			resolved: sent.value,
			rejectedWith: sent.error instanceof Error ? sent.error.name : undefined,
			stop: stop && { code: stop.code, retryable: stop.retryable, route: stop.route },
			kept: live.messages.some(message => message.role === "custom" && message.customType === "probe"),
			stored: storedOnBranch(live, PROBE),
		}).toEqual({
			requests: [],
			resolved: undefined,
			rejectedWith: "ModelCooldownError",
			stop: { code: "no_route", retryable: false, route: SOL_ROUTE },
			kept: true,
			stored: true,
		});
	});

	it("round 9, Kimi finding 3 (reject an extension's triggerTurn with the fail-closed no_route stop), outcome only: an extension's pi.sendMessage with triggerTurn, while a fail-closed usage policy refuses every route, sends nothing, and the host reports the failed send", async () => {
		let probe: (() => Promise<void>) | undefined;
		// The extension asks for a turn; how its own send settles is the member's API (round 6, finding 12: before the
		// member it returns nothing), so this row reads only what the host reports.
		const triggersATurn: ExtensionFactory = pi => {
			probe = async () => {
				try {
					await pi.sendMessage({ customType: "probe", content: PROBE, display: false }, { triggerTurn: true });
				} catch {
					// The host reports a failed send; the row reads that report.
				}
			};
		};
		const { live, requests } = await rows.start(
			{ model: rows.sol, extensions: [triggersATurn] },
			{ "retry.modelFallback": true, "retry.fallbackChains": SOL_TO_OPUS, ...FAIL_CLOSED },
		);
		// The RPC and print hosts' extension actions.
		const reported: string[] = [];
		await initializeExtensions(live, {
			mode: "rpc",
			drainSends: false,
			reportSendError: action => reported.push(action),
			reportRuntimeError: () => {},
		});
		usageDepleted();

		await probe!();
		await live.waitForIdle();

		expect({ requests: routesOf(requests), reported }).toEqual({ requests: [], reported: ["extension_send"] });
	});
});
