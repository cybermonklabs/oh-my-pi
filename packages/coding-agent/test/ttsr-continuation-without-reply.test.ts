/**
 * A prompt whose reply breaks a rule, and `waitForIdle()`, wait for the continuation that carries the rule's reminder.
 * Both return on their own when that continuation ends without a reply too.
 */
import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import {
	answer,
	gatewayModelsYml,
	gatewaySessionOptions,
	type MessagesRequest,
	mockGatewayFetch,
	streamedAnswer,
	textOf,
} from "./helpers/anthropic-gateway";

const TIMEOUT = 20_000;

function forbids(word: string, interruptMode: "always" | "never" = "always"): Rule {
	const path = `rules/no-${word}.md`;
	return {
		name: `no-${word}`,
		path,
		content: `Do not say ${word}.`,
		condition: [word],
		interruptMode,
		_source: { provider: "test", providerName: "test", path, level: "project" },
	};
}

const says = (turn: number, text: string): Response =>
	streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text }], "end_turn");

interface Scenario {
	/** Text of the first replies, each the reply to one request; an ordinary answer follows. */
	replies?: string[];
	rules?: Rule[];
	settings?: Record<string, unknown>;
	extensions?: ExtensionFactory[];
	deadline?: number;
	/** Arranges how the continuation ends, before the prompt. */
	arrange?: (session: AgentSession) => void;
}

/** Prompts once and hands over the session once the prompt returned and the session is idle. */
async function promptReturns(
	scenario: Scenario,
	check: (session: AgentSession, requests: MessagesRequest[]) => Promise<void> | void,
): Promise<void> {
	using dir = TempDir.createSync("@pi-ttsr-no-reply-");
	await Bun.write(dir.join("models.yml"), gatewayModelsYml());
	const authStorage = createInMemoryAuthStorage();
	const replies = scenario.replies ?? ["This reply is FORBIDDEN"];
	const { requests, restore } = mockGatewayFetch(turn => {
		const text = replies[turn - 1];
		return text === undefined ? answer(turn) : says(turn, text);
	});
	try {
		const modelRegistry = new ModelRegistry(authStorage, dir.join("models.yml"));
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.inMemory(dir.path()),
			authStorage,
			modelRegistry,
			model: modelRegistry.find("anthropic", "claude-opus-5-5"),
			settings: Settings.isolated({
				"retry.enabled": false,
				"compaction.enabled": false,
				"todo.enabled": false,
				"ttsr.enabled": true,
				...scenario.settings,
			}),
			toolNames: ["read"],
			contextFiles: [],
			skills: [],
			rules: scenario.rules ?? [forbids("FORBIDDEN")],
			extensions: scenario.extensions,
			deadline: scenario.deadline,
		});
		try {
			scenario.arrange?.(session);
			await withTimeout(session.prompt("Go"), 5_000, "prompt() still waits for a reply that never comes");
			await withTimeout(session.waitForIdle(), 5_000, "waitForIdle() still waits for a reply that never comes");
			await check(session, requests);
		} finally {
			await session.dispose();
		}
	} finally {
		restore();
		authStorage.close();
	}
}

/** Calls `end` in place of the session's second model call, the continuation's. */
function atSecondCall(session: AgentSession, end: () => { stop: true } | Promise<undefined>): void {
	let calls = 0;
	session.agent.addBeforeModelCall(() => (++calls === 2 ? end() : undefined));
}

const stopsSecondCall = (session: AgentSession): void => atSecondCall(session, () => ({ stop: true }));

describe("a rule's continuation that ends without a reply", () => {
	afterEach(() => {
		setSystemTime();
	});

	it.each<[string, Scenario]>([
		["a gate stops it, in keep mode", { settings: { "ttsr.contextMode": "keep" }, arrange: stopsSecondCall }],
		["a gate stops it, in discard mode", { settings: { "ttsr.contextMode": "discard" }, arrange: stopsSecondCall }],
		[
			"a gate stops the one that delivers a late notice",
			{
				rules: [forbids("FORBIDDEN", "never")],
				// The run, and the prompt with it, ends before the reply's slow handler lets the notice join the queue.
				extensions: [
					pi => {
						pi.on("message_end", async event => {
							if (event.message.role === "assistant") await Bun.sleep(50);
						});
					},
				],
				arrange: stopsSecondCall,
			},
		],
	])(
		"lets the session settle when %s, and the next prompt carries the reminder",
		async (_label, scenario) => {
			await promptReturns(scenario, async (session, requests) => {
				expect(requests).toHaveLength(1);
				expect(session.isTtsrAbortPending).toBe(false);
				await session.prompt("Go on");
				expect(requests).toHaveLength(2);
				expect(textOf(requests[1]!.messages)).toContain("Do not say FORBIDDEN.");
			});
		},
		TIMEOUT,
	);

	it(
		"lets the session settle when the cost cap refuses it",
		async () => {
			// A subagent on the same gate reaches the cap while the rule interrupts.
			const spend = (session: AgentSession) =>
				void session.subscribe(event => {
					if (event.type === "ttsr_triggered") session.costGate.record(2);
				});
			await promptReturns({ settings: { "session.maxCost": 1 }, arrange: spend }, (session, requests) => {
				expect(requests).toHaveLength(1);
				expect(session.costCapRefusal).toBeDefined();
				expect(session.isTtsrAbortPending).toBe(false);
			});
		},
		TIMEOUT,
	);

	it(
		"lets the session settle when the run's deadline has passed",
		async () => {
			const deadline = Date.now() + 600_000;
			const passDeadline = (session: AgentSession) =>
				void session.subscribe(event => {
					if (event.type === "ttsr_triggered") setSystemTime(deadline + 1);
				});
			await promptReturns({ deadline, arrange: passDeadline }, (session, requests) => {
				expect(requests).toHaveLength(1);
				expect(session.isTtsrAbortPending).toBe(false);
			});
		},
		TIMEOUT,
	);

	it.each<[string, (session: AgentSession) => void]>([
		[
			"before it starts",
			session =>
				void session.subscribe(event => {
					if (event.type === "ttsr_triggered") void session.dispose();
				}),
		],
		[
			"while a gate decides on it",
			session =>
				atSecondCall(session, async () => {
					void session.dispose();
					await Bun.sleep(50);
					return undefined;
				}),
		],
	])(
		"lets the session settle when it is disposed %s",
		async (_label, arrange) => {
			await promptReturns({ arrange }, (_session, requests) => expect(requests).toHaveLength(1));
		},
		TIMEOUT,
	);

	it(
		"still holds the prompt when its reply breaks another rule",
		async () => {
			await promptReturns(
				{ replies: ["This is FORBIDDEN", "This is BANNED"], rules: [forbids("FORBIDDEN"), forbids("BANNED")] },
				(session, requests) => {
					expect(requests).toHaveLength(3);
					expect(session.getLastAssistantMessage()).toMatchObject({ content: [{ type: "text", text: "seen 3" }] });
				},
			);
		},
		TIMEOUT,
	);
});
