/**
 * Helpers for tests that drive a `!command` API key: a key command whose output and runs the test
 * controls, fake clocks for the age of its output, stub provider answers, and the credential a
 * request carried.
 */
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";

/** `value` as one single-quoted POSIX shell word. */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A `bun -e` command running `script`, for the platforms without `/bin/sh`. */
function scriptCommand(script: string): string {
	return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

/**
 * Command that appends one mark per run to `counterFile`, then prints the token in `tokenFile`;
 * the token `FAIL` makes it exit 1. With `gateFile`, each run waits after its mark until that
 * file exists.
 */
export function trackedTokenCommand(tokenFile: string, counterFile: string, gateFile?: string): string {
	if (process.platform !== "win32") {
		const gate = gateFile ? `while [ ! -e ${shellQuote(gateFile)} ]; do sleep 0.01; done; ` : "";
		return `printf 1 >> ${shellQuote(counterFile)}; ${gate}IFS= read -r token < ${shellQuote(tokenFile)}; [ "$token" = FAIL ] && exit 1; printf %s "$token"`;
	}
	const gate = gateFile ? `while(!fs.existsSync(${JSON.stringify(gateFile)}))Bun.sleepSync(10);` : "";
	return scriptCommand(
		`const fs=require("node:fs");fs.appendFileSync(${JSON.stringify(counterFile)}, "1");${gate}const token=fs.readFileSync(${JSON.stringify(tokenFile)}, "utf8").trim();if(token==="FAIL")process.exit(1);process.stdout.write(token);`,
	);
}

/** A key command a test drives: what its next run prints, and how often it ran. */
export interface KeySource {
	command: string;
	/** The `n`th token of this source (`<name>-<n>`); the command prints the first until the test emits another. */
	token(n: number): string;
	/** Token the next run of the command prints (`FAIL` makes it exit 1). */
	emit(token: string): void;
	/** How many runs of the command started. */
	runs(): number;
}

/** A key command over `<name>-token.txt` and `<name>-counter.txt` in `dir`; it prints `token(1)` until the test emits another. */
export function keySource(dir: string, name = "key"): KeySource {
	return createKeySource(dir, name);
}

function createKeySource(dir: string, name: string, gateFile?: string): KeySource {
	const tokenFile = path.join(dir, `${name}-token.txt`);
	const counterFile = path.join(dir, `${name}-counter.txt`);
	const token = (n: number): string => `${name}-${n}`;
	fs.writeFileSync(tokenFile, token(1));
	fs.writeFileSync(counterFile, "");
	return {
		command: trackedTokenCommand(tokenFile, counterFile, gateFile),
		token,
		emit: next => fs.writeFileSync(tokenFile, next),
		runs: () => fs.readFileSync(counterFile, "utf8").length,
	};
}

/** A {@link KeySource} whose runs can be held after they start. */
export interface GatedKeySource extends KeySource {
	/** Make each later run wait, once it has counted itself, until {@link GatedKeySource.openGate}. */
	closeGate(): void;
	/** Let every waiting run, and every later one, print its token. */
	openGate(): void;
	/**
	 * Resolve `true` once `count` runs have started, or `false` once `unless` settles first
	 * (the code under test finished without starting them).
	 */
	untilRuns(count: number, unless: Promise<unknown>): Promise<boolean>;
}

/** A {@link GatedKeySource} over `<name>-*` files in `dir`, its gate open. */
export function gatedKeySource(dir: string, name = "gated"): GatedKeySource {
	const gateFile = path.join(dir, `${name}-gate`);
	fs.writeFileSync(gateFile, "");
	const source = createKeySource(dir, name, gateFile);
	return {
		...source,
		closeGate: () => fs.rmSync(gateFile, { force: true }),
		openGate: () => fs.writeFileSync(gateFile, ""),
		async untilRuns(count, unless) {
			let settled = false;
			const done = () => {
				settled = true;
			};
			unless.then(done, done);
			while (source.runs() < count) {
				if (settled) return false;
				await Bun.sleep(5);
			}
			return true;
		},
	};
}

/** What the faked `performance.now()` (monotonic) and `Date.now()` (wall) return. */
export interface FakeClocks {
	monotonicMs: number;
	wallMs: number;
}

/**
 * Freeze `performance.now()` and `Date.now()`: from here on they return the readings of the
 * returned clocks, which move only when the test moves them. `vi.restoreAllMocks()` restores both.
 */
export function useFakeClocks(): FakeClocks {
	const clocks: FakeClocks = { monotonicMs: 1_000_000, wallMs: Date.now() };
	spyOn(performance, "now").mockImplementation(() => clocks.monotonicMs);
	spyOn(Date, "now").mockImplementation(() => clocks.wallMs);
	return clocks;
}

/** The headers one request carried: a `Request`'s own, with the init's over them. */
export function sentHeaders(input: string | URL | Request, init?: RequestInit): Headers {
	const headers = new Headers(input instanceof Request ? input.headers : undefined);
	for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
	return headers;
}

/** The credential one request carried: `x-api-key`, else `x-goog-api-key`, else the `Authorization` bearer. */
export function sentCredential(input: string | URL | Request, init?: RequestInit): string {
	const headers = sentHeaders(input, init);
	return (
		headers.get("x-api-key") ??
		headers.get("x-goog-api-key") ??
		headers.get("authorization")?.replace(/^Bearer /, "") ??
		""
	);
}

/** Minimal successful chat-completions SSE stream for the openai-completions provider. */
export function okChatCompletionStream(): Response {
	const chunks = [
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
		}),
		JSON.stringify({
			id: "cmpl",
			object: "chat.completion.chunk",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		}),
		"[DONE]",
	];
	return new Response(chunks.map(chunk => `data: ${chunk}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

/** Minimal successful `streamGenerateContent` SSE stream for the google-generative-ai provider. */
export function okGoogleStream(): Response {
	const chunk = {
		candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

export function unauthorizedResponse(): Response {
	return new Response(JSON.stringify({ error: { message: "invalid api key", type: "authentication_error" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});
}

/** Fetch that records each request's credential and streams a successful completion. */
export function recordingFetch(sent: string[]): FetchImpl {
	return async (input, init) => {
		sent.push(sentCredential(input, init));
		return okChatCompletionStream();
	};
}

/**
 * Fetch that records each request's credential and answers the first `rejections` requests 401,
 * calling `onReject` with the number of requests so far before each 401.
 */
export function rejectingFetch(sent: string[], rejections: number, onReject: (count: number) => void): FetchImpl {
	return async (input, init) => {
		sent.push(sentCredential(input, init));
		if (sent.length > rejections) return okChatCompletionStream();
		onReject(sent.length);
		return unauthorizedResponse();
	};
}

/** One chat-completions request from a client through the auth gateway's router; whether the client got a success. */
export async function routeThroughGateway(storage: AuthStorage, model: Model<Api>, fetch: FetchImpl): Promise<boolean> {
	const router = createAuthGatewayRouter({ storage, resolveModel: () => model, fetch });
	try {
		const response = await router.route(
			new Request("http://gateway.test/v1/chat/completions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: `${model.provider}/${model.id}`,
					messages: [{ role: "user", content: "hi" }],
					stream: false,
				}),
			}),
			"test",
		);
		await response.arrayBuffer();
		return response.ok;
	} finally {
		router.close();
	}
}
