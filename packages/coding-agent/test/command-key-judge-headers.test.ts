import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { JudgmentRequest, Questions } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import { clearConfigValueCache } from "../src/config/resolve-config-value";
import { Settings } from "../src/config/settings";
import { ChainJudge } from "../src/judgment";
import { AuthStorage } from "../src/session/auth-storage";
import { type FakeClocks, type KeySource, keySource, useFakeClocks } from "./helpers/command-key";

interface SentJudgment {
	key: string | null;
	source: string | null;
	literal: string | null;
	caller: string | null;
	questions: string[];
}

type KeyMode = "limited" | "unlimited" | "static" | "runtime";

function judgment(count = 1): JudgmentRequest {
	const questions: Questions = {};
	for (let i = 0; i < count; i++) questions[`q${i}`] = { type: "noul", instructions: `Is item ${i} ready?` };
	return { state: { ready: true }, questions };
}

function answer(ids: string[]): Response {
	return Response.json({
		model: "header-openjev-fixture",
		answers: Object.fromEntries(ids.map(id => [id, { type: "noul", noul: 1 }])),
		usage: { input_tokens: ids.length, output_tokens: ids.length },
	});
}

describe("native judge configured credential headers", () => {
	let dir: string;
	let clocks: FakeClocks;
	let source: KeySource;
	let storage: AuthStorage;
	let stopServer: (() => void) | undefined;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-key-judge-headers-"));
		clocks = useFakeClocks();
		source = keySource(dir, "judge");
		storage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		stopServer?.();
		stopServer = undefined;
		vi.restoreAllMocks();
		clearConfigValueCache();
		storage.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	function expire(): void {
		source.emit(source.token(2));
		clocks.monotonicMs += 3_000;
		clocks.wallMs += 3_000;
	}

	async function configured(
		sent: SentJudgment[],
		respond: (ids: string[], index: number) => Response | Promise<Response> = ids => answer(ids),
		mode: KeyMode = "limited",
	): Promise<ChainJudge> {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const body = (await request.json()) as { questions: Record<string, unknown> };
				const ids = Object.keys(body.questions);
				sent.push({
					key: request.headers.get("authorization"),
					source: request.headers.get("x-provider-credential"),
					literal: request.headers.get("x-literal-credential"),
					caller: request.headers.get("x-caller-credential"),
					questions: ids,
				});
				return respond(ids, sent.length);
			},
		});
		stopServer = () => server.stop(true);
		const modelsPath = path.join(dir, "models.yml");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					"judge-header-provider": {
						api: "typesafe",
						baseUrl: `http://127.0.0.1:${server.port}`,
						apiKey: mode === "static" ? source.token(7) : `!${source.command}`,
						...(mode === "unlimited" || mode === "static" ? {} : { apiKeyMaxAgeSeconds: 2 }),
						headers: {
							"x-provider-credential": `!${source.command}`,
							"x-literal-credential": source.token(1),
							"x-caller-credential": `!${source.command}`,
						},
						models: [
							{
								id: "header-openjev-fixture",
								name: "Configured header judge",
								kind: "judge",
								headers: { "x-caller-credential": source.token(1) },
							},
						],
					},
				},
			}),
		);
		if (mode === "runtime") storage.keys.setRuntime("judge-header-provider", source.token(9));
		const registry = new ModelRegistry(storage, modelsPath);
		return new ChainJudge({
			registry,
			settings: Settings.isolated({ modelRoles: { judge: "judge-header-provider/header-openjev-fixture" } }),
			purpose: "test",
		});
	}

	function credentials(key: string, header: string): Omit<SentJudgment, "questions"> {
		return {
			key: `Bearer ${key}`,
			source: header,
			literal: source.token(1),
			caller: source.token(1),
		};
	}

	test("the fifth chunk refreshes its emitted source header and key after the four-worker wave lasts 3 s", async () => {
		const sent: SentJudgment[] = [];
		const firstWave = Promise.withResolvers<void>();
		const chain = await configured(sent, async (ids, index) => {
			if (index <= 4) {
				if (index === 4) {
					expire();
					firstWave.resolve();
				}
				await firstWave.promise;
			}
			return answer(ids);
		});
		const result = await chain.judge(judgment(65));
		expect(sent.slice(0, 4).map(({ questions: _questions, ...headers }) => headers)).toEqual(
			Array.from({ length: 4 }, () => credentials(source.token(1), source.token(1))),
		);
		expect(sent[4]).toEqual({ ...credentials(source.token(2), source.token(2)), questions: ["q64"] });
		expect(sent.map(send => send.questions.length)).toEqual([16, 16, 16, 16, 1]);
		expect(result.answers.q64).toEqual({ type: "noul", noul: 1 });
		expect(result.usage.input).toBe(65);
		expect(source.runs()).toBe(2);
	});

	test("a within-chunk transient retry refreshes its source header alongside the already-live retry key", async () => {
		const sent: SentJudgment[] = [];
		const chain = await configured(sent, (ids, index) => {
			if (index === 1) {
				expire();
				return new Response("retry", { status: 429, headers: { "Retry-After": "0" } });
			}
			return answer(ids);
		});
		const result = await chain.judge(judgment());
		expect(sent).toEqual([
			{ ...credentials(source.token(1), source.token(1)), questions: ["q0"] },
			{ ...credentials(source.token(2), source.token(2)), questions: ["q0"] },
		]);
		expect(result.answers.q0).toEqual({ type: "noul", noul: 1 });
	});

	test("an auth retry refreshes the emitted configured source header without changing equal literals", async () => {
		const sent: SentJudgment[] = [];
		const chain = await configured(sent, (ids, index) => {
			if (index === 1) {
				expire();
				return new Response("invalid api key", { status: 401 });
			}
			return answer(ids);
		});
		await chain.judge(judgment());
		expect(sent).toEqual([
			{ ...credentials(source.token(1), source.token(1)), questions: ["q0"] },
			{ ...credentials(source.token(2), source.token(2)), questions: ["q0"] },
		]);
	});

	test("the same candidate resolves headers for two ordinary judgments and rejects an unbound image before sending", async () => {
		const sent: SentJudgment[] = [];
		const chain = await configured(sent);
		await chain.withCandidate(async judge => {
			await judge.judge(judgment());
			expire();
			await judge.judge(judgment());
			await expect(
				judge.judge({ state: {}, questions: { wrong: { type: "box", instructions: "Locate it", image: 0 } } }),
			).rejects.toThrow('box question "wrong" names image 0, but the request has 0 images');
		});
		expect(sent).toEqual([
			{ ...credentials(source.token(1), source.token(1)), questions: ["q0"] },
			{ ...credentials(source.token(2), source.token(2)), questions: ["q0"] },
		]);
	});

	for (const [mode, keyIndex] of [
		["unlimited", 1],
		["static", 7],
		["runtime", 9],
	] as const) {
		test(`${mode} credentials retain the original configured header snapshot across a transient retry`, async () => {
			const sent: SentJudgment[] = [];
			const chain = await configured(
				sent,
				(ids, index) => {
					if (index === 1) {
						expire();
						return new Response("retry", { status: 503, headers: { "Retry-After": "0" } });
					}
					return answer(ids);
				},
				mode,
			);
			await chain.judge(judgment());
			expect(sent).toEqual([
				{ ...credentials(source.token(keyIndex), source.token(1)), questions: ["q0"] },
				{ ...credentials(source.token(keyIndex), source.token(1)), questions: ["q0"] },
			]);
			expect(source.runs()).toBe(1);
		});
	}
});
