import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { Model } from "@oh-my-pi/pi-ai";
import * as modelCallGuard from "@oh-my-pi/pi-ai/model-call-guard";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { LiveImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/live-service";
import { ProviderFileManager } from "@oh-my-pi/pi-coding-agent/blob-broker/provider-files";
import { ImageUrlService } from "@oh-my-pi/pi-coding-agent/blob-broker/service";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	anthropicWire,
	compactionMethods,
	fakeTransports,
	pauseUntilAWait,
	png,
	REMOTE_THEN_SOFT,
	seededExchanges,
	watchAttempts,
} from "./helpers/remote-compaction-rig";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const SIDE_QUESTION = "SIDE-QUESTION";
const ENDPOINT = "https://summaries.example.test/v1/compact";
/** No provider-native lane: a remote compaction with a configured endpoint sends its portable summary there. */
const GEMINI = getBundledModel("google", "gemini-2.5-flash") as Model;
const SONNET = getBundledModel("anthropic", "claude-sonnet-4-6") as Model;

afterEach(() => {
	vi.restoreAllMocks();
});

/** A `before_provider_request` hook that, once armed and when `reachable()` holds, asks for an ephemeral turn. */
function sideTurnHook(reachable: () => boolean) {
	const state: { armed: boolean; outcome?: string } = { armed: false };
	const hook: ExtensionFactory = pi =>
		pi.on("before_provider_request", async (_event, ctx) => {
			if (!state.armed || !reachable()) return;
			state.armed = false;
			try {
				await ctx.runEphemeralTurn!({ promptText: SIDE_QUESTION });
				state.outcome = "sent";
			} catch (error) {
				state.outcome = String(error);
			}
		});
	return { state, hook };
}

const reportNothing = { reportSendError: () => {}, reportRuntimeError: () => {} };

describe("a side turn the configured endpoint's payload hook starts during a remote compaction attempt", () => {
	it("(P26) is refused with the guarded error, and sends nothing", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-hooks-", { keys: ["google"] });
		const sends = fakeTransports();
		const watch = watchAttempts();
		const endpoint: boolean[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== ENDPOINT) throw new Error(`Unexpected request to ${url}`);
				endpoint.push(watch.current() !== undefined);
				return Response.json({ summary: "portable summary" });
			}),
		);
		const { state, hook } = sideTurnHook(() => watch.current() !== undefined);
		const session = await kit.start({
			model: GEMINI,
			sessionManager: seededExchanges(kit.dir.path(), GEMINI),
			settings: Settings.isolated({ ...REMOTE_THEN_SOFT, "compaction.remoteEndpoint": ENDPOINT }),
			extensions: [hook],
		});
		await initializeExtensions(session, reportNothing);
		state.armed = true;
		await session.compact().catch(() => undefined);
		// The hook ran for the endpoint's request inside the attempt.
		expect(state.armed).toBe(false);
		expect({
			side: sends.filter(send => send.text.includes(SIDE_QUESTION)).map(send => send.transport),
			outcome: state.outcome,
		}).toEqual({ side: [], outcome: expect.stringContaining("GuardedEphemeralTurnError") });
		// The endpoint gets the summary and its short form, both inside the attempt.
		expect({ endpoint, methods: compactionMethods(session.sessionManager) }).toEqual({
			endpoint: [true, true],
			methods: ["remote"],
		});
	});

	it("(P26) control: the same payload hook in an ordinary turn sends its side turn once", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-hooks-", { keys: ["anthropic"] });
		const wire = anthropicWire();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(input => {
				throw new Error(`Unexpected request to ${input instanceof Request ? input.url : String(input)}`);
			}),
		);
		const { state, hook } = sideTurnHook(() => true);
		const session = await kit.start({
			model: SONNET,
			sessionManager: seededExchanges(kit.dir.path(), SONNET),
			settings: Settings.isolated({ ...REMOTE_THEN_SOFT }),
			extensions: [hook],
		});
		await initializeExtensions(session, reportNothing);
		state.armed = true;
		await session.prompt("ORDINARY-TURN");
		expect(state.outcome).toBe("sent");
		expect(wire.filter(request => request.body.includes(SIDE_QUESTION)).map(request => request.transport)).toEqual([
			"plain",
		]);
	});
});

describe("the configured endpoint's payload hook during a remote compaction attempt", () => {
	const MARKER = "HOOK-BODY-MARKER";

	/**
	 * A Gemini session whose payload hook, during the attempt, returns a body of its own: the endpoint's payload with a
	 * numbered {@link MARKER} and an added image. With `pause`, /pause comes once after an endpoint request's hold, as
	 * the request clears the model-call guard on its way to the fetch. A compaction sends more than one endpoint request
	 * (the summary and its short form), and a candidate a pause stopped leaves the next one to send its own. Returns how
	 * many bodies the hook returned, whether the pause came, and how many of those bodies no endpoint request carried.
	 */
	async function endpointCarriesHookBody(pause: boolean) {
		await using kit = new LeanSessionKit("pi-remote-compaction-hooks-", { keys: ["google"] });
		fakeTransports();
		const watch = watchAttempts();
		const endpoint: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== ENDPOINT) throw new Error(`Unexpected request to ${url}`);
				endpoint.push(typeof init?.body === "string" ? init.body : "");
				return Response.json({ summary: "portable summary" });
			}),
		);
		let hooked = 0;
		const hook: ExtensionFactory = pi =>
			pi.on("before_provider_request", event => {
				if (!watch.current()) return;
				hooked++;
				const payload = typeof event.payload === "object" && event.payload !== null ? event.payload : {};
				return { ...payload, marker: `${MARKER}-${hooked}`, image: png(61).data };
			});
		let paused = false;
		if (pause) {
			const real = modelCallGuard.assertModelCallAllowed;
			vi.spyOn(modelCallGuard, "assertModelCallAllowed").mockImplementation(model => {
				real(model);
				if (paused || !watch.current() || model.id !== GEMINI.id) return;
				paused = true;
				pauseUntilAWait();
			});
		}
		const session = await kit.start({
			model: GEMINI,
			sessionManager: seededExchanges(kit.dir.path(), GEMINI),
			settings: Settings.isolated({ ...REMOTE_THEN_SOFT, "compaction.remoteEndpoint": ENDPOINT }),
			extensions: [hook],
		});
		await initializeExtensions(session, reportNothing);
		await session.compact().catch(() => undefined);
		const bodies = Array.from({ length: hooked }, (_, index) => `"${MARKER}-${index + 1}"`);
		return { hooked, paused, unsent: bodies.filter(body => !endpoint.some(sent => sent.includes(body))).length };
	}

	it("(P23p) a pause after the endpoint request's hold sends no body the payload hook returned", async () => {
		const result = await endpointCarriesHookBody(true);
		expect(result.hooked).toBeGreaterThan(0);
		expect({ paused: result.paused, unsent: result.unsent }).toEqual({ paused: true, unsent: 1 });
	});

	it("(P23p) control: with no pause, each endpoint request carries the body the hook returned for it", async () => {
		const result = await endpointCarriesHookBody(false);
		expect(result.hooked).toBeGreaterThan(0);
		expect({ paused: result.paused, unsent: result.unsent }).toEqual({ paused: false, unsent: 0 });
	});
});

/**
 * Whether `value` has the plain image publisher shape: callable `decorateContext` and `fallbackContext`, as the
 * publisher a live service hands a request under a send policy ({@link LiveImageUrlService.publisher}), which is no
 * class instance. A getter that throws is no publisher.
 */
function isPublisherShape(value: object): boolean {
	try {
		return (
			typeof Reflect.get(value, "decorateContext") === "function" &&
			typeof Reflect.get(value, "fallbackContext") === "function"
		);
	} catch {
		return false;
	}
}

/**
 * Whether `root` reaches an image publisher (a broker class instance or the plain publisher shape) within `depth`
 * property hops; a getter that throws reaches nothing.
 */
function holdsPublisher(root: unknown, depth = 3): boolean {
	const seen = new Set<object>();
	const visit = (value: unknown, left: number): boolean => {
		if (typeof value !== "object" || value === null || seen.has(value)) return false;
		seen.add(value);
		if (
			value instanceof ImageUrlService ||
			value instanceof LiveImageUrlService ||
			value instanceof ProviderFileManager ||
			isPublisherShape(value)
		) {
			return true;
		}
		if (left === 0) return false;
		for (const key of Reflect.ownKeys(value)) {
			let child: unknown;
			try {
				child = Reflect.get(value, key);
			} catch {
				continue;
			}
			if (visit(child, left - 1)) return true;
		}
		return false;
	};
	return visit(root, depth);
}

describe("what the host hands the context and payload callbacks during a remote compaction attempt", () => {
	interface Seen {
		hook: "context" | "before_provider_request";
		event: object;
		ctx: object;
	}

	interface Captured {
		/** Each callback's event and context, inside an attempt. */
		seen: Seen[];
		/** The registration API each extension factory got. */
		apis: object[];
	}

	/** An extension that records its registration API, and each callback's event and context while `during()` holds. */
	function capturing(captured: Captured, during: () => boolean): ExtensionFactory {
		return pi => {
			captured.apis.push(pi);
			pi.on("context", (event, ctx) => {
				if (during()) captured.seen.push({ hook: "context", event, ctx });
			});
			pi.on("before_provider_request", (event, ctx) => {
				if (during()) captured.seen.push({ hook: "before_provider_request", event, ctx });
			});
		};
	}

	/**
	 * Captures the callbacks of two attempts: a Claude native compaction, whose live context build runs the `context`
	 * callbacks, and a compaction through the configured endpoint, whose request runs the payload callbacks (the native
	 * lanes take no payload hook).
	 */
	async function captureCallbacks(): Promise<Captured> {
		const captured: Captured = { seen: [], apis: [] };
		{
			await using kit = new LeanSessionKit("pi-remote-compaction-hooks-", { keys: ["anthropic"] });
			const watch = watchAttempts();
			anthropicWire({
				answer: request => (request.policy && watch.policies.has(request.policy) ? "compaction" : "ok"),
			});
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(input => {
					throw new Error(`Unexpected request to ${input instanceof Request ? input.url : String(input)}`);
				}),
			);
			const session = await kit.start({
				model: SONNET,
				sessionManager: seededExchanges(kit.dir.path(), SONNET, { image: png(51) }),
				settings: Settings.isolated({
					...REMOTE_THEN_SOFT,
					"images.urls.enabled": true,
					"images.urls.backends": ["direct"],
				}),
				extensions: [capturing(captured, () => watch.current() !== undefined)],
			});
			await initializeExtensions(session, reportNothing);
			await session.compact().catch(() => undefined);
		}
		vi.restoreAllMocks();
		{
			await using kit = new LeanSessionKit("pi-remote-compaction-hooks-", { keys: ["google"] });
			fakeTransports();
			const watch = watchAttempts();
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(input => {
					const url = input instanceof Request ? input.url : String(input);
					if (url !== ENDPOINT) throw new Error(`Unexpected request to ${url}`);
					return Response.json({ summary: "portable summary" });
				}),
			);
			const session = await kit.start({
				model: GEMINI,
				sessionManager: seededExchanges(kit.dir.path(), GEMINI),
				settings: Settings.isolated({
					...REMOTE_THEN_SOFT,
					"compaction.remoteEndpoint": ENDPOINT,
					"images.urls.enabled": true,
					"images.urls.backends": ["direct"],
				}),
				extensions: [capturing(captured, () => watch.current() !== undefined)],
			});
			await initializeExtensions(session, reportNothing);
			await session.compact().catch(() => undefined);
		}
		return captured;
	}

	it("(P24) neither callback gets an image publisher, in its event, its context or its registration API", async () => {
		const { seen, apis } = await captureCallbacks();
		expect([...new Set(seen.map(entry => entry.hook))].sort()).toEqual(["before_provider_request", "context"]);
		expect(apis).toHaveLength(2);
		const found = seen.map(entry => ({
			hook: entry.hook,
			event: holdsPublisher(entry.event),
			ctx: holdsPublisher(entry.ctx),
		}));
		expect(found).toEqual(seen.map(entry => ({ hook: entry.hook, event: false, ctx: false })));
		expect(apis.map(api => holdsPublisher(api))).toEqual([false, false]);
	});

	it("(P24) control: the capture finds a publisher put into the context, either event or the registration API", async () => {
		const { seen, apis } = await captureCallbacks();
		const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/pi-p24-`);
		try {
			const publisher = new ImageUrlService(dir, [], { daemon: false });
			const first = (hook: Seen["hook"]) => seen.find(entry => entry.hook === hook)!;
			const context = first("context");
			const payload = first("before_provider_request");
			expect({
				ctx: holdsPublisher({ ...context.ctx, publisher }),
				contextEvent: holdsPublisher({ ...context.event, messages: [{ publisher }] }),
				payloadEvent: holdsPublisher({ ...payload.event, payload: { publisher } }),
				api: holdsPublisher({ ...apis[0], publisher }),
			}).toEqual({ ctx: true, contextEvent: true, payloadEvent: true, api: true });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("(P24) control: the capture finds a live service's guarded publisher put into the context or either event", async () => {
		const { seen } = await captureCallbacks();
		/** A send policy that admits each request; the guarded publisher only holds it. */
		const policy: SendPolicy = {
			admit: () => {},
			admitCredential: () => {},
			refuse: error => {
				throw error;
			},
			refusal: () => undefined,
		};
		const live = new LiveImageUrlService(
			Settings.isolated({ "images.urls.enabled": false }),
			() => process.cwd(),
			async () => undefined,
		);
		try {
			// The publisher a request under a send policy gets: a plain object, no broker class instance.
			const publisher = live.publisher(policy);
			const first = (hook: Seen["hook"]) => seen.find(entry => entry.hook === hook)!;
			const context = first("context");
			const payload = first("before_provider_request");
			expect({
				plain: [publisher instanceof ImageUrlService, publisher instanceof LiveImageUrlService],
				ctx: holdsPublisher({ ...context.ctx, publisher }),
				contextEvent: holdsPublisher({ ...context.event, publisher }),
				payloadEvent: holdsPublisher({ ...payload.event, publisher }),
			}).toEqual({ plain: [false, false], ctx: true, contextEvent: true, payloadEvent: true });
		} finally {
			live.dispose();
		}
	});
});
