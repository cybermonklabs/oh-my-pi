/**
 * A reply the process's cooldown guard held is written to the session. The guard reads the route's cooldown before
 * every send of a call, the sends a provider retries itself included (the Anthropic provider's own 429 loop), so a call
 * can be held after it already sent: a sibling session of the tree failed on the same route and cooled it while this
 * call retried. That reply is then the end of a request that went out, and its time and error belong in the session
 * file as every failed reply's do. As before, the turn goes on on the next model of the chain, and the reply reaches
 * neither that request nor the stored branch, also after a reload.
 *
 * The control is a 429 the provider returned: the session writes that reply today.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { modelCooldownHoldMessage } from "@oh-my-pi/pi-coding-agent/session/model-cooldown-guard";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	lastAssistant,
	OK,
	OPUS_ROUTE,
	reopen,
	requestText,
	routeOf,
	routesOf,
	SOL_ROUTE,
	storedOnBranch,
	turn,
	useRouteRows,
} from "./helpers/model-route-rows";

const rows = useRouteRows({ name: "model-route-held-call-record" });

const OPUS_TO_SOL = { [OPUS_ROUTE]: [SOL_ROUTE] };
const WALKS = { "retry.rateLimitWalksChain": true };
const RATE_LIMIT =
	"429 rate_limit_error: This request would exceed your organization's rate limit of 10,000,000 input tokens per minute";
const HOLD_PREFIX = "The route is cooling; no request goes to ";
const NOTICE_TYPE = "held-call-row-after";
const NOTICE = "A row an extension saved right after the held reply.";

const dirs: TempDir[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) dir.removeSync();
});

/** A file-backed session manager, so a test can read its file as a new process would. */
function fileBacked(): SessionManager {
	const dir = TempDir.createSync("@pi-held-call-record-");
	dirs.push(dir);
	return SessionManager.create(dir.join("work"), dir.join("sessions"));
}

/** The ids of the stored replies whose error text starts with `prefix`, on the branch or off it. */
function storedFailures(sessionManager: SessionManager, prefix: string): string[] {
	return sessionManager
		.getEntries()
		.flatMap(entry =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.errorMessage?.startsWith(prefix) === true
				? [entry.id]
				: [],
		);
}

/** The ids of the entries on the stored branch. */
function branchIds(sessionManager: SessionManager): string[] {
	return sessionManager.getBranchView().map(entry => entry.id);
}

/**
 * Opus's first request: while it retried a 429, a sibling session of the tree failed on Opus and cooled it (and each
 * of `alsoCooling`), so the guard held its next send, and the call ended with the hold's text, as pi-ai's providers
 * end it. Every other request is served.
 */
function heldOnOpus(onHeld: () => void = () => {}, alsoCooling: string[] = []) {
	return (model: Model, attempt: number): MockResponse => {
		if (routeOf(model) !== OPUS_ROUTE || attempt !== 1) return OK;
		const cause = `error: ${RATE_LIMIT}`;
		const untilMs = Date.now() + 60_000;
		for (const route of [OPUS_ROUTE, ...alsoCooling]) rows.registry.suppressSelector(route, untilMs, cause);
		onHeld();
		return { stopReason: "error", errorMessage: modelCooldownHoldMessage(OPUS_ROUTE, untilMs, cause) };
	};
}

describe("a failed reply a walk leaves is written to the session", () => {
	it("control: a 429 the provider returned is written, and the turn goes on on Sol", async () => {
		const { live, requests, sessionManager } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: WALKS,
			answer: (model: Model, attempt: number): MockResponse =>
				routeOf(model) === OPUS_ROUTE && attempt === 1 ? { stopReason: "error", errorMessage: RATE_LIMIT } : OK,
		});

		await turn(live, "Review this change");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(storedFailures(sessionManager, "429")).toHaveLength(1);
		expect(lastAssistant(live)?.stopReason).toBe("stop");
	}, 30_000);

	it("a reply the guard held after its call had sent is written, and the turn goes on on Sol without it", async () => {
		const { live, requests, sessionManager } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: WALKS,
			answer: heldOnOpus(),
		});

		await turn(live, "Review this change");

		// The walk is as before: the turn goes on on Sol, and the held reply reaches neither its request nor the branch.
		expect(routesOf(requests)).toEqual([OPUS_ROUTE, SOL_ROUTE]);
		expect(requestText(requests[1])).not.toContain(HOLD_PREFIX);
		expect(storedOnBranch(live, HOLD_PREFIX)).toBe(false);
		expect(lastAssistant(live)?.stopReason).toBe("stop");
		// The record: the held reply is in the session file, once.
		expect(storedFailures(sessionManager, HOLD_PREFIX)).toHaveLength(1);
	}, 30_000);

	it("a stop before the walk's next request leaves the held reply in the file once", async () => {
		// The walk's next request starts after a scheduled 1 ms wait; the test holds that wait and stops the turn in it.
		let heldReturned = false;
		const waiting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
			options?.signal?.throwIfAborted();
			if (!heldReturned || delayMs !== 1) return;
			heldReturned = false;
			waiting.resolve();
			await release.promise;
		});
		const { live, requests, sessionManager } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: WALKS,
			sessionManager: fileBacked(),
			answer: heldOnOpus(() => {
				heldReturned = true;
			}),
		});

		const running = turn(live, "Review this change");
		await waiting.promise;
		live.abortRetry();
		release.resolve();
		await running;

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		expect(storedFailures(sessionManager, HOLD_PREFIX)).toHaveLength(1);
		expect(storedFailures(await reopen(sessionManager), HOLD_PREFIX)).toHaveLength(1);
	}, 30_000);

	it("a turn the walk ends with nothing after the held reply does not bring the reply back on a reload", async () => {
		// Sol cools too, past retry.maxDelayMs, so the walk stops on the cooldown and writes nothing after the held reply.
		const { live, requests, sessionManager } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: { ...WALKS, "retry.maxDelayMs": 50 },
			sessionManager: fileBacked(),
			answer: heldOnOpus(undefined, [SOL_ROUTE]),
		});

		await turn(live, "Review this change");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		const [held] = storedFailures(sessionManager, HOLD_PREFIX);
		expect(held).toBeDefined();
		expect(branchIds(sessionManager)).not.toContain(held);
		const reopened = await reopen(sessionManager);
		expect(storedFailures(reopened, HOLD_PREFIX)).toEqual([held!]);
		expect(branchIds(reopened)).not.toContain(held);
	}, 30_000);

	it("a row saved right after the held reply stays on the branch, after the discard marker, on a reload", async () => {
		// An extension's message saved as the held reply is written (`pi.sendMessage` while idle saves it so): the drop
		// moves the branch past the reply and keeps that row, and the walk then stops on Sol's cooldown.
		const sessionManager = fileBacked();
		const append = sessionManager.appendMessage.bind(sessionManager);
		let noticeSaved = false;
		// The session exists only once `rows.session` returns; the spy reads it when the turn runs.
		const holder: { session?: { agent: { appendMessage(message: AgentMessage): void } } } = {};
		vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
			const id = append(message);
			if (!noticeSaved && message.role === "assistant" && message.errorMessage?.startsWith(HOLD_PREFIX)) {
				noticeSaved = true;
				const timestamp = Date.now();
				holder.session?.agent.appendMessage({
					role: "custom",
					customType: NOTICE_TYPE,
					content: NOTICE,
					display: true,
					details: undefined,
					timestamp,
				});
				sessionManager.appendCustomMessageEntry(NOTICE_TYPE, NOTICE, true, undefined, undefined, timestamp);
			}
			return id;
		});
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: { ...WALKS, "retry.maxDelayMs": 50 },
			sessionManager,
			answer: heldOnOpus(undefined, [SOL_ROUTE]),
		});
		holder.session = live;

		await turn(live, "Review this change");

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		const [held] = storedFailures(sessionManager, HOLD_PREFIX);
		expect(held).toBeDefined();
		const reopened = await reopen(sessionManager);
		const branch = reopened.getBranchView();
		expect(branch.map(entry => entry.id)).not.toContain(held);
		// The discard is recorded on the branch, without the reply's text, and the saved row follows it.
		const markerAt = branch.findIndex(
			entry =>
				entry.type === "branch_summary" &&
				(entry.details as { kind?: string; discardedEntryId?: string } | undefined)?.discardedEntryId === held,
		);
		expect(markerAt).toBeGreaterThanOrEqual(0);
		expect(JSON.stringify(branch[markerAt])).not.toContain(HOLD_PREFIX);
		const noticeAt = branch.findIndex(entry => entry.type === "custom_message" && entry.customType === NOTICE_TYPE);
		expect(noticeAt).toBeGreaterThan(markerAt);
	}, 30_000);

	it("a write that throws while the walk drops the held reply ends the retry, so the prompt returns", async () => {
		// The write of the marker that moves the branch past the held reply throws. (A flush of the marker that fails
		// later does not stop the walk: model-route-held-call-no-flush-wait.test.ts.)
		const sessionManager = SessionManager.inMemory();
		vi.spyOn(sessionManager, "discardEntry").mockImplementation(() => {
			throw new Error("ENOSPC: no space left on device");
		});
		const { live, requests } = rows.session({
			model: rows.opus,
			chains: OPUS_TO_SOL,
			settings: { ...WALKS, "retry.maxDelayMs": 50 },
			sessionManager,
			answer: heldOnOpus(undefined, [SOL_ROUTE]),
		});
		const retryEnds: string[] = [];
		live.subscribe(event => {
			if (event.type === "auto_retry_end") retryEnds.push(String(event.finalError));
		});

		await turn(live, "Review this change").catch(() => undefined);

		expect(routesOf(requests)).toEqual([OPUS_ROUTE]);
		expect(retryEnds).toHaveLength(1);
		expect(retryEnds[0]).toStartWith(HOLD_PREFIX);
	}, 30_000);
});
