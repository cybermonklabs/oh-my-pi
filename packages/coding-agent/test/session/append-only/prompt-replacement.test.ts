/**
 * A `before_agent_start` hook that opts in with `replaceSystemPromptPrefix` replaces the leading `developer` items of
 * a prefix-bound GPT-6.2 session: a prompt with other bytes than the committed head's folds the head once, and the
 * request that sends the fold carries the visible conversation without the old chain's reasoning. The same bytes
 * change nothing.
 */
import { expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { heldOpen, textOf } from "../../helpers/anthropic-gateway";
import { responsesTextAnswer } from "../../helpers/openai-gateway";
import {
	APPEND_ONLY_TARGETS,
	changePersonality,
	committedHeads,
	defaultSettings,
	expectAddedTool,
	expectPrefix,
	expectPromptChange,
	FULL_REQUEST_TARGETS,
	findModel,
	GPT62,
	inventory,
	leadingDeveloperTexts,
	headOf,
	logical,
	lookupTool,
	OPUS,
	PRAGMATIC,
	type RecordedRequest,
	ROW_TIMEOUT_MS,
	restartPrompt,
	settleSettingsChange,
	toolNames,
	type WireRequest,
	wireNotices,
	withSwitchingSession,
} from "./harness";

const PASSAGE = "Trial passage: name the check before you run it.";
const OTHER_PASSAGE = "Trial passage: name the owner before you ask.";
const TOLD = "<retry-rule>Read the log before you retry.</retry-rule>";

/** The turn's prompt a hook builds: the base with `passage`, `passage` `alone`, or the base; `optIn` replaces with it. */
interface TurnPrompt {
	passage?: string;
	alone?: boolean;
	optIn: boolean;
}

/** A hook that builds the prompt `current()` gives, and leaves the prompt alone where it gives none. */
function promptHook(current: () => TurnPrompt | undefined): ExtensionFactory {
	return pi => {
		pi.on("before_agent_start", event => {
			const turn = current();
			if (!turn) return undefined;
			return {
				systemPrompt: [...(turn.alone ? [] : event.systemPrompt), ...(turn.passage ? [turn.passage] : [])],
				...(turn.optIn ? { replaceSystemPromptPrefix: true } : {}),
			};
		});
	};
}

function reasoningOf(turn: number): string {
	return `opaque-fixture-${turn}`;
}

/** A text reply that also carries an encrypted reasoning item, {@link reasoningOf} its turn. */
async function answerWithReasoning(turn: number): Promise<Response> {
	const reasoning = { type: "reasoning", id: `rs_${turn}`, summary: [], encrypted_content: reasoningOf(turn) };
	const events = [
		{ type: "response.output_item.added", output_index: 1, item: { ...reasoning, encrypted_content: undefined } },
		{ type: "response.output_item.done", output_index: 1, item: reasoning },
	];
	const text = await responsesTextAnswer(turn, `seen ${turn}`).text();
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + text, {
		headers: { "content-type": "text/event-stream" },
	});
}

const reply = (_request: WireRequest, turn: number, messages: boolean) =>
	messages ? undefined : answerWithReasoning(turn);

/** The developer items a full request sends besides its leading system prompt. */
function laterDeveloperItems(request: WireRequest) {
	const leading = leadingDeveloperTexts(request).length;
	return (request.input ?? []).slice(leading).filter(item => item.role === "developer");
}

/** `request` sends a fold: in full, with the visible conversation of `turns` earlier turns and none of their reasoning. */
function expectFold(request: RecordedRequest, turns: number): void {
	const { body } = request;
	expect(body.previous_response_id, "the fold continued the old response chain").toBeUndefined();
	const input = JSON.stringify(body.input);
	for (let turn = 1; turn <= turns; turn++) {
		expect(input, `the reply of turn ${turn} is gone`).toContain(`seen ${turn}`);
		expect(input, `the reasoning of turn ${turn} was sent under the new prompt`).not.toContain(reasoningOf(turn));
	}
	expect(laterDeveloperItems(body), "a notice told the change the fold made").toEqual([]);
}

inventory(
	"prompt-replacement after a trial ended while no process ran",
	() => {
		let turn: TurnPrompt = { passage: PASSAGE, optIn: true };
		const options = { extensions: [promptHook(() => turn)] };
		return {
			count: 3,
			customPrefix: true,
			options,
			reply,
			async drive({ session }) {
				await session.prompt("During the trial.");
			},
			restarts: [
				{
					options,
					async drive({ session }) {
						turn = { optIn: true };
						await session.prompt("After the trial.");
					},
				},
				restartPrompt("After another restart.", options),
			],
			assert(requests, { session }) {
				const [trial, after, later] = logical(requests);
				const { instructions, input } = requests[1]!.body;
				expect(JSON.stringify([instructions, input]), "the ended trial's text").not.toContain(PASSAGE);
				expect(leadingDeveloperTexts(trial!).at(-1)).toBe(PASSAGE);
				expect(leadingDeveloperTexts(after!)).toEqual(leadingDeveloperTexts(trial!).slice(0, -1));
				expectFold(requests[1]!, 1);
				expect(textOf(after!.input)).toContain("During the trial.");
				expectPrefix(after!, later!);
				expect(JSON.stringify(later!.input), "the reasoning under the new prompt").toContain(reasoningOf(2));
				expect(committedHeads(session)).toHaveLength(2);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

inventory(
	"prompt-replacement in a running session",
	() => {
		let turn: TurnPrompt = { optIn: true };
		const epochs: number[] = [];
		return {
			count: 4,
			customPrefix: true,
			options: { extensions: [promptHook(() => turn)] },
			reply,
			async drive({ session }) {
				const run = async (prompt: string) => {
					await session.prompt(prompt);
					epochs.push(session.sentFormEpochFor(session.model!));
				};
				await run("Before the trial.");
				turn = { passage: PASSAGE, optIn: true };
				await run("First turn of the trial.");
				await run("Second turn of the trial.");
				await run("Third turn of the trial.");
			},
			assert(requests, { session }) {
				const [before, first, second, third] = logical(requests);
				expect(leadingDeveloperTexts(first!)).toEqual([...leadingDeveloperTexts(before!), PASSAGE]);
				expectFold(requests[1]!, 1);
				expectPrefix(first!, second!);
				expectPrefix(second!, third!);
				expect(JSON.stringify(third!.input)).toContain(reasoningOf(2));
				expect(committedHeads(session)).toHaveLength(2);
				// The fold is a sanctioned move of the prefix, and the only one.
				expect(epochs[1]).toBeGreaterThan(epochs[0]!);
				expect(epochs.slice(2)).toEqual([epochs[1]!, epochs[1]!]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// The hook builds on the committed prompt while a change of it is held, so what it returns stays the committed head's.
inventory(
	"prompt-replacement that echoes the head while a prompt change is held",
	() => ({
		count: 3,
		options: { extensions: [promptHook(() => ({ passage: PASSAGE, optIn: true }))] },
		reply,
		async drive(fixture) {
			await fixture.session.prompt("First turn.");
			await changePersonality(fixture);
			await fixture.session.prompt("Second turn.");
			await fixture.session.prompt("Third turn.");
		},
		assert(requests, { session }) {
			const [first, second, third] = logical(requests);
			expectPromptChange(first!, second!, PRAGMATIC);
			expect(wireNotices(second!, third!)).toEqual([]);
			expect(committedHeads(session)).toHaveLength(1);
		},
	}),
	APPEND_ONLY_TARGETS,
);

inventory(
	"prompt-replacement takes a held prompt change with it",
	() => {
		let passage = PASSAGE;
		return {
			count: 3,
			customPrefix: true,
			options: { extensions: [promptHook(() => ({ passage, optIn: true }))] },
			reply,
			async drive(fixture) {
				await fixture.session.prompt("First turn.");
				await changePersonality(fixture);
				passage = OTHER_PASSAGE;
				await fixture.session.prompt("Second turn.");
				await fixture.session.prompt("Third turn.");
			},
			assert(requests, { session }) {
				const [, second, third] = logical(requests);
				const leading = leadingDeveloperTexts(second!);
				expect(leading.at(-1)).toBe(OTHER_PASSAGE);
				expect(JSON.stringify(leading)).toContain(PRAGMATIC);
				expectFold(requests[1]!, 1);
				expectPrefix(second!, third!);
				expect(wireNotices(second!, third!)).toEqual([]);
				expect(committedHeads(session)).toHaveLength(2);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// The change was told and then set back before the replacement: the notice that the base holds again, prepared over the
// same base, would tell the model a prompt without the replacement's text.
inventory(
	"prompt-replacement after a told prompt change was set back",
	() => {
		let turn: TurnPrompt | undefined;
		return {
			count: 4,
			customPrefix: true,
			options: { extensions: [promptHook(() => turn)] },
			reply,
			async drive(fixture) {
				const { session, settings } = fixture;
				await session.prompt("First turn.");
				await changePersonality(fixture);
				await session.prompt("Second turn.");
				cfgPersonality.override(settings, "default");
				await settleSettingsChange(session);
				turn = { passage: PASSAGE, optIn: true };
				await session.prompt("Third turn.");
				await session.prompt("Fourth turn.");
			},
			assert(requests) {
				const [first, second, third, fourth] = logical(requests);
				expectPromptChange(first!, second!, PRAGMATIC);
				expect(leadingDeveloperTexts(third!)).toEqual([...leadingDeveloperTexts(first!), PASSAGE]);
				expectFold(requests[2]!, 2);
				expectPrefix(third!, fourth!);
				expect(wireNotices(third!, fourth!)).toEqual([]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A tool and an effort the old chain carried in its input still hold after the fold, and a restart sends the same bytes.
inventory(
	"prompt-replacement after a carried tool and effort change",
	() => {
		let passage = PASSAGE;
		const options = { extensions: [promptHook(() => ({ passage, optIn: true }))] };
		return {
			count: 4,
			customPrefix: true,
			options,
			reply,
			async drive({ session }) {
				session.setThinkingLevel(ThinkingLevel.High);
				await session.prompt("First turn.");
				await session.refreshRpcHostTools([lookupTool()]);
				session.setThinkingLevel(ThinkingLevel.Low);
				await session.prompt("Second turn.");
				passage = OTHER_PASSAGE;
				await session.prompt("Third turn.");
			},
			restarts: [
				{
					options,
					async drive({ session }) {
						await session.refreshRpcHostTools([lookupTool()]);
						await session.prompt("After a restart.");
					},
				},
			],
			assert(requests) {
				const [first, second, third, fourth] = logical(requests);
				const { name } = lookupTool();
				expectAddedTool(first!, second!, name);
				expect(requests[2]!.body.previous_response_id).toBeUndefined();
				expect(JSON.stringify(third!.input)).not.toContain(reasoningOf(2));
				const carried = (third!.input ?? []).flatMap(({ type, tools }) =>
					type === "additional_tools" ? tools! : [],
				);
				const declared = [...toolNames(third!), ...toolNames({ ...third!, tools: carried })];
				expect(declared.filter(declaredName => declaredName === name)).toHaveLength(1);
				const update = third!.input?.findLast(({ type }) => type === "configuration_update");
				expect(update?.reasoning ?? third!.reasoning).toMatchObject({ effort: "low" });
				expectPrefix(third!, fourth!);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A notice told over the replaced prompt says nothing about the new one: the fold leaves it out, and a later change is
// told over the new prompt alone.
inventory(
	"prompt-replacement leaves out the notices told over the old prompt",
	() => {
		let turn: TurnPrompt | undefined;
		return {
			count: 4,
			customPrefix: true,
			options: { extensions: [promptHook(() => turn)] },
			reply,
			async drive({ session }) {
				await session.prompt("First turn.");
				turn = { passage: TOLD, optIn: false };
				await session.prompt("Second turn.");
				turn = { passage: PASSAGE, optIn: true };
				await session.prompt("Third turn.");
				turn = undefined;
				await session.prompt("Fourth turn.");
			},
			assert(requests) {
				const [first, second, third, fourth] = logical(requests);
				expectPromptChange(first!, second!, TOLD);
				expectFold(requests[2]!, 2);
				expect(textOf(third!.input)).not.toContain(TOLD);
				expectPrefix(third!, fourth!);
				expectPromptChange(third!, fourth!, "removed");
				const change = textOf(wireNotices(third!, fourth!));
				expect(change, "the notice counts the old prompt's section as told").not.toContain("retry-rule");
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// The head records the replacement even where it holds none of the base's blocks, so a restart knows what was sent.
inventory(
	"prompt-replacement with a prompt of fewer blocks than the base",
	() => {
		let turn: TurnPrompt = { passage: PASSAGE, alone: true, optIn: true };
		const options = { extensions: [promptHook(() => turn)] };
		return {
			count: 3,
			customPrefix: true,
			options,
			reply,
			async drive({ session }) {
				await session.prompt("First turn.");
			},
			restarts: [
				restartPrompt("After a restart.", options),
				{
					options,
					async drive({ session }) {
						turn = { passage: OTHER_PASSAGE, alone: true, optIn: true };
						await session.prompt("After another restart.");
					},
				},
			],
			assert(requests, { session }) {
				const [first, second, third] = logical(requests);
				expect(leadingDeveloperTexts(first!)).toEqual([PASSAGE]);
				expectPrefix(first!, second!);
				expect(JSON.stringify(second!.input)).toContain(reasoningOf(1));
				expect(leadingDeveloperTexts(third!)).toEqual([OTHER_PASSAGE]);
				expectFold(requests[2]!, 2);
				expect(committedHeads(session)).toHaveLength(2);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/** Remote compaction by the V1 endpoint, whose scripted answer is one opaque item, `fixture-compaction`. */
const REMOTE_COMPACTION = {
	...defaultSettings,
	"compaction.keepRecentTokens": 1,
	"compaction.methodOrder": ["remote"],
	"compaction.remoteStreamingV2Enabled": false,
};

// The opaque item holds what the model reasoned under the old prompt, so the model reads the history behind it instead,
// in the replacing process and after a restart, until a compaction under the new prompt.
inventory(
	"prompt-replacement after a remote compaction",
	() => {
		let passage = PASSAGE;
		const options = () => ({
			extensions: [promptHook(() => ({ passage, optIn: true }))],
			settings: Settings.isolated(REMOTE_COMPACTION),
		});
		return {
			customPrefix: true,
			options: options(),
			reply,
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
				await session.compact();
				await session.prompt("Under the compaction.");
				passage = OTHER_PASSAGE;
				await session.prompt("Replacing.");
			},
			restarts: [
				{
					options: async () => options(),
					async drive({ session }) {
						await session.prompt("After a restart.");
						await session.compact();
						await session.prompt("Under the next compaction.");
					},
				},
			],
			assert(requests) {
				const opaque = (request: WireRequest) => JSON.stringify(request.input).includes("fixture-compaction");
				const [first, , compacted, replacing, restarted, last] = logical(requests);
				expect(opaque(compacted!), "the control turn read the opaque item").toBe(true);
				expect(leadingDeveloperTexts(replacing!)).toEqual([
					...leadingDeveloperTexts(first!).slice(0, -1),
					OTHER_PASSAGE,
				]);
				expect(opaque(replacing!), "the opaque item went out under the new prompt").toBe(false);
				for (const turn of ["First turn.", "seen 1", "Second turn.", "seen 2", "Under the compaction.", "seen 4"]) {
					expect(textOf(replacing!.input), "the history behind the opaque item").toContain(turn);
				}
				expect(JSON.stringify(replacing!.input)).not.toContain("opaque-fixture-");
				expectPrefix(replacing!, restarted!);
				const next = requests.findLast(request => request.compact)!;
				expect(opaque(next.body), "the next compaction was built on the opaque item").toBe(false);
				expect(textOf(next.body.input)).toContain("First turn.");
				expect(opaque(last!), "the compaction under the new prompt is read again").toBe(true);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// The history behind the opaque item is over the window: a summary of it goes ahead of the replacing request, not the
// opaque compaction that a speculation made ready under the old prompt.
inventory(
	"prompt-replacement after a remote compaction whose history no longer fits",
	() => {
		let passage = PASSAGE;
		const long = (name: string) => `${name} ${"alpha beta gamma delta ".repeat(8_000)}`;
		return {
			customPrefix: true,
			modelsYml: models => models.replaceAll("contextWindow: 922000", "contextWindow: 120000"),
			options: {
				extensions: [promptHook(() => ({ passage, optIn: true }))],
				settings: Settings.isolated({ ...REMOTE_COMPACTION, "compaction.enabled": true }),
			},
			reply,
			async drive({ session }) {
				await session.prompt(long("First turn."));
				await session.prompt(long("Second turn."));
				await session.compact();
				await session.prompt(long("Under the compaction."));
				await session.prompt(long("Still under the compaction."));
				passage = OTHER_PASSAGE;
				await session.prompt("Replacing.");
			},
			assert(requests, { session }) {
				const [control, replacing] = ["Still under the compaction.", "Replacing."].map(
					prompt => requests.find(({ body }) => textOf(body.input?.at(-1)).includes(prompt))!.logical,
				);
				expect(JSON.stringify(control!.input), "the control turn").toContain("fixture-compaction");
				expect(leadingDeveloperTexts(replacing!).at(-1)).toBe(OTHER_PASSAGE);
				const input = JSON.stringify(replacing!.input);
				expect(input).not.toContain("fixture-compaction");
				expect(input.length, "the whole history went out").toBeLessThan(400_000);
				expect(session.sessionManager.getLatestCompaction()?.method).toBe("soft");
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// Input that joins a running turn replaces the prompt too. Over an opaque compaction it is told the change instead: the
// running loop cannot get the history behind the item back, and the next run does.
for (const native of [false, true]) {
	inventory(
		`prompt-replacement by input that joins a run${native ? " over a remote compaction" : ""}`,
		() => {
			let passage = PASSAGE;
			const held = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			return {
				customPrefix: true,
				options: {
					extensions: [promptHook(() => ({ passage, optIn: true }))],
					settings: Settings.isolated(REMOTE_COMPACTION),
				},
				async reply(request, turn, messages) {
					const response = (await reply(request, turn, messages))!;
					if (!textOf(request.input?.at(-1)).includes("Long turn.")) return response;
					held.resolve();
					return heldOpen(response, release.promise);
				},
				async drive({ session }) {
					await session.prompt("First turn.");
					if (native) await session.compact();
					const run = session.prompt("Long turn.");
					await held.promise;
					passage = OTHER_PASSAGE;
					await session.followUp("Joining the run.");
					release.resolve();
					await run;
					await session.waitForIdle();
					await session.prompt("Next run.");
				},
				assert(requests, { session }) {
					const [running, joined, next] = requests.slice(-3) as [
						RecordedRequest,
						RecordedRequest,
						RecordedRequest,
					];
					const turns = requests.filter(({ compact }) => !compact).length;
					expect(leadingDeveloperTexts(running.logical).at(-1)).toBe(PASSAGE);
					expect(leadingDeveloperTexts(next.logical).at(-1)).toBe(OTHER_PASSAGE);
					expect(JSON.stringify(next.logical.input)).not.toContain("fixture-compaction");
					expect(committedHeads(session)).toHaveLength(2 + Number(native));
					if (native) {
						expect(leadingDeveloperTexts(joined.logical).at(-1)).toBe(PASSAGE);
						const told = wireNotices(running.logical, joined.logical);
						expect(told).toHaveLength(1);
						expect(textOf(told)).toContain(OTHER_PASSAGE);
						expect(next.body.previous_response_id).toBeUndefined();
						expect(JSON.stringify(next.body.input)).not.toContain("opaque-fixture-");
						expect(laterDeveloperItems(next.body)).toEqual([]);
						expect(textOf(next.body.input)).toContain("First turn.");
					} else {
						expectFold(joined, turns - 2);
						expectPrefix(joined.logical, next.logical);
					}
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}

// A clock set back between two machines stamps a notice no later than the messages the replacement left behind.
for (const target of FULL_REQUEST_TARGETS) {
	it(
		`prompt-replacement tells a later change also after the clock went back / ${target.name}`,
		async () => {
			let turn: TurnPrompt | undefined = { optIn: true };
			await withSwitchingSession(
				target,
				{},
				reply,
				async ({ session }, { requests }) => {
					await session.prompt("First turn.");
					turn = { passage: PASSAGE, optIn: true };
					await session.prompt("Replacing.");
					const realNow = Date.now.bind(Date);
					const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() - 60 * 60_000);
					try {
						turn = undefined;
						await session.prompt("After the clock went back.");
						await session.prompt("One more turn.");
					} finally {
						clock.mockRestore();
					}
					const [, second, third, fourth] = requests.map(({ body }) => body);
					expectPromptChange(second!, third!, "removed");
					expect(wireNotices(third!, fourth!)).toEqual([]);
				},
				{ extensions: [promptHook(() => turn)] },
			);
		},
		ROW_TIMEOUT_MS,
	);
}

// A resumed head holds its secrets masked, and the hook's text holds the live value: that difference replaces nothing.
inventory(
	"prompt-replacement with an unchanged prompt that holds a masked secret",
	() => {
		const secret = "zq9-synthetic-replacement-key-7305";
		const extensions = [promptHook(() => ({ passage: `The fixture key is ${secret}.`, optIn: true }))];
		const options = () => ({
			extensions,
			settings: Settings.isolated({ ...defaultSettings, "secrets.maskSessionStore": true }),
		});
		return {
			count: 2,
			customPrefix: true,
			secret,
			options: options(),
			reply,
			async drive({ session }) {
				await session.prompt("First turn.");
			},
			restarts: [restartPrompt("After a restart.", async () => options())],
			assert(requests, { session }) {
				const heads = committedHeads(session);
				expect(heads).toHaveLength(1);
				expect(headOf(heads[0]).override?.at(-1)).toContain("[REDACTED:env:INVENTORY_SERVICE_API_KEY]");
				const [first, second] = logical(requests);
				expect(leadingDeveloperTexts(first!).at(-1)).toContain(secret);
				expect(JSON.stringify(second!.input)).toContain(reasoningOf(1));
				expect(laterDeveloperItems(second!)).toEqual([]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// The provider refuses the request that sends the fold, and another model's head takes the fold's place before the next.
for (const target of APPEND_ONLY_TARGETS) {
	it(
		`prompt-replacement whose first request was refused is recorded by the next one / ${target.name}`,
		async () => {
			let passage = PASSAGE;
			await withSwitchingSession(
				target,
				{},
				(request, turn, messages) =>
					turn === 2
						? Response.json({ error: { message: "refused" } }, { status: 400 })
						: reply(request, turn, messages),
				async ({ session, registry }, { requests, errors }) => {
					await session.prompt("On GPT-6.2.");
					passage = OTHER_PASSAGE;
					await session.prompt("Refused.");
					expect(committedHeads(session)).toHaveLength(1);
					await session.setModel(findModel(registry, OPUS));
					await session.prompt("On Opus.");
					await session.setModel(findModel(registry, GPT62));
					await session.prompt("Back on GPT-6.2.");
					expect(errors).toEqual([]);
					expect(requests.map(({ body }) => body.model)).toEqual([GPT62, GPT62, OPUS, GPT62]);
					expect(leadingDeveloperTexts(requests[3]!.body).at(-1)).toBe(OTHER_PASSAGE);
					expectFold(requests[3]!, 1);
					const heads = committedHeads(session);
					expect(heads).toHaveLength(2);
					expect(headOf(heads[1]).systemPrompt.at(-1)).toBe(OTHER_PASSAGE);
				},
				{ extensions: [promptHook(() => ({ passage, optIn: true }))] },
			);
		},
		ROW_TIMEOUT_MS,
	);
}

// The release before heads were recorded wrote its prompts under a type of its own, `system-prompt`. Nothing then says
// what the replies so far were sent with, so an opted-in prompt counts as another one.
inventory(
	"prompt-replacement in a session that recorded no head",
	() => {
		let turn: TurnPrompt | undefined;
		const options = { extensions: [promptHook(() => turn)] };
		return {
			count: 4,
			customPrefix: true,
			options,
			reply,
			async drive({ session }) {
				await session.prompt("First turn.");
				turn = { passage: TOLD, optIn: false };
				await session.prompt("Second turn.");
			},
			restarts: [
				{
					async before(file) {
						const jsonl = await Bun.file(file).text();
						expect(jsonl).toContain(`"customType":"committed-head"`);
						await Bun.write(
							file,
							jsonl.replaceAll(`"customType":"committed-head"`, `"customType":"system-prompt"`),
						);
					},
					options,
					async drive({ session }) {
						turn = { optIn: true };
						await session.prompt("After the upgrade.");
					},
				},
				restartPrompt("After a restart.", options),
			],
			assert(requests, { session }) {
				const [, second, third, fourth] = logical(requests);
				expect(textOf(second!.input), "the control turn was told the passage").toContain(TOLD);
				expectFold(requests[2]!, 2);
				expect(textOf(third!.input)).not.toContain(TOLD);
				expectPrefix(third!, fourth!);
				expect(JSON.stringify(fourth!.input)).toContain(reasoningOf(3));
				expect(committedHeads(session)).toHaveLength(1);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// Another model's turns move neither the head nor the reasoning of the one that keeps its prefix.
for (const target of FULL_REQUEST_TARGETS) {
	it(
		`prompt-replacement goes by the prompt the model itself was sent / ${target.name}`,
		async () => {
			let passage = PASSAGE;
			await withSwitchingSession(
				target,
				{},
				reply,
				async ({ session, registry }, { requests, errors }) => {
					await session.prompt("On GPT-6.2.");
					await session.setModel(findModel(registry, OPUS));
					passage = OTHER_PASSAGE;
					await session.prompt("On Opus.");
					await session.setModel(findModel(registry, GPT62));
					passage = PASSAGE;
					await session.prompt("Back on GPT-6.2 with its own prompt.");
					await session.setModel(findModel(registry, OPUS));
					passage = OTHER_PASSAGE;
					await session.prompt("On Opus again.");
					await session.setModel(findModel(registry, GPT62));
					await session.prompt("Back on GPT-6.2 with another prompt.");
					expect(errors).toEqual([]);
					expect(requests.map(({ body }) => body.model)).toEqual([GPT62, OPUS, GPT62, OPUS, GPT62]);
					expectPrefix(requests[0]!.body, requests[2]!.body);
					expect(JSON.stringify(requests[2]!.body.input)).toContain(reasoningOf(1));
					expect(leadingDeveloperTexts(requests[4]!.body).at(-1)).toBe(OTHER_PASSAGE);
					expectFold(requests[4]!, 4);
					expect(committedHeads(session)).toHaveLength(2);
				},
				{ extensions: [promptHook(() => ({ passage, optIn: true }))] },
			);
		},
		ROW_TIMEOUT_MS,
	);
}
