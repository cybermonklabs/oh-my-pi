import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { testModel } from "./helpers/t-model-3";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const TARGET = "Inspect the withdrawal-only rectangle and the shared rectangle";
const TARGET_TAG = "vision-withdraw-target";
const SURVIVOR = "Inspect the shared rectangle for the surviving input";
const SURVIVOR_TAG = "vision-withdraw-survivor";
const TARGET_DESCRIPTION = "A wide red rectangle reserved for the withdrawal target.";
const SHARED_DESCRIPTION = "A tall red rectangle shared by both queued inputs.";

async function makeWebp(width: number, height: number): Promise<ImageContent> {
	const data = await new Bun.Image(Buffer.from(PNG, "base64"))
		.resize(width, height, { fit: "fill", filter: "nearest" })
		.webp({ quality: 90 })
		.toBase64();
	return { type: "image", mimeType: "image/webp", data };
}

function sseContent(text: string, input: number): Response {
	const chunk = {
		choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
		usage: { prompt_tokens: input, completion_tokens: 3, total_tokens: input + 3 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

for (const { name, withdraw, expectedImages, expectedUsage } of [
	{
		name: "publishes both queued Vision images after an ordinary abort at credential lookup",
		withdraw: false,
		expectedImages: ["shared", "target"],
		expectedUsage: [11, 23],
	},
	{
		name: "withdraws a dequeued Vision image during credential lookup and publishes the shared survivor",
		withdraw: true,
		expectedImages: ["shared"],
		expectedUsage: [23],
	},
]) {
	it(
		name,
		async () => {
			await using kit = new LeanSessionKit("omp-withdraw-queued-vision-", { keys: ["test"] });
			const target = await makeWebp(16, 8);
			const shared = await makeWebp(8, 16);
			expect(target.data).not.toBe(shared.data);
			const targetUrl = `data:image/webp;base64,${target.data}`;
			const sharedUrl = `data:image/webp;base64,${shared.data}`;
			const openingReached = Promise.withResolvers<void>();
			const releaseOpening = Promise.withResolvers<void>();
			const credentialReached = Promise.withResolvers<string | undefined>();
			const releaseCredential = Promise.withResolvers<void>();
			const visionRequests: string[] = [];
			const mainRequests: string[] = [];
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch(request) {
					if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
						return new Response("Unexpected provider endpoint", { status: 404 });
					}
					const body = await request.text();
					const { model } = JSON.parse(body) as { model: string };
					if (model === "vision") {
						visionRequests.push(body);
						if (body.includes(targetUrl) && !body.includes(sharedUrl)) return sseContent(TARGET_DESCRIPTION, 11);
						if (body.includes(sharedUrl) && !body.includes(targetUrl)) return sseContent(SHARED_DESCRIPTION, 23);
						return new Response("Unexpected Vision image", { status: 400 });
					}
					if (model !== "coding-max") return new Response("Unexpected provider model", { status: 400 });
					mainRequests.push(body);
					if (mainRequests.length === 1) {
						openingReached.resolve();
						await releaseOpening.promise;
					}
					return sseContent("Done.", 1);
				},
			});
			using _server = { [Symbol.dispose]: () => server.stop(true) };
			const baseUrl = new URL("/v1", server.url).href;
			const textOnly = testModel({ id: "coding-max", baseUrl });
			const vision = testModel({ id: "vision", baseUrl, input: ["text", "image"] });
			const available = vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([textOnly, vision]);
			using _available = { [Symbol.dispose]: () => available.mockRestore() };
			const manager = SessionManager.create(kit.dir.path(), kit.dir.join("sessions"));
			const artifacts = manager.getArtifactsDir();
			const journal = manager.getSessionFile();
			if (!artifacts || !journal) throw new Error("Expected a file-backed session");
			const localRoot = path.join(artifacts, "local");
			await fs.mkdir(localRoot, { recursive: true });
			const extensionReady = Promise.withResolvers<{ api: ExtensionAPI; context: ExtensionContext }>();
			const session = await kit.start({
				model: textOnly,
				sessionManager: manager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"features.unexpectedStopDetection": "none",
					"images.blockImages": false,
					"images.describeForTextModels": true,
					"images.noAutoResize": true,
					"retry.enabled": false,
					"title.icons": "boring",
					"todo.enabled": false,
					modelRoles: { vision: "test/vision" },
				}),
				extensions: [
					pi => {
						pi.on("session_start", (_event, context) => {
							extensionReady.resolve({ api: pi, context });
						});
						pi.on("input", event => {
							if (event.source !== "extension") return;
							if (event.text === TARGET) return { images: [target, shared] };
							if (event.text === SURVIVOR) return { images: [shared] };
						});
					},
				],
			});
			await initializeExtensions(session, {
				reportSendError: (_action, error) => {
					throw error;
				},
				reportRuntimeError: error => {
					throw new Error(error.error);
				},
			});
			const { api, context } = await withTimeout(
				extensionReady.promise,
				5_000,
				"The bridge extension did not start",
			);
			const withdrawQueued = context.withdrawQueued;
			if (!withdrawQueued) throw new Error("Headless extension context has no tagged withdrawal action");
			session.agent.setSteeringMode("all");

			const originalGetApiKey = kit.modelRegistry.getApiKey.bind(kit.modelRegistry);
			let heldVision = false;
			const credential = vi
				.spyOn(kit.modelRegistry, "getApiKey")
				.mockImplementation(async (model, sessionId, options) => {
					const key = await originalGetApiKey(model, sessionId, options);
					if (model.id === "vision" && !heldVision) {
						heldVision = true;
						credentialReached.resolve(key);
						await releaseCredential.promise;
					}
					return key;
				});
			using _credential = { [Symbol.dispose]: () => credential.mockRestore() };

			const running = session.prompt("Open a turn before queueing two extension images");
			const ended = running.then(() => {
				throw new Error("The opening run finished before the queued Vision lookup");
			});
			let aborting: Promise<void> | undefined;
			try {
				await withTimeout(
					Promise.race([openingReached.promise, ended]),
					10_000,
					"The first text request did not open",
				);
				expect(await api.sendUserInput(TARGET, { tag: TARGET_TAG })).toEqual({ handled: "prompt" });
				expect(await api.sendUserInput(SURVIVOR, { tag: SURVIVOR_TAG })).toEqual({ handled: "prompt" });
				const queued = session.agent.peekSteeringQueue();
				const original = queued.find(message => message.role === "user" && message.tag === TARGET_TAG);
				const survivor = queued.find(message => message.role === "user" && message.tag === SURVIVOR_TAG);
				if (!original || original.role !== "user" || !survivor || survivor.role !== "user") {
					throw new Error("Expected both tagged user messages in the steering queue");
				}
				expect(original.content).toContainEqual(target);
				expect(original.content).toContainEqual(shared);
				expect(survivor.content).toContainEqual(shared);
				expect(heldVision).toBe(false);
				releaseOpening.resolve();
				const key = await withTimeout(
					Promise.race([credentialReached.promise, ended]),
					10_000,
					"No held Vision credential lookup",
				);
				expect(key).toBe("test-key");
				// The original objects are owned by the provider-bound batch, while the real SDK is still awaiting its credential.
				expect(session.agent.peekSteeringQueue()).toEqual([]);
				const delivering = session.agent.peekDeliveringMessages("steering");
				expect(delivering.some(message => message === original)).toBe(true);
				expect(delivering.some(message => message === survivor)).toBe(true);
				expect(session.agent.hasEmittedRunInput(original)).toBe(false);
				expect(mainRequests).toHaveLength(1);
				expect(visionRequests).toEqual([]);
				expect(await fs.readdir(localRoot)).toEqual([]);
				expect(
					manager.getEntries().filter(entry => entry.type === "model_usage" && entry.purpose === "image-describe"),
				).toEqual([]);

				const result = withdraw ? withdrawQueued([TARGET_TAG], { forInterrupt: true }) : undefined;
				aborting = Promise.resolve(context.abort());
				if (withdraw) {
					expect(result?.taken).toEqual([]);
					expect(result?.withdrawn).toHaveLength(1);
					expect(result?.withdrawn[0]).toMatchObject({ tag: TARGET_TAG, queue: "steering", state: "dequeued" });
					expect(result?.withdrawn[0]?.message).toBe(original);
				}
				releaseCredential.resolve();
				await aborting;
				await running;
				await session.waitForIdle();
				// Explicitly resume any surviving queue records. The shared image joins the same pending description run.
				await session.prompt("Resume the session after the interrupted image request");
				await session.waitForIdle();
				await manager.flush();

				const requested = (body: string): string => {
					if (body.includes(targetUrl) && !body.includes(sharedUrl)) return "target";
					if (body.includes(sharedUrl) && !body.includes(targetUrl)) return "shared";
					return "unexpected";
				};
				const entries = Bun.JSONL.parse(await Bun.file(journal).text()) as SessionEntry[];
				const usage = entries
					.filter(entry => entry.type === "model_usage")
					.filter(entry => entry.purpose === "image-describe")
					.map(entry => ({ model: entry.model, input: entry.usage.input, status: entry.stopReason }));
				const files = (await fs.readdir(localRoot)).filter(name => name.startsWith("image-"));
				const imageFiles = files.filter(name => name.endsWith(".webp"));
				const saved = await Promise.all(
					imageFiles.map(async name => {
						const bytes = Buffer.from(await Bun.file(path.join(localRoot, name)).arrayBuffer()).toBase64();
						return {
							name,
							image: bytes === target.data ? "target" : bytes === shared.data ? "shared" : "unexpected",
						};
					}),
				);
				// Compare the independent observations together so a red run reports wire, journal, and file leaks.
				expect({
					requestedImages: visionRequests.map(requested).sort(),
					journaledTokens: usage.map(entry => entry.input).sort((a, b) => a - b),
					savedImages: saved.map(entry => entry.image).sort(),
					sidecars: files.filter(name => name.endsWith(".description.md")).length,
				}).toEqual({
					requestedImages: expectedImages,
					journaledTokens: expectedUsage,
					savedImages: expectedImages,
					sidecars: expectedImages.length,
				});
				for (const entry of usage) expect(entry).toMatchObject({ model: "vision", status: "stop" });
				expect(files.sort()).toEqual(saved.flatMap(({ name }) => [name, `${name}.description.md`]).sort());
				const mainWire = mainRequests.join("\n");
				expect(mainWire).toContain(SURVIVOR);
				expect(mainWire.includes(TARGET)).toBe(!withdraw);
				expect(mainWire).not.toContain("data:image/");
				for (const { name, image } of saved) {
					const description = image === "target" ? TARGET_DESCRIPTION : SHARED_DESCRIPTION;
					expect(await Bun.file(path.join(localRoot, `${name}.description.md`)).text()).toBe(description);
					const block = `<image path="local://${name}">\n${description}\n</image>`;
					expect(mainWire).toContain(JSON.stringify(block).slice(1, -1));
				}
				const recordedTags = entries.flatMap(entry =>
					entry.type === "message" && entry.message.role === "user" && entry.message.tag
						? [entry.message.tag]
						: [],
				);
				expect(recordedTags).toEqual(withdraw ? [SURVIVOR_TAG] : [TARGET_TAG, SURVIVOR_TAG]);
			} finally {
				releaseOpening.resolve();
				releaseCredential.resolve();
				if (!aborting && session.isStreaming) aborting = Promise.resolve(context.abort());
				await Promise.allSettled([running, aborting]);
			}
		},
		40_000,
	);
}
