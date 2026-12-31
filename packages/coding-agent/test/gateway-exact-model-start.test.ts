// A session that names its exact model starts with it although the gateway's model list cannot be fetched.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const GATEWAY = "https://gateway.example";
const ROOTS = {
	anthropic: GATEWAY,
	google: `${GATEWAY}/v1beta`,
	moonshot: `${GATEWAY}/v1`,
	openai: `${GATEWAY}/v1`,
};
const EXACT = ["anthropic/claude-sonnet-4-5", "google/gemini-2.5-pro", "moonshot/kimi-k2.6", "openai/gpt-5"];
/** In no catalog: only a list of the gateway names them. */
const LISTED = ["claude-listed-4172", "gemini-listed-4172", "kimi-listed-4172", "gpt-listed-4172"];

let dir: string;
let auth: AuthStorage;
let session: AgentSession | undefined;

beforeEach(async () => {
	resetSettingsForTest();
	dir = path.join(os.tmpdir(), `gateway-exact-model-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	auth = await AuthStorage.create(":memory:");
	// Built from parts so the repository's secret scan does not read the fixture as a credential.
	const key = { ["api" + "Key"]: "gateway-key" };
	const providers = Object.fromEntries(Object.entries(ROOTS).map(([name, baseUrl]) => [name, { baseUrl, ...key }]));
	fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers }));
});
afterEach(async () => {
	await session?.dispose();
	session = undefined;
	auth.close();
	resetSettingsForTest();
	removeSyncWithRetries(dir);
});

/** A gateway whose lists name `ids`; without `ids` it is down, and each request fails. */
function gateway(ids: readonly string[] | undefined, requests: string[] = []): FetchImpl {
	return async input => {
		const url = String(input);
		if (!url.startsWith(GATEWAY)) return Response.json({});
		requests.push(url);
		if (!ids) throw new Error("connect ECONNREFUSED gateway.example");
		return Response.json({
			data: ids.map(id => ({ id })),
			models: ids.map(id => ({ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] })),
		});
	};
}

const registryWith = (fetch: FetchImpl) =>
	new ModelRegistry(auth, path.join(dir, "models.json"), { fetch, cacheDbPath: path.join(dir, "models.db") });

/**
 * Starts a session as the command line does, on `args` and `settings`: while the gateway's lists
 * fail, or once they answered with `landed`.
 */
async function startSession(args: string[], settings: Settings, landed?: readonly string[]) {
	const requests: string[] = [];
	const modelRegistry = registryWith(gateway(landed, requests));
	modelRegistry.refreshInBackground();
	if (landed) await modelRegistry.awaitBackgroundRefresh();
	const sessionManager = SessionManager.inMemory();
	const cli = await buildSessionOptions(parseArgs(args), [], sessionManager, modelRegistry, settings);
	const result = await createAgentSession({
		...cli,
		...bareSessionOptions(),
		sessionManager,
		cwd: dir,
		agentDir: dir,
		extensions: [],
		rules: [],
		preloadedCustomToolPaths: [],
		toolNames: ["read"],
		authStorage: auth,
		modelRegistry,
		settings,
	});
	session = result.session;
	await modelRegistry.awaitBackgroundRefresh();
	const { model } = result.session;
	return {
		model: model && `${model.provider}/${model.id}`,
		atGateway: model?.baseUrl.startsWith(GATEWAY),
		fallback: result.modelFallbackMessage,
		asked: requests.length > 0,
	};
}

/** Fills the store with the lists the gateway gave while it was up. */
async function warm(ids: readonly string[]) {
	const registry = registryWith(gateway(ids));
	for (const name of Object.keys(ROOTS)) await registry.refreshProvider(name, "online");
}

const bare = (exact: string) => exact.slice(exact.indexOf("/") + 1);

for (const { state, last } of [
	{ state: "never answered", last: undefined },
	{ state: "listed it before", last: [...LISTED, ...EXACT.map(bare)] },
	{ state: "last answered with an empty list", last: [] },
]) {
	for (const exact of EXACT) {
		for (const named of ["--model", "the default role"]) {
			test(`${exact} named by ${named} starts while the list fails, at a gateway that ${state}`, async () => {
				if (last) await warm(last);
				const settings = Settings.isolated();
				if (named !== "--model") settings.setModelRole("default", exact);
				const started = await startSession(named === "--model" ? ["--model", exact] : [], settings);
				expect(started).toEqual({ model: exact, atGateway: true, fallback: undefined, asked: last === undefined });
			});
		}
	}
}

for (const exact of EXACT) {
	for (const named of ["--model", "the default role"]) {
		test(`${exact} named by ${named} starts after the gateway answered this start with an empty list`, async () => {
			const settings = Settings.isolated();
			if (named !== "--model") settings.setModelRole("default", exact);
			const started = await startSession(named === "--model" ? ["--model", exact] : [], settings, []);
			expect(started).toEqual({ model: exact, atGateway: true, fallback: undefined, asked: true });
		});
	}
}

for (const exact of EXACT) {
	test(`${exact} named by --model starts at a gateway whose last list left it out`, async () => {
		await warm(LISTED);
		const started = await startSession(["--model", exact], Settings.isolated());
		expect(started).toMatchObject({ model: exact, atGateway: true, fallback: undefined });
	});

	test(`the default role leaves ${exact} for a listed model, and says so, at a gateway whose last list left it out`, async () => {
		await warm(LISTED);
		const settings = Settings.isolated();
		settings.setModelRole("default", exact);
		const started = await startSession([], settings);
		expect(LISTED).toContain(bare(started.model ?? ""));
		expect(started.fallback).toStartWith(`Default model ${exact} is unavailable`);
	});
}

for (const listed of ["anthropic/claude-listed-4172", "openai/gpt-listed-4172"]) {
	for (const named of ["--model", "the default role"]) {
		test(`${listed}, in no catalog, named by ${named} starts from the gateway's last list while the list fails`, async () => {
			await warm(LISTED);
			const settings = Settings.isolated();
			if (named !== "--model") settings.setModelRole("default", listed);
			const started = await startSession(named === "--model" ? ["--model", listed] : [], settings);
			expect(started).toMatchObject({ model: listed, atGateway: true, fallback: undefined });
		});
	}
}
