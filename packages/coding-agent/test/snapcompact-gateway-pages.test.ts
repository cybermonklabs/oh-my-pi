import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * A full snapcompact archive reaches a model behind a gateway address whole. Such an address has no catalog
 * inline-image byte budget, so the archive gets the default frame byte budget; the pages counted are the image
 * blocks of the request body the gateway receives.
 */

const FULL_ARCHIVE_PAGES = 17;
/** Edge of Opus's high-res frames. */
const FRAME_EDGE = 1932;
const FIXTURE = path.join(import.meta.dir, "fixtures", "snapcompact-archive-0f5a4af0.jsonl.gz");

/**
 * Deterministic session text as dense as the heaviest real pages: identifiers, words, numbers and symbols. Its
 * 1932px `11on16-bw` pages weigh about 300,000 bytes of base64 with DejaVu Sans Mono, as the heaviest page of real
 * coding-session text measured does, so the case fails when the frame estimate falls below real pages.
 */
function denseText(seed: number, chars: number): string {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const words = ["the", "frame", "budget", "session", "archive", "request", "model", "render", "shape", "page"];
	const letters = "abcdefghijklmnopqrstuvwxyz";
	let out = "";
	while (out.length < chars) {
		const pick = next();
		if (pick < 0.08) out += "(){}[]<>=+-*/&|!?:;,.\"'`#$%@_~^"[Math.floor(next() * 31)];
		else if (pick < 0.16) out += String(Math.floor(next() * 99_999));
		else if (next() < 0.8) out += words[Math.floor(next() * words.length)];
		else {
			const length = 3 + Math.floor(next() * 9);
			for (let i = 0; i < length; i++) {
				const letter = letters[Math.floor(next() * letters.length)]!;
				out += next() < 0.1 ? letter.toUpperCase() : letter;
			}
		}
		if (next() < 0.55) out += " ";
		if (next() < 0.03) out += "\n";
	}
	return out.slice(0, chars);
}

/** A long coding session: `turns` turn pairs of prompt, reply and tool output, from `first` on. */
function seedHistory(manager: SessionManager, turns: number, first = 0): void {
	const start = Date.now() - (first + turns) * 10_000;
	for (let i = first; i < first + turns; i++) {
		const timestamp = start + i * 10_000;
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `turn ${i}: ${denseText(i * 3 + 1, 2_000)}` }],
			timestamp,
		});
		const reply: AgentMessage = {
			role: "assistant",
			content: [
				{ type: "text", text: denseText(i * 3 + 2, 1_500) },
				{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `src/file-${i}.ts` } },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			usage: {
				input: 1000,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: timestamp + 100,
		} as AgentMessage;
		manager.appendMessage(reply as never);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: `call-${i}`,
			toolName: "read",
			content: [{ type: "text", text: denseText(i * 3 + 3, 6_000) }],
			isError: false,
			timestamp: timestamp + 200,
		} as never);
	}
}

interface Gateway {
	url: string;
	bodies: unknown[];
	[Symbol.dispose](): void;
}

/** A gateway address that answers every Anthropic Messages request with "ok" and keeps each request body. */
function startGateway(): Gateway {
	const bodies: unknown[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async request => {
			bodies.push(await request.json());
			const events = [
				{
					type: "message_start",
					message: {
						id: `msg_${bodies.length}`,
						type: "message",
						role: "assistant",
						model: "claude-opus-5-5",
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 1 },
				},
				{ type: "message_stop" },
			];
			return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	return { url: server.url.toString().replace(/\/$/, ""), bodies, [Symbol.dispose]: () => server.stop(true) };
}

/** Opus behind the gateway address: the catalog's model with only its address changed. */
function gatewayOpus(url: string): Model {
	const opus = getBundledModel("anthropic", "claude-opus-5-5");
	if (!opus) throw new Error("Expected bundled claude-opus-5-5");
	return buildModel({ ...toModelSpec(opus), baseUrl: url });
}

/** Base64 image payloads of one request body, in order. */
function requestImages(body: unknown): string[] {
	const images: string[] = [];
	const walk = (value: unknown) => {
		if (Array.isArray(value)) {
			for (const item of value) walk(item);
		} else if (value && typeof value === "object") {
			const record = value as Record<string, unknown>;
			const source = record.source as Record<string, unknown> | undefined;
			if (record.type === "image" && typeof source?.data === "string") images.push(source.data);
			for (const item of Object.values(record)) walk(item);
		}
	};
	walk(body);
	return images;
}

const sessions: AgentSession[] = [];
const dirs: TempDir[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	for (const dir of dirs.splice(0)) dir.removeSync();
	vi.restoreAllMocks();
});

async function openSession(model: Model, sessionManager: SessionManager, dir: TempDir): Promise<AgentSession> {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime(model.provider, "test-key");
	const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
	vi.spyOn(registry, "find").mockImplementation((provider, id) =>
		provider === model.provider && id === model.id ? model : undefined,
	);
	vi.spyOn(registry, "getAvailable").mockReturnValue([model]);
	vi.spyOn(registry, "getAll").mockReturnValue([model]);
	const { session } = await createAgentSession({
		cwd: dir.path(),
		agentDir: dir.path(),
		sessionManager,
		authStorage,
		modelRegistry: registry,
		settings: Settings.isolated({
			"compaction.enabled": true,
			"compaction.methodOrder": ["snapcompact"],
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 4000,
			"retry.enabled": false,
		}),
		model,
		toolNames: [],
		disableExtensionDiscovery: true,
		contextFiles: [],
		skills: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	} as never);
	sessions.push(session);
	return session;
}

/** A person's screenshot: a valid RGB PNG of noise deflate cannot shrink, about 1.4 MB of base64. */
function screenshot(seed: number): ImageContent {
	const pixels = new Uint32Array((700 * 500 * 3) / 4);
	let state = seed;
	for (let i = 0; i < pixels.length; i++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		pixels[i] = state;
	}
	return {
		type: "image",
		mimeType: "image/png",
		data: encodeRawPng(new Uint8Array(pixels.buffer), 700, 500, 3).toString("base64"),
	};
}

/** Pixel width of a base64 PNG, from its IHDR. */
function pngWidth(data: string): number {
	return Buffer.from(data.slice(0, 64), "base64").readUInt32BE(16);
}

/** The body the gateway gets for `text`, sent as the next prompt. */
async function requestFor(session: AgentSession, gateway: Gateway, text: string, images?: ImageContent[]) {
	const before = gateway.bodies.length;
	await session.prompt(text, images ? { images } : undefined);
	const body = gateway.bodies.slice(before).findLast(b => JSON.stringify(b).includes(text));
	if (!body) throw new Error(`The gateway got no request for "${text}"`);
	return body;
}

/** Notices a request carries in place of archive pages that did not fit its budgets. */
const DROPPED_PAGES = /archived image frames? could not be included|snapcompact image middle omitted/;

function archiveOf(manager: SessionManager): snapcompact.Archive | undefined {
	const entry = manager.getBranch().findLast(e => e.type === "compaction");
	return entry?.type === "compaction" ? snapcompact.getPreservedArchive(entry.preserveData) : undefined;
}

/** A gateway session holding a fresh snapcompact archive of a long, dense history. */
async function compactedSession(gateway: Gateway) {
	const dir = TempDir.createSync("snapcompact-gateway-");
	dirs.push(dir);
	const model = gatewayOpus(gateway.url);
	expect(snapcompact.frameDataBytesBudget(model)).toBe(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET);
	const manager = SessionManager.inMemory(dir.path());
	seedHistory(manager, 120);
	const session = await openSession(model, manager, dir);
	await session.compact(undefined, { mode: "snapcompact" });
	const frames = archiveOf(manager)?.frames ?? [];
	console.log("archive frames", frames.length, "bytes", frames.map(frame => frame.data.length).join(","));
	return { session, manager };
}

describe("a full snapcompact archive behind a gateway address", () => {
	it("sends every page of a new compaction", async () => {
		using gateway = startGateway();
		const { session } = await compactedSession(gateway);

		const body = await requestFor(session, gateway, "Continue from the archive.");
		const pages = requestImages(body).length;
		console.log("new compaction: pages in request", pages);
		expect(pages).toBe(FULL_ARCHIVE_PAGES);
		expect(JSON.stringify(body)).not.toMatch(DROPPED_PAGES);
	}, 120_000);

	it("sends every page of an archive 0f5a4af0 wrote, opened without its stored pictures", async () => {
		using gateway = startGateway();
		const dir = TempDir.createSync("snapcompact-gateway-");
		dirs.push(dir);
		const sessionsDir = dir.join("sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });
		const file = path.join(sessionsDir, "archive.jsonl");
		fs.writeFileSync(file, gunzipSync(fs.readFileSync(FIXTURE)));
		const manager = await SessionManager.open(file, sessionsDir);
		// 0f5a4af0 sent all 17 of these pages; its session file keeps their text, not their pictures.
		expect(archiveOf(manager)?.frames).toHaveLength(FULL_ARCHIVE_PAGES);
		const session = await openSession(gatewayOpus(gateway.url), manager, dir);

		// The archive is drawn again from its text, in the shape this build reads best, and every page goes out.
		const body = await requestFor(session, gateway, "Continue from the archive.");
		const pages = requestImages(body).length;
		const sent = JSON.stringify(body);
		const dropped = sent.match(DROPPED_PAGES)?.[0];
		console.log("0f5a4af0 archive: pages in request", pages, "dropped notice", dropped ?? "none");
		expect(pages).toBeGreaterThan(0);
		expect(dropped).toBeUndefined();
		// Its oldest and newest turns still reach the model, so a shorter archive cannot pass by losing its ends.
		const turns = [...(archiveOf(manager)?.text ?? "").matchAll(/turn (\d+):/g)].map(match => Number(match[1]));
		expect(turns.length).toBeGreaterThan(0);
		expect(sent).toContain(`turn ${Math.min(...turns)}:`);
		expect(sent).toContain(`turn ${Math.max(...turns)}:`);
		// A redraw that drops middle pages reports more dropped characters than the archive itself.
		const reported = sent.match(/About ([\d,]+) characters of older middle history dropped/)?.[1] ?? "0";
		expect(Number(reported.replaceAll(",", ""))).toBe(archiveOf(manager)?.truncatedChars ?? 0);
	}, 120_000);

	it("sends every page beside the person's own screenshots", async () => {
		using gateway = startGateway();
		const { session } = await compactedSession(gateway);
		const shots = [1, 2, 3, 4].map(seed => screenshot(seed * 7919));
		await requestFor(session, gateway, "Here are my screenshots.", shots);

		const images = requestImages(await requestFor(session, gateway, "Continue from the archive."));
		// The send path may encode a screenshot again; a page is a PNG as wide as the shape's frame.
		const isPage = (data: string) => data.startsWith("iVBORw0KGgo") && pngWidth(data) === FRAME_EDGE;
		const pages = images.filter(isPage).length;
		const seen = images.length - pages;
		console.log(
			"with screenshots: pages",
			pages,
			"screenshots",
			seen,
			"bytes",
			images.reduce((sum, data) => sum + data.length, 0),
		);
		expect(seen).toBe(shots.length);
		expect(pages).toBe(FULL_ARCHIVE_PAGES);
	}, 120_000);

	it("keeps the archive's text across a second compaction", async () => {
		using gateway = startGateway();
		const { session, manager } = await compactedSession(gateway);
		await requestFor(session, gateway, "Continue from the archive.");
		seedHistory(manager, 40, 120);
		await session.compact(undefined, { mode: "snapcompact" });

		const text = archiveOf(manager)?.text ?? "";
		const turns = [...text.matchAll(/turn (\d+):/g)].map(match => Number(match[1]));
		console.log(
			"second compaction: text chars",
			text.length,
			"turns",
			[...new Set(turns)].sort((a, b) => a - b).join(","),
		);
		// 0f5a4af0 keeps the oldest 16 turns and turns 93 to 158 in this text; a page the first archive dropped
		// would leave its turns out of the second archive for good.
		const kept = [...Array.from({ length: 16 }, (_, i) => i), ...Array.from({ length: 66 }, (_, i) => 93 + i)];
		expect(kept.filter(turn => !turns.includes(turn))).toEqual([]);
	}, 120_000);
});
