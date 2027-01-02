import { afterEach, describe, expect, it, vi } from "bun:test";
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import type { SendPolicy } from "@oh-my-pi/pi-ai/utils/send-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as credentialModule from "@oh-my-pi/pi-coding-agent/blob-broker/provider-file-credential";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { asGlobalFetch } from "./helpers/fetch-mock";
import {
	CONTEXT_MARKER,
	compactionMethods,
	contextImageHook,
	fakeTransports,
	pauseUntilAWait,
	png,
	REMOTE_THEN_SOFT,
	seededExchanges,
	watchAttempts,
} from "./helpers/remote-compaction-rig";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const OPENAI_FILES = "https://api.openai.com/v1/files";
const ANTHROPIC_FILES = "https://api.anthropic.com/v1/files";
const GEMINI_START = "https://generativelanguage.googleapis.com/upload/v1beta/files";
const GEMINI_FINALIZE = `${GEMINI_START}?upload_id=a5-upload`;
const GEMINI_ENDPOINT = "https://gemini-compaction.example.test/v1/responses/compact";
const READER_ENDPOINT = "https://gemini-reader.example.test/v1/responses/compact";

/** The image every row sends: the prefix of the seeded history holds it, and an ordinary request may send it too. */
const IMAGE = png(7);

afterEach(() => {
	if (agentPauseGate.userPaused) agentPauseGate.resume();
	vi.restoreAllMocks();
});

interface Lane {
	live: Model;
	keys: string[];
	chains?: Record<string, string[]>;
	available?: Model[];
	/** Counts the candidate's native sends: at the global fetch, or at the model transports. */
	nativeAt: "fetch" | "transport";
	/** The one compaction URL the counted candidate sends to; other candidates' sends are not counted. */
	nativeUrl?: string;
}

const gpt52 = getBundledModel("openai", "gpt-5.2") as Model;
/** OpenAI V1 native compaction (`/responses/compact`) on the live model; Claude joins the chain with a key. */
const OPENAI: Lane = {
	live: { ...gpt52, remoteCompaction: { ...gpt52.remoteCompaction, enabled: true, v2StreamingEnabled: false } },
	keys: ["openai"],
	chains: { "openai/gpt-5.2": ["anthropic/claude-opus-5-5"] },
	nativeAt: "fetch",
};
/** Anthropic native compaction through the session's guarded transport. */
const ANTHROPIC: Lane = {
	live: getBundledModel("anthropic", "claude-sonnet-4-6") as Model,
	keys: ["anthropic"],
	nativeAt: "transport",
};
const gemini = getBundledModel("google", "gemini-2.5-flash") as Model;
/** Gemini on its official base, compacting over the Responses protocol at a configured endpoint. */
const GEMINI_COMPACTOR: Model = {
	...gemini,
	remoteCompaction: { enabled: true, api: "openai-responses", endpoint: GEMINI_ENDPOINT, v2StreamingEnabled: false },
};
/**
 * A Google model on the Responses API: it can replay the compactor's Responses result. Its own remote compaction makes
 * the method run on it, and its configured compaction model makes the compactor the first candidate; it is a later
 * candidate itself, with no Files client and an endpoint of its own.
 */
const GEMINI_READER: Model = {
	...gemini,
	id: "gemini-2.5-flash-responses",
	api: "openai-responses",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
	compactionModel: "google/gemini-2.5-flash",
	remoteCompaction: { enabled: true, api: "openai-responses", endpoint: READER_ENDPOINT, v2StreamingEnabled: false },
};
const GEMINI: Lane = {
	live: GEMINI_READER,
	keys: ["google"],
	available: [GEMINI_READER, GEMINI_COMPACTOR],
	nativeAt: "fetch",
	nativeUrl: GEMINI_ENDPOINT,
};

interface Upload {
	url: string;
	/** Whether a remote attempt's compact() ran as the request went out. */
	attempt: boolean;
}

interface Rig {
	kit: LeanSessionKit;
	session: AgentSession;
	watch: ReturnType<typeof watchAttempts>;
	uploads: Upload[];
	/** The candidate's native sends that reached a primitive, with what each carried. */
	native: () => string[];
	/** Parks the next Files POST whose attempt flag is `attempt` until the returned release runs. */
	park: (attempt: boolean) => { arrived: Promise<void>; release: () => void };
}

/**
 * An SDK session on `lane` whose seeded prefix holds {@link IMAGE}, with provider-file image uploads on. `gate` runs
 * once: in the provider-file credential lookup that a remote attempt makes (`at: "credential"`), or in the Gemini
 * start reply (`at: "start-reply"`). Files and native requests are answered locally. `extra.seedImage: false` seeds
 * a text-only history; `extra.extensions` start with the session; `extra.beforeAdmit` runs on each guarded model
 * request after its hold, before its policy is asked.
 */
async function filesRig(
	kit: LeanSessionKit,
	lane: Lane,
	gate?: { run: () => void; at: "credential" | "start-reply" },
	extra: { seedImage?: boolean; extensions?: ExtensionFactory[]; beforeAdmit?: (policy: SendPolicy) => void } = {},
): Promise<Rig> {
	const available = lane.available;
	if (available) {
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue(available);
		const find = kit.modelRegistry.find.bind(kit.modelRegistry);
		vi.spyOn(kit.modelRegistry, "find").mockImplementation(
			(provider, id) =>
				available.find(model => model.provider === provider && model.id === id) ?? find(provider, id),
		);
	}
	const sends = fakeTransports(undefined, undefined, extra.beforeAdmit);
	const watch = watchAttempts();
	const uploads: Upload[] = [];
	const fetched: string[] = [];
	let gated = false;
	const engage = () => {
		if (gated || !gate) return;
		gated = true;
		gate.run();
	};
	const parked: { attempt: boolean; arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }[] = [];
	const upload = async (url: string): Promise<number> => {
		const attempt = watch.current() !== undefined;
		uploads.push({ url, attempt });
		const index = uploads.length;
		const hold = parked.findIndex(entry => entry.attempt === attempt);
		if (hold >= 0) {
			const [entry] = parked.splice(hold, 1);
			entry!.arrived.resolve();
			await entry!.release.promise;
		}
		return index;
	};
	const realResolve = credentialModule.resolveProviderFileCredential;
	vi.spyOn(credentialModule, "resolveProviderFileCredential").mockImplementation(async (...args) => {
		if (gate?.at === "credential" && watch.current()) engage();
		return realResolve(...args);
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === OPENAI_FILES) {
				return Response.json({ id: `file-openai-${await upload(url)}`, bytes: 100, status: "processed" });
			}
			if (url === ANTHROPIC_FILES) {
				const index = await upload(url);
				return Response.json({ id: `file-anthropic-${index}`, mime_type: "image/png", size_bytes: 100 });
			}
			if (url === GEMINI_START) {
				await upload(url);
				if (gate?.at === "start-reply") engage();
				return new Response("{}", { headers: { "X-Goog-Upload-URL": GEMINI_FINALIZE } });
			}
			if (url === GEMINI_FINALIZE) {
				const index = await upload(url);
				return Response.json({
					file: {
						state: "ACTIVE",
						name: `files/a5-${index}`,
						uri: `https://generativelanguage.googleapis.com/v1beta/files/a5-${index}`,
						mimeType: "image/png",
						expirationTime: new Date(Date.now() + 3_600_000).toISOString(),
					},
				});
			}
			if (url.endsWith("/responses/compact")) {
				const counted = !lane.nativeUrl || url === lane.nativeUrl;
				if (watch.current() && counted) fetched.push(typeof init?.body === "string" ? init.body : "");
				return Response.json({ output: [{ type: "compaction", encrypted_content: "opaque-state" }] });
			}
			throw new Error(`Unexpected request to ${url}`);
		}),
	);
	const session = await kit.start({
		model: lane.live,
		sessionManager: seededExchanges(kit.dir.path(), lane.live, extra.seedImage === false ? {} : { image: IMAGE }),
		...(extra.extensions ? { extensions: extra.extensions } : {}),
		settings: Settings.isolated({
			...REMOTE_THEN_SOFT,
			"images.urls.enabled": true,
			"images.urls.backends": ["provider-files"],
			...(lane.chains ? { "retry.fallbackChains": lane.chains } : {}),
		}),
	});
	return {
		kit,
		session,
		watch,
		uploads,
		native: () =>
			lane.nativeAt === "fetch" ? [...fetched] : sends.filter(send => watch.ofAttempt(send)).map(send => send.text),
		park: attempt => {
			const entry = { attempt, arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
			parked.push(entry);
			return { arrived: entry.arrived.promise, release: () => entry.release.resolve() };
		},
	};
}

/** The candidate's Files requests, its native sends, the committed methods and whether the gate ran. */
async function compactWith(lane: Lane, gate?: "join" | "pause", at: "credential" | "start-reply" = "credential") {
	await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: lane.keys });
	let ran = false;
	const run = () => {
		ran = true;
		if (gate === "join") kit.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		else pauseUntilAWait();
	};
	const h = await filesRig(kit, lane, gate ? { run, at } : undefined);
	const notices: string[] = [];
	const emit = h.session.emitNotice.bind(h.session);
	vi.spyOn(h.session, "emitNotice").mockImplementation((level, message, source) => {
		notices.push(`${level}: ${message}`);
		return emit(level, message, source);
	});
	const failure = await h.session.compact().then(
		() => undefined,
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);
	return {
		failure,
		notices,
		files: h.uploads.filter(entry => entry.attempt).map(entry => entry.url),
		native: h.native(),
		methods: compactionMethods(h.session.sessionManager),
		attempts: h.watch.policies.size,
		ran,
		live: h.session.model?.id,
	};
}

describe("provider-file uploads a remote compaction attempt makes", () => {
	it("(P3) a reader that joins in the OpenAI file credential lookup leaves the candidate with no Files or native POST", async () => {
		const result = await compactWith(OPENAI, "join");
		expect(result.ran).toBe(true);
		expect({ files: result.files, native: result.native.length }).toEqual({ files: [], native: 0 });
		expect(result.methods).toEqual(["soft"]);
	});

	it("(P3) control: with no join, the candidate uploads once and its native request carries the file", async () => {
		const result = await compactWith(OPENAI);
		// The OpenAI V1 request sends the image inline: the upload is the candidate's only use of the file.
		expect(result.files).toEqual([OPENAI_FILES]);
		expect(result.native).toHaveLength(1);
		expect(result.methods).toEqual(["remote"]);
	});

	// The pause falls on the Files leaf and ends as soon as something waits on it: a native request that reached its
	// hold would go out after the resume, so the candidate's outcome shows whether the leaf's refusal ended it.
	it("(P3e) a pause in the OpenAI file credential lookup fails the candidate: no Files POST, no native send after the resume", async () => {
		const result = await compactWith(OPENAI, "pause");
		expect(result.ran).toBe(true);
		expect({ files: result.files, native: result.native.length }).toEqual({ files: [], native: 0 });
		expect(result.methods).toEqual(["soft"]);
	});

	it("(P4) a pause in the Anthropic file credential lookup sends no Files POST", async () => {
		const result = await compactWith(ANTHROPIC, "pause");
		expect(result.ran).toBe(true);
		expect(result.files).toEqual([]);
	});

	it("(P4r) a pause in the Anthropic file credential lookup fails the candidate: no native send after the resume", async () => {
		const result = await compactWith(ANTHROPIC, "pause");
		expect(result.ran).toBe(true);
		expect(result.native).toHaveLength(0);
		expect(result.methods).not.toContain("remote");
	});

	it("(P4) control: with no pause, the Anthropic candidate uploads once and sends its native request", async () => {
		const result = await compactWith(ANTHROPIC);
		expect(result.files).toEqual([ANTHROPIC_FILES]);
		expect(result.native).toHaveLength(1);
		expect(result.native[0]).toContain("file-anthropic-1");
	});

	it("(P5s) a pause in the Gemini file credential lookup sends no start, no finalize and no native request", async () => {
		const result = await compactWith(GEMINI, "pause");
		expect(result.ran).toBe(true);
		expect({ files: result.files, native: result.native.length }).toEqual({ files: [], native: 0 });
	});

	it("(P5f) a pause in the Gemini start reply sends no finalize and no native request", async () => {
		const result = await compactWith(GEMINI, "pause", "start-reply");
		expect(result.ran).toBe(true);
		expect({ files: result.files, native: result.native.length }).toEqual({ files: [GEMINI_START], native: 0 });
	});

	it("(P5) control: with no pause, the Gemini candidate starts and finalizes its upload, then sends natively and commits", async () => {
		const result = await compactWith(GEMINI);
		// The whole outcome, so a failed fixture shows where the candidate stopped.
		expect({ ...result, ran: undefined }).toMatchObject({
			live: GEMINI_READER.id,
			methods: ["remote"],
			attempts: 1,
			failure: undefined,
		});
		expect(result.attempts).toBe(1);
		expect(result.files).toEqual([GEMINI_START, GEMINI_FINALIZE]);
		expect(result.native).toHaveLength(1);
		expect(result.methods).toEqual(["remote"]);
	});
});

describe("provider-file handles shared between ordinary and guarded requests", () => {
	/** An ordinary side request that sends {@link IMAGE}: its transform uploads the image as any request does. */
	const ordinaryRequest = (session: AgentSession) =>
		session.agent.buildSideRequestContext([
			{ role: "user", content: [{ type: "text", text: "ORDINARY" }, IMAGE], timestamp: 1 } satisfies Message,
		]);

	it("(P3j) a guarded request does not wait on an ordinary upload of the same image: it uploads its own", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: ANTHROPIC.keys });
		const h = await filesRig(kit, ANTHROPIC);
		const ordinaryUpload = h.park(false);
		const ordinary = ordinaryRequest(h.session);
		await ordinaryUpload.arrived;
		const compacting = h.session.compact().catch(() => undefined);
		// Bounded: a candidate that waits on the parked upload sends nothing in this time.
		for (let waited = 0; waited < 1_500 && h.native().length === 0; waited += 10) await Bun.sleep(10);
		const beforeRelease = h.native();
		ordinaryUpload.release();
		await ordinary;
		await compacting;
		expect(h.uploads.map(entry => entry.attempt)).toEqual([false, true]);
		expect(beforeRelease).toHaveLength(1);
		expect(beforeRelease[0]).toContain("file-anthropic-2");
	});

	it("(P3r) a completed ordinary upload of the same account is reused: no second POST", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: ANTHROPIC.keys });
		const h = await filesRig(kit, ANTHROPIC);
		await ordinaryRequest(h.session);
		await h.session.compact().catch(() => undefined);
		expect(h.uploads.map(entry => entry.attempt)).toEqual([false]);
		expect(h.native()).toHaveLength(1);
		expect(h.native()[0]).toContain("file-anthropic-1");
	});

	it("(P3r) an upload made with another account's key is not reused", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: ANTHROPIC.keys });
		const h = await filesRig(kit, ANTHROPIC);
		await ordinaryRequest(h.session);
		kit.authStorage.keys.setRuntime("anthropic", "another-account-key");
		await h.session.compact().catch(() => undefined);
		expect(h.uploads.map(entry => entry.attempt)).toEqual([false, true]);
		expect(h.native()[0]).toContain("file-anthropic-2");
	});

	// At the parent the upload an attempt starts is an ordinary one, with no admission to refuse it: an ordinary
	// request may share it. What the guarded path must not do is pass its refusal to an ordinary caller. The attempt's
	// Gemini upload waits in its start reply while the ordinary request for the same image starts; the pause then falls
	// between the two legs, so only an admitted finalize can be refused.
	it("(P3jr) an ordinary request started while a guarded upload of the same image waits does not inherit its refusal", async () => {
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: GEMINI.keys });
		const h = await filesRig(kit, GEMINI, { run: pauseUntilAWait, at: "start-reply" });
		const guardedStart = h.park(true);
		const compacting = h.session.compact().catch(() => undefined);
		await guardedStart.arrived;
		const ordinary = h.session.agent.buildSideRequestContext(
			[{ role: "user", content: [{ type: "text", text: "ORDINARY" }, IMAGE], timestamp: 1 } satisfies Message],
			undefined,
			undefined,
			GEMINI_COMPACTOR,
		);
		// Bounded: the ordinary request either joins the parked upload or makes its own.
		await Promise.race([ordinary, Bun.sleep(1_500)]);
		guardedStart.release();
		const context = JSON.stringify((await ordinary).messages);
		await compacting;
		expect(h.uploads.filter(entry => entry.url === GEMINI_START).length).toBeGreaterThan(0);
		expect(context).toContain("providerFile");
	});
});

describe("an image a context callback adds to a guarded request", () => {
	const reportNothing = { reportSendError: () => {}, reportRuntimeError: () => {} };

	/**
	 * A text-only history on `lane`, with a `context` callback that adds `image` to each request of the attempt, last or
	 * with `first` before the history. With `join`, the callback first gives Claude a key: on the OpenAI lane a reader
	 * that cannot read the result joins inside the callback.
	 */
	/**
	 * A compaction on `lane` whose context callback adds `image` (with `first`, before the history). With `join`, Claude
	 * joins inside the callback; with `pause`, the user pause falls on the attempt's first model request after its hold.
	 */
	async function contextAddsAnImage(lane: Lane, image: ImageContent, join: boolean, first = false, pause = false) {
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: lane.keys });
		let during = () => false;
		let paused = false;
		const inCallback = () => {
			if (join) kit.authStorage.keys.setRuntime("anthropic", "anthropic-runtime-key");
		};
		const h = await filesRig(kit, lane, undefined, {
			seedImage: false,
			extensions: [contextImageHook(image, () => during(), inCallback, first)],
			beforeAdmit: policy => {
				if (!pause || paused || !h.watch.policies.has(policy)) return;
				paused = true;
				pauseUntilAWait();
			},
		});
		during = () => h.watch.current() !== undefined;
		await initializeExtensions(h.session, reportNothing);
		const notices: string[] = [];
		h.session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await h.session.compact().catch(() => undefined);
		return {
			paused,
			files: h.uploads.filter(entry => entry.attempt).map(entry => entry.url),
			native: h.native(),
			methods: compactionMethods(h.session.sessionManager),
			notices,
		};
	}

	it("(P23f) a callback's fresh image, with a reader that joins inside the callback: no Files upload, no refused send", async () => {
		const result = await contextAddsAnImage(OPENAI, png(41), true);
		expect({ files: result.files, native: result.native.length }).toEqual({ files: [], native: 0 });
	});

	it("(P23f) control: with no join, the guarded request carrying the callback's image is admitted", async () => {
		const result = await contextAddsAnImage(OPENAI, png(41), false);
		expect(result.native).toHaveLength(1);
		expect(result.native[0]).toContain(CONTEXT_MARKER);
	});

	it("(P23c) a callback's image with an existing file reference uploads nothing, and the admitted request carries it", async () => {
		const existing = { ...png(42), providerFile: { provider: "anthropic" as const, id: "file-existing" } };
		// First in the history: the Anthropic lane sends the summarized range only.
		const result = await contextAddsAnImage(ANTHROPIC, existing, false, true);
		expect(result.files).toEqual([]);
		expect(result.native).toHaveLength(1);
		expect(result.native[0]).toContain("file-existing");
	});

	it("(P23r) a callback's image with an existing file reference, refused after the hold: no Files upload, no send carries it", async () => {
		const existing = { ...png(43), providerFile: { provider: "anthropic" as const, id: "file-existing" } };
		const result = await contextAddsAnImage(ANTHROPIC, existing, false, true, true);
		expect({
			paused: result.paused,
			files: result.files,
			carried: result.native.filter(body => body.includes("file-existing")).length,
			native: result.native.length,
			remote: result.methods.includes("remote"),
			named: result.notices.some(notice => notice.includes("paused as a remote compaction request went out")),
		}).toEqual({ paused: true, files: [], carried: 0, native: 0, remote: false, named: true });
	});
});

describe("completed provider-file handles across expiry and accounts (round 15)", () => {
	/** An ordinary side request to the Gemini compactor that sends {@link IMAGE}: it uploads the image once. */
	const ordinaryGemini = (session: AgentSession) =>
		session.agent.buildSideRequestContext(
			[{ role: "user", content: [{ type: "text", text: "ORDINARY" }, IMAGE], timestamp: 1 } satisfies Message],
			undefined,
			undefined,
			GEMINI_COMPACTOR,
		);

	/**
	 * An ordinary upload of {@link IMAGE} (Gemini handle `files/a5-2`, expiring in an hour), then `change`, then a
	 * compaction: the candidate's Files requests and native sends.
	 */
	async function reuseAfter(change: "nothing" | "expiry" | "account") {
		// Before the session starts: the handle cache reads this clock.
		let offset = 0;
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		await using kit = new LeanSessionKit("pi-remote-compaction-files-", { keys: GEMINI.keys });
		const h = await filesRig(kit, GEMINI);
		expect(JSON.stringify((await ordinaryGemini(h.session)).messages)).toContain("files/a5-2");
		if (change === "expiry") offset = 2 * 3_600_000;
		if (change === "account") kit.authStorage.keys.setRuntime("google", "another-google-key");
		await h.session.compact().catch(() => undefined);
		return {
			ordinary: h.uploads.filter(entry => !entry.attempt).map(entry => entry.url),
			files: h.uploads.filter(entry => entry.attempt).map(entry => entry.url),
			native: h.native(),
		};
	}

	// The compactor's Responses request carries the image inline, not the Gemini handle, so the Files requests the
	// attempt makes are what shows whether it reused the ordinary upload's handle.
	it("(P3x) before its expiry, the same account's completed handle is reused: no Files request", async () => {
		const result = await reuseAfter("nothing");
		expect({ ordinary: result.ordinary, files: result.files, native: result.native.length }).toEqual({
			ordinary: [GEMINI_START, GEMINI_FINALIZE],
			files: [],
			native: 1,
		});
	});

	it("(P3x) after its expiry, the same account's handle is not reused: one upload under the policy", async () => {
		const result = await reuseAfter("expiry");
		expect({ ordinary: result.ordinary, files: result.files, native: result.native.length }).toEqual({
			ordinary: [GEMINI_START, GEMINI_FINALIZE],
			files: [GEMINI_START, GEMINI_FINALIZE],
			native: 1,
		});
	});

	it("(P3a) another account's completed handle for the same bytes is not reused: one upload", async () => {
		const result = await reuseAfter("account");
		expect(result.files).toEqual([GEMINI_START, GEMINI_FINALIZE]);
	});
});
