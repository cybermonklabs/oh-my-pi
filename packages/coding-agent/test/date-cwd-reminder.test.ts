import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import type { Api, AssistantMessage, Context, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { registerCarryRule } from "@oh-my-pi/pi-coding-agent/session/cold-entry-policy";
import {
	createSessionDateCwdReminderJournal,
	DATE_CWD_REMINDER_CUSTOM_TYPE,
	DateCwdReminderInjector,
	type DateCwdReminderJournal,
	type DateCwdReminderPlacement,
	dateCwdPlacementsReducer,
	isDateCwdReminderControl,
	renderDateCwdReminder,
	selectDateCwdConversation,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionHistoryNotLoadedError } from "@oh-my-pi/pi-coding-agent/session/session-history-error";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-tui/chrome/local-date";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

describe("date-cwd-reminder", () => {
	afterEach(() => {
		clearCustomApis();
	});

	describe("DateCwdReminderInjector", () => {
		it("injects the first reminder without mutating the context", () => {
			const systemPrompt = ["PROJECT\n<critical>\n- Must act.\n</critical>"];
			const messages: Message[] = [{ role: "user", content: "hello", timestamp: 1 }, createAssistantMessage("hi")];
			const context: Context = { systemPrompt, messages };
			const injector = new DateCwdReminderInjector();

			const out = injector.transform(context, "2026-08-14", "/work/omp");

			expect(out).not.toBe(context);
			expect(out.systemPrompt).toBe(systemPrompt);
			expect(out.messages).not.toBe(messages);
			expect(out.messages[0]).toEqual({
				role: "user",
				content: `${renderDateCwdReminder("2026-08-14", "/work/omp")}\n\nhello`,
				timestamp: 1,
			});
			expect(out.messages[1]).toBe(messages[1]);
			expect(context.messages).toBe(messages);
		});

		it("prepends a text part before image parts", () => {
			const context: Context = {
				systemPrompt: ["system"],
				messages: [
					{
						role: "user",
						content: [{ type: "image", data: "img", mimeType: "image/png" }],
						timestamp: 1,
					},
				],
			};

			const out = new DateCwdReminderInjector().transform(context, "2026-08-14", "/work/omp");

			expect(out.messages[0]?.content).toEqual([
				{ type: "text", text: renderDateCwdReminder("2026-08-14", "/work/omp") },
				{ type: "image", data: "img", mimeType: "image/png" },
			]);
		});

		it("leaves contexts without a system prompt or user message untouched", () => {
			const injector = new DateCwdReminderInjector();
			const noSystem: Context = {
				systemPrompt: [],
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			};
			const noUser: Context = { systemPrompt: ["system"], messages: [createAssistantMessage("hi")] };

			expect(injector.transform(noSystem, "2026-08-14", "/cwd")).toBe(noSystem);
			expect(injector.transform(noUser, "2026-08-14", "/cwd")).toBe(noUser);
		});

		it("keeps prior reminder bytes and moves a changed reminder to the next user turn", () => {
			const injector = new DateCwdReminderInjector();
			const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
			const firstContext: Context = { systemPrompt: ["system"], messages: [firstUser] };

			const first = injector.transform(firstContext, "2026-08-14", "/old");
			const firstInjected = first.messages[0]!;
			const secondUser: Message = { role: "user", content: "second", timestamp: 2 };
			const second = injector.transform(
				{
					systemPrompt: firstContext.systemPrompt,
					messages: [firstUser, createAssistantMessage("done"), secondUser],
				},
				"2026-08-15",
				"/new",
			);

			expect(second.messages[0]).toBe(firstInjected);
			expect(second.messages[0]?.content).toBe(firstInjected.content);
			expect(second.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/new")}\n\nsecond`);
			expect(firstUser.content).toBe("first");
			expect(secondUser.content).toBe("second");
		});

		it("reuses injected message objects on provider request replay", () => {
			const injector = new DateCwdReminderInjector();
			const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
			const context: Context = { systemPrompt: ["system"], messages: [firstUser] };

			const first = injector.transform(context, "2026-08-14", "/work/omp");
			const replay = injector.transform({ ...context, messages: [...context.messages] }, "2026-08-14", "/work/omp");

			expect(replay.messages[0]).toBe(first.messages[0]);
		});

		it("keeps the reminders of turns a compaction retains when the first user turn changes", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const kept: Message = { role: "user", content: "kept", timestamp: 2 };
			const toolTurn = createAssistantMessage("calling a tool");
			// The cwd moves mid tool loop: the continuation carries the reminder as a control.
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/old");
			injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), kept, toolTurn] },
				"2026-08-14",
				"/old",
			);
			const live = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), kept, toolTurn] },
				"2026-08-14",
				"/new",
			);
			const control = live.messages.at(-1)!;
			expect(control.role).toBe("developer");

			// A compaction replaces everything before `kept` with a new summary turn.
			const summary: Message = { role: "user", content: "summary", timestamp: 3 };
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, kept, toolTurn] },
				"2026-08-14",
				"/new",
			);

			// The retained tail is sent exactly as before; only the new summary gets the current reminder.
			expect(after.messages.slice(1)).toEqual([kept, toolTurn, control]);
			expect(after.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-14", "/new")}\n\nsummary`);
		});

		it("appends a changed reminder when each request carries new copies of the earlier turns", () => {
			// Context hooks and secret obfuscation hand over equal but newly allocated messages per request.
			const injector = new DateCwdReminderInjector();
			const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
			const first = injector.transform({ systemPrompt: ["system"], messages: [firstUser] }, "2026-08-14", "/work");

			const secondUser: Message = { role: "user", content: "second", timestamp: 2 };
			const second = injector.transform(
				{
					systemPrompt: ["system"],
					messages: [structuredClone(firstUser), createAssistantMessage("done"), secondUser],
				},
				"2026-08-15",
				"/work",
			);

			expect(second.messages[0]?.content).toBe(first.messages[0]!.content);
			expect(second.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nsecond`);
		});

		it("keeps a mid-loop reminder behind its anchor when the turns are copied again", () => {
			const injector = new DateCwdReminderInjector();
			const user: Message = { role: "user", content: "first", timestamp: 1 };
			const toolResult = (id: string, timestamp: number): Message => ({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: id }],
				isError: false,
				timestamp,
			});
			const history: Message[] = [user, createAssistantMessage("call 1"), toolResult("call-1", 2)];
			injector.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
			// The date rolls over between tool continuations: no new user turn exists, so a control follows the tail.
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: structuredClone(history) },
				"2026-08-15",
				"/work",
			);
			const next = injector.transform(
				{
					systemPrompt: ["system"],
					messages: structuredClone([...history, createAssistantMessage("call 2"), toolResult("call-2", 3)]),
				},
				"2026-08-15",
				"/work",
			);

			const wire = (messages: Message[]) => messages.map(message => JSON.stringify([message.role, message.content]));
			expect(wire(next.messages).slice(0, rolled.messages.length)).toEqual(wire(rolled.messages));
			expect(wire(rolled.messages).at(-1)).toBe(
				JSON.stringify(["developer", renderDateCwdReminder("2026-08-15", "/work")]),
			);
			expect(next.messages).toHaveLength(rolled.messages.length + 2);
		});

		it("gives the newest of two identical same-millisecond turns the changed reminder", () => {
			// Programmatic steering can append a user turn byte-identical to an earlier one
			// within the same millisecond; the two must not share one reminder.
			const injector = new DateCwdReminderInjector();
			const user: Message = { role: "user", content: "ok", timestamp: 1 };
			const assistant = createAssistantMessage("a");
			injector.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: structuredClone([user, assistant, user]) },
				"2026-08-15",
				"/work",
			);

			expect(rolled.messages.map(message => message.content)).toEqual([
				`${renderDateCwdReminder("2026-08-14", "/work")}\n\nok`,
				assistant.content,
				`${renderDateCwdReminder("2026-08-15", "/work")}\n\nok`,
			]);
		});

		it("keeps the first reminder when the first turn's content is rewritten in place", () => {
			// Secret obfuscation re-renders an earlier turn once it learns a new secret.
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "token abc", timestamp: 1 };
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			const redacted: Message = { role: "user", content: "token [redacted]", timestamp: 1 };
			const next: Message = { role: "user", content: "second", timestamp: 4 };
			const out = injector.transform(
				{ systemPrompt: ["system"], messages: [redacted, createAssistantMessage("a"), next] },
				"2026-08-15",
				"/work",
			);

			expect(out.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-14", "/work")}\n\ntoken [redacted]`);
			expect(out.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nsecond`);
		});

		it("keeps a mid-loop reminder when its anchoring tool result is re-rendered", () => {
			// Image clamps and inline-snapshot transforms rewrite a tool result's content
			// between requests; the reminder already sent must stay where it was.
			const injector = new DateCwdReminderInjector();
			const user: Message = { role: "user", content: "first", timestamp: 1 };
			const toolResult: Message = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "FULL OUTPUT" }],
				isError: false,
				timestamp: 2,
			};
			injector.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [user, createAssistantMessage("call"), toolResult] },
				"2026-08-15",
				"/work",
			);
			const truncated: Message = { ...toolResult, content: [{ type: "text", text: "TRUNCATED" }] };
			const next = injector.transform(
				{
					systemPrompt: ["system"],
					messages: [user, createAssistantMessage("call"), truncated, createAssistantMessage("call 2")],
				},
				"2026-08-15",
				"/work",
			);

			const sent = rolled.messages.at(-1)!;
			expect([sent.role, sent.content]).toEqual(["developer", renderDateCwdReminder("2026-08-15", "/work")]);
			expect([next.messages[3]?.role, next.messages[3]?.content]).toEqual([sent.role, sent.content]);
			expect(isDateCwdReminderControl(next.messages[3]!)).toBe(true);
		});

		it("keeps a later turn's reminder when that turn's content is rewritten", () => {
			// Secret obfuscation re-renders any earlier turn once it learns a new secret.
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const second: Message = { role: "user", content: "token abc", timestamp: 2 };
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), second] },
				"2026-08-15",
				"/work",
			);
			const redacted: Message = { ...second, content: "token [redacted]" };
			const out = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), redacted] },
				"2026-08-15",
				"/work",
			);

			expect(out.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\ntoken [redacted]`);
		});

		it("keeps a retained turn's reminder when a compaction drops an identical same-millisecond turn", () => {
			const injector = new DateCwdReminderInjector();
			const user: Message = { role: "user", content: "ok", timestamp: 1 };
			const assistant = createAssistantMessage("a");
			injector.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: structuredClone([user, assistant, user]) },
				"2026-08-15",
				"/work",
			);
			// A compaction replaces the first turn and the assistant reply with a summary.
			const summary: Message = { role: "user", content: "summary", timestamp: 3 };
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, structuredClone(user)] },
				"2026-08-15",
				"/work",
			);

			expect(after.messages[1]?.content).toBe(rolled.messages[2]!.content);
			expect(after.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nsummary`);
		});

		it("drops a mid-loop reminder when a compaction drops the turn it was anchored to", () => {
			const injector = new DateCwdReminderInjector();
			const toolResult = (text: string): Message => ({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: 2,
			});
			const user: Message = { role: "user", content: "first", timestamp: 1 };
			const second = createAssistantMessage("b");
			injector.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
			// The date rolls over mid tool loop: the reminder follows the first result.
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [user, createAssistantMessage("a"), toolResult("one")] },
				"2026-08-15",
				"/work",
			);
			expect(rolled.messages.at(-1)?.role).toBe("developer");
			injector.transform(
				{
					systemPrompt: ["system"],
					messages: [user, createAssistantMessage("a"), toolResult("one"), second, toolResult("two")],
				},
				"2026-08-15",
				"/work",
			);
			// A compaction drops everything up to the second result, which never had
			// the reminder behind it; it must not inherit it from the dropped result.
			const summary: Message = { role: "user", content: "summary", timestamp: 3 };
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, second, toolResult("two")] },
				"2026-08-15",
				"/work",
			);

			expect(after.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
		});

		it("keeps a turn's reminder when a later same-millisecond turn is not resent", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const steer: Message = { role: "user", content: "go", timestamp: 5 };
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), steer] },
				"2026-08-15",
				"/work",
			);
			injector.transform(
				{
					systemPrompt: ["system"],
					messages: [
						first,
						createAssistantMessage("a"),
						steer,
						createAssistantMessage("b"),
						structuredClone(steer),
					],
				},
				"2026-08-15",
				"/work",
			);
			// The last turn is aborted and never resent; the earlier one keeps its bytes.
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), steer] },
				"2026-08-15",
				"/work",
			);

			expect(after.messages[2]?.content).toBe(rolled.messages[2]!.content);
			expect(after.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\ngo`);
		});

		it("keeps the main conversation's bytes when another conversation's request runs between two of its own", () => {
			// A side request can send a history of its own through the main loop's transform.
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const main = injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			// The clock crosses midnight, and the advisor asks its own question.
			const advisorTurn: Message = { role: "user", content: "review the turn", timestamp: 10 };
			const advisor = injector.transform(
				{ systemPrompt: ["advisor"], messages: [advisorTurn] },
				"2026-08-15",
				"/work",
			);
			const next: Message = { role: "user", content: "second", timestamp: 20 };
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), next] },
				"2026-08-15",
				"/work",
			);

			expect(advisor.messages[0]?.content).toBe(
				`${renderDateCwdReminder("2026-08-15", "/work")}\n\nreview the turn`,
			);
			expect(after.messages[0]?.content).toBe(main.messages[0]!.content);
			expect(after.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-14", "/work")}\n\nfirst`);
			expect(after.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nsecond`);
		});

		it("keeps a compaction's retained turns when another conversation's request came in between", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const kept: Message = { role: "user", content: "kept", timestamp: 2 };
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), kept] },
				"2026-08-15",
				"/work",
			);
			// A side request with a history of its own runs before the compaction's first request.
			injector.transform(
				{ systemPrompt: ["advisor"], messages: [{ role: "user", content: "review", timestamp: 10 }] },
				"2026-08-15",
				"/work",
			);
			const summary: Message = { role: "user", content: "summary", timestamp: 20 };
			const after = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, kept, createAssistantMessage("b")] },
				"2026-08-15",
				"/work",
			);

			expect(after.messages[1]?.content).toBe(rolled.messages[2]!.content);
			expect(after.messages[1]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nkept`);
		});

		// A context hook (superpowers' bootstrap) inserts its own first message, built afresh and
		// stamped `Date.now()`, on every request until the run ends.
		for (const { advisor: advisorRequests, label } of [
			{ advisor: "none", label: "" },
			// The side request's state sits between the main conversation's: the predecessor is not the newest state.
			{ advisor: "every", label: " with a side request before each request" },
			// The side request's state ages behind ten main requests, more than the injector keeps conversations for.
			{ advisor: "once", label: " with one side request ten requests back" },
		] as const) {
			it(`keeps a first turn a context hook re-creates under a new timestamp${label}`, () => {
				const injector = new DateCwdReminderInjector();
				const wire = (messages: Message[]) =>
					messages.map(message => JSON.stringify([message.role, message.content]));
				let stamp = 1000;
				const task: Message = { role: "user", content: "task", timestamp: 1 };
				const advisorTurn: Message = { role: "user", content: "review the turn", timestamp: 2 };
				const history: Message[] = [task];
				const main = (date: string) =>
					injector.transform(
						{
							systemPrompt: ["system"],
							messages: [{ role: "user", content: "BOOTSTRAP", timestamp: stamp++ }, ...history],
						},
						date,
						"/work",
					);
				const advisor = (date: string) =>
					injector.transform({ systemPrompt: ["advisor"], messages: [advisorTurn] }, date, "/work");
				const sent: string[][] = [];
				let firstAdvisor: Context | undefined;
				for (let request = 0; request < 10; request++) {
					if (advisorRequests === "every" || (advisorRequests === "once" && request === 0)) {
						const out = advisor("2026-08-14");
						firstAdvisor ??= out;
					}
					sent.push(wire(main("2026-08-14").messages));
					history.push(createAssistantMessage(`call ${request}`), {
						role: "toolResult",
						toolCallId: `call-${request}`,
						toolName: "read",
						content: [{ type: "text", text: `result ${request}` }],
						isError: false,
						timestamp: 10 + request,
					});
				}
				const rolledAdvisor = advisorRequests === "none" ? undefined : advisor("2026-08-15");
				sent.push(wire(main("2026-08-15").messages));
				history.push(createAssistantMessage("call last"));
				sent.push(wire(main("2026-08-15").messages));

				for (let request = 1; request < sent.length; request++) {
					expect(sent[request]!.slice(0, sent[request - 1]!.length)).toEqual(sent[request - 1]!);
				}
				expect(sent[0]![0]).toBe(
					JSON.stringify(["user", `${renderDateCwdReminder("2026-08-14", "/work")}\n\nBOOTSTRAP`]),
				);
				const control = JSON.stringify(["developer", renderDateCwdReminder("2026-08-15", "/work")]);
				expect(sent.at(-2)!.at(-1)).toBe(control);
				expect(sent.at(-1)!.filter(message => message === control)).toHaveLength(1);
				if (rolledAdvisor) expect(rolledAdvisor.messages[0]?.content).toBe(firstAdvisor!.messages[0]!.content);
			});
		}

		for (const recreated of [false, true]) {
			it(`tells the model the new date again when a request leaves out the turn that carried it${recreated ? " under a re-created first turn" : ""}`, () => {
				// A side request (/btw) appends its own question to the history; the question takes the new
				// date, and the next main request does not resend it.
				const injector = new DateCwdReminderInjector();
				let stamp = 1000;
				const head = (): Message[] =>
					recreated ? [{ role: "user", content: "BOOTSTRAP", timestamp: stamp++ }] : [];
				const task: Message = { role: "user", content: "task", timestamp: 1 };
				const assistant = createAssistantMessage("call 1");
				const toolResult: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "result" }],
					isError: false,
					timestamp: 3,
				};
				const question: Message = { role: "user", content: "side question", timestamp: 50 };
				injector.transform({ systemPrompt: ["system"], messages: [...head(), task] }, "2026-08-14", "/work");
				const side = injector.transform(
					{ systemPrompt: ["system"], messages: [...head(), task, assistant, toolResult, question] },
					"2026-08-15",
					"/work",
				);
				const main = injector.transform(
					{ systemPrompt: ["system"], messages: [...head(), task, assistant, toolResult] },
					"2026-08-15",
					"/work",
				);

				const newDate = renderDateCwdReminder("2026-08-15", "/work");
				expect(side.messages.at(-1)?.content).toBe(`${newDate}\n\nside question`);
				expect(JSON.stringify([main.messages.at(-1)?.role, main.messages.at(-1)?.content])).toBe(
					JSON.stringify(["developer", newDate]),
				);
			});
		}

		it("leaves a re-created turn after a compaction summary unchanged when the date rolls over", () => {
			// The same hook inserts its bootstrap behind the summary, ahead of the turns that follow it,
			// so it is not the first user turn.
			const injector = new DateCwdReminderInjector();
			const wire = (messages: Message[]) => messages.map(message => JSON.stringify([message.role, message.content]));
			const summary: Message = { role: "user", content: "summary", timestamp: 5 };
			const prompt: Message = { role: "user", content: "next step", timestamp: 6 };
			const bootstrap = (timestamp: number): Message => ({ role: "user", content: "BOOTSTRAP", timestamp });
			const toolResult: Message = {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "result" }],
				isError: false,
				timestamp: 7,
			};
			const assistant = createAssistantMessage("call 1");
			const first = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, bootstrap(1000), prompt] },
				"2026-08-14",
				"/work",
			);
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [summary, bootstrap(1001), prompt, assistant, toolResult] },
				"2026-08-15",
				"/work",
			);

			expect(wire(rolled.messages).slice(0, first.messages.length)).toEqual(wire(first.messages));
			expect(rolled.messages[1]?.content).toBe("BOOTSTRAP");
			expect(wire(rolled.messages).at(-1)).toBe(
				JSON.stringify(["developer", renderDateCwdReminder("2026-08-15", "/work")]),
			);
		});

		it("tells the model the date again after a branch back to before the turn that carried it", () => {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const assistant = createAssistantMessage("a");
			injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
			const carrier: Message = { role: "user", content: "second", timestamp: 20 };
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [first, assistant, carrier] },
				"2026-08-15",
				"/work",
			);
			// `/branch` back to before `second`: the new turn replaces it.
			const replacement: Message = { role: "user", content: "instead", timestamp: 30 };
			const branched = injector.transform(
				{ systemPrompt: ["system"], messages: [first, assistant, replacement] },
				"2026-08-15",
				"/work",
			);

			const newDate = renderDateCwdReminder("2026-08-15", "/work");
			expect(rolled.messages[2]?.content).toBe(`${newDate}\n\nsecond`);
			expect(branched.messages[0]?.content).toBe(rolled.messages[0]!.content);
			expect(branched.messages[2]?.content).toBe(`${newDate}\n\ninstead`);
		});

		it("continues a compacted fork from its own state, not from the fork used last", () => {
			// Two forks share the turns before their branch point. Each is compacted, and the
			// user returns to the first fork and compacts it again before its next request.
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const shared: Message = { role: "user", content: "shared", timestamp: 3 };
			const forkTurn: Message = { role: "user", content: "fork turn", timestamp: 5 };
			const assistant = createAssistantMessage("a");
			const forkAssistant = createAssistantMessage("b");
			injector.transform({ systemPrompt: ["system"], messages: [first, assistant, shared] }, "2026-08-14", "/work");
			const rolled = injector.transform(
				{ systemPrompt: ["system"], messages: [first, assistant, shared, forkAssistant, forkTurn] },
				"2026-08-15",
				"/work",
			);
			const compacted = (summary: string, timestamp: number, tail: Message[]) =>
				injector.transform(
					{ systemPrompt: ["system"], messages: [{ role: "user", content: summary, timestamp }, ...tail] },
					"2026-08-15",
					"/work",
				);
			compacted("fork one summary", 10, [shared, forkAssistant, forkTurn]);
			// The other fork, branched after `shared`, is compacted and used.
			compacted("fork two summary", 11, [shared, { role: "user", content: "other fork", timestamp: 7 }]);
			const again = compacted("fork one summary again", 20, [shared, forkAssistant, forkTurn]);

			expect(rolled.messages[4]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nfork turn`);
			expect(again.messages[3]?.content).toBe(rolled.messages[4]!.content);
		});

		describe("with a journal", () => {
			const wireOf = (context: Context) =>
				context.messages.map(message => JSON.stringify([message.role, message.content]));
			const createJournal = () => {
				const placements: DateCwdReminderPlacement[] = [];
				let loads = 0;
				const journal: DateCwdReminderJournal = {
					load: query => {
						loads++;
						return selectDateCwdConversation(placements, query);
					},
					record: placement => {
						placements.push(placement);
					},
				};
				return { placements, journal, loads: () => loads };
			};

			it("sends an earlier injector's turns with the reminders they were sent with", () => {
				const { journal } = createJournal();
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const toolTurn = createAssistantMessage("calling a tool");
				const toolResult: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "notes" }],
					isError: false,
					timestamp: 3,
				};
				const earlier = new DateCwdReminderInjector(journal);
				earlier.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
				// The date rolls over mid tool loop: the continuation carries it as a developer turn.
				const sent = earlier.transform(
					{ systemPrompt: ["system"], messages: [first, toolTurn, toolResult] },
					"2026-08-15",
					"/work",
				);
				const reply = createAssistantMessage("done");
				const next: Message = { role: "user", content: "next", timestamp: 5 };

				// A resumed session or a revived subagent: a new process, days later.
				const resumed = new DateCwdReminderInjector(journal).transform(
					{ systemPrompt: ["system"], messages: [first, toolTurn, toolResult, reply, next] },
					"2026-08-17",
					"/work",
				);

				expect(wireOf(resumed).slice(0, sent.messages.length)).toEqual(wireOf(sent));
				expect(isDateCwdReminderControl(resumed.messages[3]!)).toBe(true);
				expect(resumed.messages.at(-1)?.content).toBe(`${renderDateCwdReminder("2026-08-17", "/work")}\n\nnext`);
			});

			it("records each reminder it places once", () => {
				const { placements, journal } = createJournal();
				const injector = new DateCwdReminderInjector(journal);
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const second: Message = { role: "user", content: "second", timestamp: 3 };
				injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
				injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");
				injector.transform(
					{ systemPrompt: ["system"], messages: [first, createAssistantMessage("a"), second] },
					"2026-08-15",
					"/work",
				);

				expect(placements).toEqual([
					{
						conversation: "user:1:",
						turn: "user:1:",
						reminder: renderDateCwdReminder("2026-08-14", "/work"),
						placement: "prefix",
						firstTurn: expect.any(String),
					},
					{
						conversation: "user:1:",
						turn: "user:3:",
						reminder: renderDateCwdReminder("2026-08-15", "/work"),
						placement: "prefix",
					},
				]);
			});

			it("moves an earlier injector's control off a per-call message, so today's reminder stays last and is placed once", () => {
				const { placements, journal } = createJournal();
				const first: Message = { role: "user", content: "task", timestamp: 1 };
				const call = createAssistantMessage("calling a tool");
				const result: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "notes" }],
					isError: false,
					timestamp: 3,
				};
				const history = [first, call, result];
				// A context hook's status message, rebuilt for every request with a fixed timestamp.
				const status = (): Message => ({ role: "user", content: "STATUS", timestamp: 0 });
				// An injector from before per-call messages were excluded saw it as a sent turn and
				// anchored the day-two control on it: the journal such a session carries.
				const earlier = new DateCwdReminderInjector(journal);
				earlier.transform({ systemPrompt: ["system"], messages: [...history, status()] }, "2026-08-14", "/work");
				earlier.transform({ systemPrompt: ["system"], messages: [...history, status()] }, "2026-08-15", "/work");
				expect(placements.at(-1)).toMatchObject({ turn: "user:0:", placement: "control" });

				const resumed = new DateCwdReminderInjector(journal);
				const reminderDates: string[][] = [];
				const journalSizes: number[] = [];
				for (let request = 0; request < 3; request++) {
					const tail = status();
					markPerCallContextMessage(tail);
					const out = resumed.transform(
						{ systemPrompt: ["system"], messages: [...history, tail] },
						"2026-08-16",
						"/work",
					);
					reminderDates.push(
						out.messages.flatMap(message => {
							const match = JSON.stringify(message.content).match(/2026-08-1\d/);
							return match ? [match[0]] : [];
						}),
					);
					journalSizes.push(placements.length);
				}

				for (const dates of reminderDates) expect(dates).toEqual(["2026-08-14", "2026-08-15", "2026-08-16"]);
				expect(new Set(journalSizes).size).toBe(1);

				// Reopen after the conversation grew: the move was journaled, so the day-two control stays
				// right after the turn it was moved to instead of re-deriving from the new request shape.
				const later: Message[] = [
					...history,
					createAssistantMessage("calling another tool"),
					{ ...result, toolCallId: "call-2", timestamp: 5 },
				];
				const sizeBeforeReopen = placements.length;
				const reopened = new DateCwdReminderInjector(journal);
				for (let request = 0; request < 2; request++) {
					const tail = status();
					markPerCallContextMessage(tail);
					const out = reopened.transform(
						{ systemPrompt: ["system"], messages: [...later, tail] },
						"2026-08-16",
						"/work",
					);
					const dated = out.messages.flatMap((message, index) => {
						const match = JSON.stringify(message.content).match(/2026-08-1\d/);
						return match ? [{ date: match[0], index }] : [];
					});
					expect(dated.map(entry => entry.date)).toEqual(["2026-08-14", "2026-08-15", "2026-08-16"]);
					// The day-two control follows the first tool result, before the later turns.
					expect(out.messages[dated[1]!.index - 1]).toBe(result);
				}
				expect(placements.length).toBe(sizeBeforeReopen);
			});

			it("keeps a moved control ahead of a newer control already at its new turn when the session reopens", () => {
				const { placements, journal } = createJournal();
				const first: Message = { role: "user", content: "task", timestamp: 1 };
				const result: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "notes" }],
					isError: false,
					timestamp: 3,
				};
				const history = [first, createAssistantMessage("calling a tool"), result];
				const status = (): Message => ({ role: "user", content: "STATUS", timestamp: 0 });
				// An earlier injector anchored the day-two control on the hook's status message...
				const earlier = new DateCwdReminderInjector(journal);
				earlier.transform({ systemPrompt: ["system"], messages: [...history, status()] }, "2026-08-14", "/work");
				earlier.transform({ systemPrompt: ["system"], messages: [...history, status()] }, "2026-08-15", "/work");
				// ...and the day-three control already sits after the tool result.
				journal.record({
					conversation: "user:1:",
					turn: "toolResult:3",
					reminder: renderDateCwdReminder("2026-08-16", "/work"),
					placement: "control",
				});
				const datesOf = (injector: DateCwdReminderInjector, withStatus = true) => {
					const tail = status();
					markPerCallContextMessage(tail);
					const out = injector.transform(
						{ systemPrompt: ["system"], messages: withStatus ? [...history, tail] : history },
						"2026-08-16",
						"/work",
					);
					return out.messages.flatMap(message => {
						const match = JSON.stringify(message.content).match(/2026-08-1\d/);
						return match ? [match[0]] : [];
					});
				};
				// The resume moves day two after the tool result, ahead of day three, and journals the move.
				expect(datesOf(new DateCwdReminderInjector(journal))).toEqual(["2026-08-14", "2026-08-15", "2026-08-16"]);
				const sizeAfterMove = placements.length;
				// A reopen replays the journal, the move last: day two keeps its place, with or without the
				// per-call message the old control was anchored on.
				expect(datesOf(new DateCwdReminderInjector(journal))).toEqual(["2026-08-14", "2026-08-15", "2026-08-16"]);
				expect(datesOf(new DateCwdReminderInjector(journal), false)).toEqual([
					"2026-08-14",
					"2026-08-15",
					"2026-08-16",
				]);
				expect(placements.length).toBe(sizeAfterMove);
			});

			it("dates the first turn today when the journal has no reminder for it", () => {
				const { journal } = createJournal();
				const out = new DateCwdReminderInjector(journal).transform(
					{
						systemPrompt: ["system"],
						messages: [{ role: "user", content: "old", timestamp: 1 }, createAssistantMessage("a")],
					},
					"2026-08-17",
					"/work",
				);

				expect(out.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-17", "/work")}\n\nold`);
			});

			it("keeps the date of a turn whose request was interrupted before any reply", () => {
				const { journal } = createJournal();
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const sent = new DateCwdReminderInjector(journal).transform(
					{ systemPrompt: ["system"], messages: [first] },
					"2026-08-14",
					"/work",
				);

				const resumed = new DateCwdReminderInjector(journal).transform(
					{ systemPrompt: ["system"], messages: [first] },
					"2026-08-16",
					"/work",
				);

				expect(wireOf(resumed).slice(0, 1)).toEqual(wireOf(sent));
				expect(resumed.messages.at(-1)).toMatchObject({
					role: "developer",
					content: renderDateCwdReminder("2026-08-16", "/work"),
				});
			});

			it("sends a switched-in transcript's turns with the reminders that transcript recorded", () => {
				// Two forks of one session share their first turn; only the second fork sent `branch`.
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const branch: Message = { role: "user", content: "branch", timestamp: 7 };
				const forks: Record<string, DateCwdReminderPlacement[]> = {
					one: [],
					two: [
						{
							conversation: "user:1:",
							turn: "user:1:",
							reminder: renderDateCwdReminder("2026-08-14", "/work"),
							placement: "prefix",
						},
						{
							conversation: "user:1:",
							turn: "user:7:",
							reminder: renderDateCwdReminder("2026-08-15", "/work"),
							placement: "prefix",
						},
					],
				};
				let current = "one";
				const journal: DateCwdReminderJournal = {
					load: query => selectDateCwdConversation(forks[current]!, query),
					record: placement => {
						forks[current]!.push(placement);
					},
					scope: () => current,
				};
				const injector = new DateCwdReminderInjector(journal);
				injector.transform({ systemPrompt: ["system"], messages: [first] }, "2026-08-14", "/work");

				current = "two";
				const switched = injector.transform(
					{
						systemPrompt: ["system"],
						messages: [
							first,
							createAssistantMessage("a"),
							branch,
							createAssistantMessage("b"),
							{ role: "user", content: "next", timestamp: 9 },
						],
					},
					"2026-08-16",
					"/work",
				);

				expect(switched.messages[2]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nbranch`);
				expect(switched.messages[4]?.content).toBe(`${renderDateCwdReminder("2026-08-16", "/work")}\n\nnext`);
			});

			it("sends a sibling branch's turns with their own reminders after a tree move", () => {
				using tempDir = TempDir.createSync("@pi-date-cwd-tree-");
				const sessionManager = SessionManager.inMemory(tempDir.path());
				const journal = () => createSessionDateCwdReminderJournal(sessionManager);
				const send = (injector: DateCwdReminderInjector, messages: Message[], date: string) =>
					injector.transform({ systemPrompt: ["system"], messages }, date, "/work");
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const reply = createAssistantMessage("a");
				const sideB: Message = { role: "user", content: "side b", timestamp: 7 };
				const replyB = createAssistantMessage("b");
				const sideA: Message = { role: "user", content: "side a", timestamp: 8 };
				const earlier = new DateCwdReminderInjector(journal());
				sessionManager.appendMessage(first);
				send(earlier, [first], "2026-08-14");
				const forkPoint = sessionManager.appendMessage(reply);
				sessionManager.appendMessage(sideB);
				const sentB = send(earlier, [first, reply, sideB], "2026-08-15");
				const leafB = sessionManager.appendMessage(replyB);
				sessionManager.branch(forkPoint);
				sessionManager.appendMessage(sideA);

				// Reopened later: the new process serves branch A, then the tree moves to branch B.
				const resumed = new DateCwdReminderInjector(journal());
				send(resumed, [first, reply, sideA], "2026-08-16");
				sessionManager.branch(leafB);
				const next: Message = { role: "user", content: "next", timestamp: 9 };
				sessionManager.appendMessage(next);
				const moved = send(resumed, [first, reply, sideB, replyB, next], "2026-08-16");

				expect(wireOf(moved).slice(0, 3)).toEqual(wireOf(sentB));
				expect(moved.messages[4]?.content).toBe(`${renderDateCwdReminder("2026-08-16", "/work")}\n\nnext`);
			});

			it("sends turns another process appended with that process's reminders after a reload", () => {
				using tempDir = TempDir.createSync("@pi-date-cwd-reload-");
				const sessionManager = SessionManager.inMemory(tempDir.path());
				const send = (injector: DateCwdReminderInjector, messages: Message[], date: string) =>
					injector.transform({ systemPrompt: ["system"], messages }, date, "/work");
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const reply = createAssistantMessage("a");
				const second: Message = { role: "user", content: "second", timestamp: 5 };
				const secondReply = createAssistantMessage("b");
				const here = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
				sessionManager.appendMessage(first);
				send(here, [first], "2026-08-14");
				sessionManager.appendMessage(reply);

				// Another process continues the same session the next day; this one then reloads it.
				const elsewhere = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
				sessionManager.appendMessage(second);
				const sentElsewhere = send(elsewhere, [first, reply, second], "2026-08-15");
				sessionManager.appendMessage(secondReply);
				const third: Message = { role: "user", content: "third", timestamp: 9 };
				sessionManager.appendMessage(third);
				const reloaded = send(here, [first, reply, second, secondReply, third], "2026-08-15");

				expect(wireOf(reloaded).slice(0, 3)).toEqual(wireOf(sentElsewhere));
				expect(reloaded.messages[4]?.content).toBe("third");
			});

			it("reads a conversation a resume record dropped from the whole session, with the reminders it was sent with", async () => {
				using tempDir = TempDir.createSync("@pi-date-cwd-dropped-");
				// Entries before the cut: a resume reads a session of this size from its newest cut on.
				const padding = "test.date-cwd-padding";
				registerCarryRule(padding, "none");
				const writer = SessionManager.create(tempDir.path(), tempDir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const reply = createAssistantMessage("a");
				writer.appendMessage(first);
				new DateCwdReminderInjector(createSessionDateCwdReminderJournal(writer)).transform(
					{ systemPrompt: ["system"], messages: [first] },
					"2026-08-14",
					"/work",
				);
				writer.appendMessage(reply);
				// Nine conversations placed in after it: the record keeps the newest eight, so it drops this one.
				for (let n = 0; n < 9; n++) {
					const conversation = `user:${100 + n}:`;
					writer.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, {
						conversation,
						turn: conversation,
						reminder: renderDateCwdReminder("2026-08-15", "/work"),
						placement: "prefix",
						firstTurn: `other ${n}`,
					} satisfies DateCwdReminderPlacement);
				}
				for (let n = 0; n < 4; n++) writer.appendCustomEntry(padding, { value: "x".repeat(400_000) });
				writer.appendCompaction(
					"summary",
					undefined,
					writer.appendMessage({ role: "user", content: "kept", timestamp: 5 }),
					100,
				);
				await writer.flush();
				const file = writer.getSessionFile()!;
				await writer.close();

				const context: Context = {
					systemPrompt: ["system"],
					messages: [first, reply, { role: "user", content: "next", timestamp: 9 }],
				};
				// Two managers read one file: neither journals what it places.
				const send = (manager: SessionManager) =>
					new DateCwdReminderInjector({
						...createSessionDateCwdReminderJournal(manager),
						record: () => {},
					}).transform(context, "2026-08-16", "/work");
				const full = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				const partial = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					await full.loadHistory();
					expect(partial.isHistoryLoaded()).toBe(false);
					expect(() => partial.readReducer(dateCwdPlacementsReducer, { root: "user:1:", digest: "" })).toThrow(
						SessionHistoryNotLoadedError,
					);
					// As the provider transform reads it: the lookup throws, the history loads, and the transform runs again.
					const resumed = await partial.withHistory(() => send(partial));
					expect(partial.isHistoryLoaded()).toBe(true);
					expect(resumed.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-14", "/work")}\n\nfirst`);
					expect(resumed).toEqual(send(full));
				} finally {
					await partial.close();
					await full.close();
				}
			});

			/**
			 * A session written under `dir` that a resume reads from its newest cut on: 1.6 MB before the cut, then a kept
			 * request, the compaction, an answer (`older`) and the leaf.
			 */
			const writeLongSession = async (dir: string) => {
				const padding = "test.date-cwd-scope-padding";
				registerCarryRule(padding, "none");
				const writer = SessionManager.create(dir, dir, new FileSessionStorage(), { suppressBreadcrumb: true });
				writer.appendMessage({ role: "user", content: "first", timestamp: 1 });
				for (let n = 0; n < 4; n++) writer.appendCustomEntry(padding, { value: "x".repeat(400_000) });
				const kept = writer.appendMessage({ role: "user", content: "kept", timestamp: 5 });
				writer.appendCompaction("summary", undefined, kept, 100);
				const older = writer.appendMessage(createAssistantMessage("an answer after the compaction"));
				writer.appendMessage({ role: "user", content: "the last request", timestamp: 9 });
				await writer.flush();
				const file = writer.getSessionFile()!;
				await writer.close();
				return { file, older };
			};
			const foreignPlacement: DateCwdReminderPlacement = {
				conversation: "user:5:",
				turn: "user:5:",
				reminder: renderDateCwdReminder("2026-08-15", "/elsewhere"),
				placement: "prefix",
			};

			// If this regresses, the first request after a Retry or a tree move in a resumed process reads the whole
			// session, or the injector forgets, or keeps, the reminders of other turns than after a full open.
			it.each<{
				step: string;
				continues: boolean;
				take: (manager: SessionManager, older: string) => void;
			}>([
				{
					step: "a compaction in this process put its leaf before the newest cut",
					continues: true,
					take: manager => {
						manager.appendMessage(createAssistantMessage("an answer before the next cut"));
						const kept = manager.appendMessage({ role: "user", content: "kept next", timestamp: 20 });
						manager.appendCompaction("next summary", undefined, kept, 100);
					},
				},
				{
					step: "the branch moved back to an older entry",
					continues: false,
					take: (manager, older) => manager.branch(older),
				},
				{
					step: "another writer placed a reminder after its leaf",
					continues: false,
					take: manager => {
						manager.appendCustomEntry(DATE_CWD_REMINDER_CUSTOM_TYPE, foreignPlacement);
						manager.appendMessage({ role: "user", content: "a request after it", timestamp: 20 });
					},
				},
			])(
				"judges from the entries a resume holds whether a request continues the one before it once $step",
				async ({ continues, take }) => {
					using tempDir = TempDir.createSync("@pi-date-cwd-scope-");
					const { file, older } = await writeLongSession(tempDir.path());
					const stored = await Bun.file(file).bytes();
					for (const whole of [false, true]) {
						await Bun.write(file, stored);
						const manager = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
							suppressBreadcrumb: true,
						});
						try {
							if (whole) await manager.loadHistory();
							const fences = SessionManager.historyFenceHits.total;
							const journal = createSessionDateCwdReminderJournal(manager);
							const before = journal.scope!();
							take(manager, older);
							expect(journal.scope!() === before).toBe(continues);
							expect(SessionManager.historyFenceHits.total - fences).toBe(0);
							expect(manager.isHistoryLoaded()).toBe(whole);
						} finally {
							await manager.close();
						}
					}
				},
			);

			// If this regresses, a session another process compacted past this one's leaf loses, after a reload, the
			// reminders its turns were sent with, or reads its whole history for a leaf the first entry held names.
			it.each([
				{ leaf: "right before the cut from the entries it holds", between: false },
				{ leaf: "further before the cut after reading the older entries", between: true },
			])("continues from a leaf a reload left $leaf", async ({ between }) => {
				using tempDir = TempDir.createSync("@pi-date-cwd-scope-reload-");
				const { file } = await writeLongSession(tempDir.path());
				const stored = await Bun.file(file).bytes();
				const other = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				if (between) other.appendMessage(createAssistantMessage("an answer written elsewhere"));
				const kept = other.appendMessage({ role: "user", content: "kept elsewhere", timestamp: 20 });
				other.appendCompaction("a summary written elsewhere", undefined, kept, 100);
				await other.flush();
				await other.close();
				const continued = await Bun.file(file).bytes();

				await Bun.write(file, stored);
				const manager = await SessionManager.open(file, tempDir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					const journal = createSessionDateCwdReminderJournal(manager);
					const before = journal.scope!();
					await Bun.write(file, continued);
					await manager.setSessionFile(file);
					expect(manager.isHistoryLoaded()).toBe(false);
					expect(await manager.withHistory(() => journal.scope!())).toBe(before);
					expect(manager.isHistoryLoaded()).toBe(between);
				} finally {
					await manager.close();
				}
			});

			it("starts the history after /clear afresh even when its first turn repeats an earlier one", () => {
				using tempDir = TempDir.createSync("@pi-date-cwd-clear-");
				const sessionManager = SessionManager.inMemory(tempDir.path());
				const injector = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
				// A context hook's static bootstrap message opens both histories.
				const before: Message = { role: "user", content: "BOOTSTRAP", timestamp: 1 };
				sessionManager.appendMessage(before);
				injector.transform({ systemPrompt: ["system"], messages: [before] }, "2026-08-14", "/work");
				sessionManager.appendMessage(createAssistantMessage("a"));
				sessionManager.appendResetBoundary();

				const after = injector.transform(
					{ systemPrompt: ["system"], messages: [{ role: "user", content: "BOOTSTRAP", timestamp: 50 }] },
					"2026-08-16",
					"/work",
				);

				expect(after.messages[0]?.content).toBe(`${renderDateCwdReminder("2026-08-16", "/work")}\n\nBOOTSTRAP`);
			});

			it("resends a retained turn with its own reminder after a compaction renumbered it", () => {
				const { journal } = createJournal();
				const earlier = new DateCwdReminderInjector(journal);
				const user: Message = { role: "user", content: "ok", timestamp: 1 };
				earlier.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
				// Two same-millisecond turns: the second is `user:1:#1` and takes the new date.
				earlier.transform(
					{ systemPrompt: ["system"], messages: structuredClone([user, createAssistantMessage("a"), user]) },
					"2026-08-15",
					"/work",
				);
				// The compaction drops the first, so the survivor is `user:1:` now.
				const summary: Message = { role: "user", content: "summary", timestamp: 3 };
				const compacted = earlier.transform(
					{ systemPrompt: ["system"], messages: [summary, structuredClone(user)] },
					"2026-08-15",
					"/work",
				);
				const reply = createAssistantMessage("b");

				const resumed = new DateCwdReminderInjector(journal).transform(
					{
						systemPrompt: ["system"],
						messages: [summary, structuredClone(user), reply, { role: "user", content: "next", timestamp: 5 }],
					},
					"2026-08-16",
					"/work",
				);

				expect(wireOf(resumed).slice(0, 2)).toEqual(wireOf(compacted));
				expect(compacted.messages[1]?.content).toBe(`${renderDateCwdReminder("2026-08-15", "/work")}\n\nok`);
			});

			it("leaves out a dropped turn's developer reminder after a compaction renumbered its twin", () => {
				const { journal } = createJournal();
				const earlier = new DateCwdReminderInjector(journal);
				const user: Message = { role: "user", content: "first", timestamp: 1 };
				const result: Message = {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "same" }],
					isError: false,
					timestamp: 2,
				};
				const call = createAssistantMessage("a");
				earlier.transform({ systemPrompt: ["system"], messages: [user] }, "2026-08-14", "/work");
				// The date rolls over mid tool loop: the reminder follows the first of two identical results.
				earlier.transform(
					{ systemPrompt: ["system"], messages: structuredClone([user, call, result]) },
					"2026-08-15",
					"/work",
				);
				earlier.transform(
					{ systemPrompt: ["system"], messages: structuredClone([user, call, result, call, result]) },
					"2026-08-15",
					"/work",
				);
				// The compaction drops the first result; its twin now holds the key it had.
				const summary: Message = { role: "user", content: "summary", timestamp: 3 };
				const compacted = earlier.transform(
					{ systemPrompt: ["system"], messages: structuredClone([summary, call, result]) },
					"2026-08-15",
					"/work",
				);

				const resumed = new DateCwdReminderInjector(journal).transform(
					{
						systemPrompt: ["system"],
						messages: structuredClone([summary, call, result, createAssistantMessage("b")]),
					},
					"2026-08-15",
					"/work",
				);

				expect(compacted.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
				expect(wireOf(resumed).slice(0, 3)).toEqual(wireOf(compacted));
				expect(resumed.messages.map(message => message.role)).toEqual([
					"user",
					"assistant",
					"toolResult",
					"assistant",
				]);
			});

			it("finds a first turn a context hook re-creates on every request, without reading the journal each time", () => {
				const { journal, loads } = createJournal();
				let stamp = 1000;
				const history: Message[] = [{ role: "user", content: "task", timestamp: 1 }];
				const send = (injector: DateCwdReminderInjector, date: string) =>
					injector.transform(
						{
							systemPrompt: ["system"],
							messages: [{ role: "user", content: "BOOTSTRAP", timestamp: stamp++ }, ...history],
						},
						date,
						"/work",
					);
				const earlier = new DateCwdReminderInjector(journal);
				let sent = send(earlier, "2026-08-14");
				for (let request = 0; request < 5; request++) {
					history.push(createAssistantMessage(`call ${request}`));
					sent = send(earlier, "2026-08-14");
				}
				expect(loads()).toBe(1);
				history.push(createAssistantMessage("done"), { role: "user", content: "next", timestamp: 50 });

				const resumed = send(new DateCwdReminderInjector(journal), "2026-08-16");

				expect(wireOf(resumed).slice(0, sent.messages.length)).toEqual(wireOf(sent));
				expect(resumed.messages.at(-1)?.content).toBe(`${renderDateCwdReminder("2026-08-16", "/work")}\n\nnext`);
			});

			// If this regresses, a long session keeps in the date/cwd reminder injector, for as long as it runs, the
			// turns its compactions cut (each copy sent with its reminder) and a key for each of them; or the request
			// after a compaction resends the turns it kept with other reminders than they were sent with, or without
			// them, so a provider re-reads them instead of continuing from its cached copy.
			it("retainTurns drops the state of the cut turns and re-keys a conversation whose first turn was cut", () => {
				const { journal, loads } = createJournal();
				const injector = new DateCwdReminderInjector(journal);
				const send = (messages: Message[], date: string) =>
					injector.transform({ systemPrompt: ["system"], messages }, date, "/work");
				const assistant = (text: string, timestamp: number): Message => ({
					...createAssistantMessage(text),
					timestamp,
				});
				const toolResult = (text: string, timestamp: number): Message => ({
					role: "toolResult",
					toolCallId: `call-${timestamp}`,
					toolName: "read",
					content: [{ type: "text", text }],
					isError: false,
					timestamp,
				});
				const first: Message = { role: "user", content: "first", timestamp: 1 };
				const call = assistant("call", 2);
				const result = toolResult("one", 3);
				const reply = assistant("a", 4);
				// Programmatic steering sent one turn twice in a millisecond: the compaction cuts the first copy and
				// keeps the second, which then holds the first copy's key.
				const twin: Message = { role: "user", content: "ok", timestamp: 5 };
				const secondTwin = structuredClone(twin);
				const keptCall = assistant("call again", 7);
				const keptResult = toolResult("two", 8);
				const history = [first, call, result, reply, twin, assistant("b", 6), secondTwin, keptCall, keptResult];
				const reminder = (date: string) => renderDateCwdReminder(date, "/work");

				send([first], "2026-08-14");
				// Each day's reminder goes to the turn sent first that day: a developer turn behind a tool result
				// when no user turn is new.
				send(history.slice(0, 3), "2026-08-15");
				const withFirstTwin = send(history.slice(0, 5), "2026-08-16");
				send(history.slice(0, 7), "2026-08-17");
				const beforeCompaction = send(history, "2026-08-18");
				const keptWire = wireOf(beforeCompaction).slice(7);
				expect(keptWire).toEqual([
					JSON.stringify(["user", `${reminder("2026-08-17")}\n\nok`]),
					JSON.stringify(["assistant", keptCall.content]),
					JSON.stringify(["toolResult", keptResult.content]),
					JSON.stringify(["developer", reminder("2026-08-18")]),
				]);

				// The compaction keeps the history from the second copy of the twin on, behind its summary.
				const summary: Message = { role: "user", content: "summary", timestamp: 10 };
				const kept = [summary, secondTwin, keptCall, keptResult, assistant("c", 9)];
				injector.retainTurns(kept);
				const loadsAtCompaction = loads();
				const afterCompaction = send([...kept, { role: "user", content: "next", timestamp: 11 }], "2026-08-18");

				// The conversation that lost its first turn is the one the next request continues, from memory: the
				// kept turns go out as they were sent, the second twin with its own reminder, not the cut twin's.
				expect(loads()).toBe(loadsAtCompaction);
				expect(wireOf(afterCompaction).slice(1, 1 + keptWire.length)).toEqual(keptWire);
				expect(afterCompaction.messages[0]?.content).toBe(`${reminder("2026-08-18")}\n\nsummary`);

				// Back on the history before the compaction, the injector holds nothing of the turns it cut: it reads
				// them from the journal, as a resumed session does, so each goes out with the reminder it was first
				// sent with, and the new turn tells the model today's date.
				const branchedBack = send(
					[first, call, result, reply, { role: "user", content: "back", timestamp: 12 }],
					"2026-08-19",
				);
				expect(loads()).toBe(loadsAtCompaction + 1);
				expect(wireOf(branchedBack).slice(0, 5)).toEqual(wireOf(withFirstTwin).slice(0, 5));
				expect(branchedBack.messages.at(-1)?.content).toBe(`${reminder("2026-08-19")}\n\nback`);
			});
		});
	});
});

describe("date-cwd reminder on the provider wire", () => {
	const sessions: Array<{ dispose(): Promise<void> }> = [];

	afterEach(async () => {
		// Restore the clock here, not only in each test's `finally`: an aborted test would
		// otherwise leave every later test file running at the faked date.
		setSystemTime();
		clearCustomApis();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
	});

	it("keeps the date/cwd out of the system prompt and pins the reminder to the first user turn across requests", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		const api = "test-date-cwd-reminder";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = createAssistantMessage("ok");
				stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder",
			name: "Date cwd reminder",
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);

		try {
			await session.sendUserMessage("first");

			expect(contexts).toHaveLength(1);
			// The volatile line must no longer live in the system prompt: open-weight
			// chat templates render tool schemas after the system content, so any
			// per-request byte there invalidates the whole tool-schema cache (#7404).
			const systemPrompt = contexts[0]!.systemPrompt?.join("\n") ?? "";
			expect(systemPrompt).not.toContain("Today");
			expect(systemPrompt).not.toContain("current working directory");
			expect(systemPrompt).not.toContain(formatLocalCalendarDate());

			const firstUser = contexts[0]!.messages[0]!;
			expect(firstUser.role).toBe("user");
			const firstText =
				typeof firstUser.content === "string" ? firstUser.content : JSON.stringify(firstUser.content);
			expect(firstText).toContain("<system-reminder>");
			expect(firstText).toContain(formatLocalCalendarDate());
			expect(firstText).toContain(normalizePromptPath(tempDir.path()));

			// A second request must re-emit byte-identical reminder bytes so the
			// conversation prefix (system + tools + first turn) stays cached.
			await session.sendUserMessage("second");
			expect(contexts).toHaveLength(2);
			const secondFirst = contexts[1]!.messages[0]!;
			expect(secondFirst.role).toBe("user");
			expect(typeof secondFirst.content).toBe(typeof firstUser.content);
			expect(secondFirst.content).toEqual(firstUser.content);
		} finally {
			authStorage.close();
		}
	});

	it("keeps an earlier steering message byte-identical when the date rolls over mid-turn", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const api = "test-date-cwd-reminder-steer";
		const contexts: Context[] = [];
		const pushReadCall = (stream: AssistantMessageEventStream, id: string) => {
			const toolCall = { type: "toolCall" as const, id, name: "read", arguments: { path: "notes.txt" } };
			const message: AssistantMessage = {
				...createAssistantMessage(""),
				content: [toolCall],
				stopReason: "toolUse",
			};
			stream.push({ type: "start", partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		};
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => {
				if (request === 1) {
					void session.steer("steered");
					pushReadCall(stream, "read-1");
				} else if (request === 2) {
					// The next requests are tool continuations with no new user turn.
					setSystemTime(new Date(2026, 7, 15, 0, 1));
					pushReadCall(stream, "read-2");
				} else if (request < 5) {
					pushReadCall(stream, `read-${request}`);
				} else {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				}
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder-steer",
			name: "Date cwd reminder steer",
			api,
			provider: "managed-primary",
			// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		try {
			await session.sendUserMessage("first");
			await session.waitForIdle();

			expect(contexts).toHaveLength(5);
			const wire = contexts.map(context =>
				context.messages.map(message => JSON.stringify([message.role, message.content])),
			);
			const steerIndex = contexts[1]!.messages.findLastIndex(message => message.role === "user");
			expect(wire[1]![steerIndex]).toContain("steered");
			// Bytes the provider already saw stay put on every later request; the new date is appended once.
			for (let request = 2; request < wire.length; request++) {
				expect(wire[request]!.slice(0, wire[request - 1]!.length)).toEqual(wire[request - 1]!);
			}
			const reminder = JSON.stringify([
				"developer",
				renderDateCwdReminder("2026-08-15", normalizePromptPath(tempDir.path())),
			]);
			expect(wire[2]!.at(-1)).toBe(reminder);
			expect(wire[4]!.filter(message => message === reminder)).toHaveLength(1);
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});

	// Both producers hand the reminder injector new copies of every earlier turn on each request.
	for (const { producer, change } of [
		{ producer: "a context hook", change: "date" },
		{ producer: "a context hook", change: "cwd" },
		{ producer: "secret obfuscation", change: "date" },
	] as const) {
		it(`keeps the first user turn byte-identical when the ${change} changes under ${producer}`, async () => {
			using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
			const secret = "s3cret-rollover-token";
			await Bun.write(
				tempDir.join("secrets.yml"),
				`- type: plain\n  content: ${secret}\n  mode: replace\n  replacement: "[redacted]"\n`,
			);
			const api = "test-date-cwd-reminder-copies";
			const contexts: Context[] = [];
			registerCustomApi(api, (_model, context) => {
				contexts.push(context);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				});
				return stream;
			});
			const model = buildModel({
				id: "date-cwd-reminder-copies",
				name: "Date cwd reminder copies",
				api,
				provider: "managed-primary",
				// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
				baseUrl: "https://api.example.com/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 4096,
				maxTokens: 1024,
			} as ModelSpec<Api>) as Model<Api>;
			const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
			authStorage.keys.setRuntime(model.provider, "test-key");
			const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const contextHook: ExtensionFactory = pi => {
				pi.on("context", () => undefined);
			};
			const { session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"secrets.enabled": producer === "secret obfuscation",
				}),
				model,
				disableExtensionDiscovery: true,
				extensions: producer === "a context hook" ? [contextHook] : [],
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				taskDepth: 1,
				agentId: "SubAgent",
			});
			sessions.push(session);

			setSystemTime(new Date(2026, 7, 14, 23, 59));
			try {
				await session.sendUserMessage(`first ${secret}`);
				let cwd = tempDir.path();
				if (change === "date") {
					setSystemTime(new Date(2026, 7, 15, 0, 1));
				} else {
					cwd = tempDir.join("moved");
					sessionManager.setCwdWithoutRelocation(cwd);
				}
				await session.sendUserMessage("second");

				expect(contexts).toHaveLength(2);
				const wire = contexts.map(context =>
					context.messages.map(message => JSON.stringify([message.role, message.content])),
				);
				if (producer === "secret obfuscation") expect(wire[0]![0]).not.toContain(secret);
				// The turns the provider already saw are resent byte-for-byte; the new value rides on the new turn.
				expect(wire[1]!.slice(0, wire[0]!.length)).toEqual(wire[0]!);
				const date = change === "date" ? "2026-08-15" : "2026-08-14";
				expect(contexts[1]!.messages.at(-1)?.content).toEqual([
					{ type: "text", text: renderDateCwdReminder(date, normalizePromptPath(cwd)) },
					{ type: "text", text: "second" },
				]);
			} finally {
				setSystemTime();
				authStorage.close();
			}
		});
	}

	it("keeps a first message a context hook re-creates on every request byte-identical when the date rolls over mid-run", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const api = "test-date-cwd-reminder-recreated";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => {
				if (request < 4) {
					// The run crosses midnight between tool continuations.
					if (request === 2) setSystemTime(new Date(2026, 7, 15, 0, 1));
					const toolCall = {
						type: "toolCall" as const,
						id: `read-${request}`,
						name: "read",
						arguments: { path: "notes.txt" },
					};
					const message: AssistantMessage = {
						...createAssistantMessage(""),
						content: [toolCall],
						stopReason: "toolUse",
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				}
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder-recreated",
			name: "Date cwd reminder recreated",
			api,
			provider: "managed-primary",
			// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		// superpowers' pi extension: its bootstrap goes first, built afresh and stamped per request.
		let stamp = 1_000_000;
		const bootstrapHook: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: [
					{ role: "user", content: [{ type: "text", text: "BOOTSTRAP" }], timestamp: stamp++ },
					...event.messages,
				],
			}));
		};
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			extensions: [bootstrapHook],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		try {
			await session.sendUserMessage("first");
			await session.waitForIdle();

			expect(contexts).toHaveLength(4);
			const wire = contexts.map(context =>
				context.messages.map(message => JSON.stringify([message.role, message.content])),
			);
			expect(wire[0]![0]).toContain("BOOTSTRAP");
			// Bytes the provider already saw stay put on every later request; the new date is appended once.
			for (let request = 1; request < wire.length; request++) {
				expect(wire[request]!.slice(0, wire[request - 1]!.length)).toEqual(wire[request - 1]!);
			}
			const reminder = JSON.stringify([
				"developer",
				renderDateCwdReminder("2026-08-15", normalizePromptPath(tempDir.path())),
			]);
			expect(wire[2]!.at(-1)).toBe(reminder);
			expect(wire[3]!.filter(message => message === reminder)).toHaveLength(1);
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});

	it("keeps the Anthropic cache on the history when the date rolls over under per-call messages a context hook adds", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const api = "test-date-cwd-reminder-per-call";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => {
				if (request < 5) {
					// The run crosses midnight between tool continuations: request 3 is the first of the new day.
					if (request === 2) setSystemTime(new Date(2026, 7, 15, 0, 1));
					const toolCall = {
						type: "toolCall" as const,
						id: `read-${request}`,
						name: "read",
						arguments: { path: "notes.txt" },
					};
					const message: AssistantMessage = {
						...createAssistantMessage(""),
						content: [toolCall],
						stopReason: "toolUse",
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
					stream.push({ type: "done", reason: "toolUse", message });
				} else {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
				}
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder-per-call",
			name: "Date cwd reminder per-call",
			api,
			provider: "managed-primary",
			// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		// A hook that pins a note after the first turn and appends a status block, both built
		// afresh on every request with a fixed timestamp, so their keys repeat request to request.
		const perCallHook: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: [
					event.messages[0]!,
					{ role: "user", content: [{ type: "text", text: "PINNED NOTE" }], timestamp: 0 },
					...event.messages.slice(1),
					{ role: "user", content: [{ type: "text", text: "STATUS BLOCK" }], timestamp: 0 },
				],
			}));
		};
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false }),
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			extensions: [perCallHook],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		try {
			await session.sendUserMessage("first");
			await session.waitForIdle();
			setSystemTime();

			expect(contexts).toHaveLength(5);
			expect(contexts[0]!.messages.filter(message => isPerCallContextMessage(message))).toHaveLength(2);

			// The same requests as Anthropic bodies: each must cache its history where the next request reads it.
			const anthropicModel = buildModel({
				id: "claude-opus-5-5",
				name: "Claude Opus 5.5",
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 64_000,
			} satisfies ModelSpec<"anthropic-messages">);
			const bodies: MessageCreateParams[] = [];
			for (const context of contexts) {
				let body: MessageCreateParams | undefined;
				const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
					body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
					return new Response(
						JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
						{ status: 400, headers: { "Content-Type": "application/json" } },
					);
				}) as typeof fetch;
				await streamAnthropic(anthropicModel, context, { apiKey: "sk-ant-api-test", fetch: fetchMock })
					.result()
					.catch(() => undefined);
				if (!body) throw new Error("wire body was not captured");
				bodies.push(body);
			}
			const withoutBreakpoints = (message: MessageCreateParams["messages"][number]) =>
				JSON.stringify(message, (key, value) => (key === "cache_control" ? undefined : value));
			for (let request = 1; request < bodies.length; request++) {
				const previous = bodies[request - 1]!.messages;
				const next = bodies[request]!.messages;
				let repeated = 0;
				while (
					repeated < Math.min(previous.length, next.length) &&
					withoutBreakpoints(previous[repeated]!) === withoutBreakpoints(next[repeated]!)
				) {
					repeated++;
				}
				const breakpoints = previous.flatMap((message, index) =>
					Array.isArray(message.content) &&
					message.content.some(block => "cache_control" in block && block.cache_control != null)
						? [index]
						: [],
				);
				const reusable = breakpoints.filter(index => index < repeated).at(-1) ?? -1;
				const newestToolResult = previous.findLastIndex(
					message => Array.isArray(message.content) && message.content.some(block => block.type === "tool_result"),
				);
				// The next request reads the earlier request's cache at least through its newest tool result.
				expect({ request, readsThroughNewestToolResult: reusable >= newestToolResult }).toEqual({
					request,
					readsThroughNewestToolResult: true,
				});
			}

			// What each request sends as conversation history: everything but the hook's per-call messages.
			const history = contexts.map(context =>
				context.messages
					.filter(message => !isPerCallContextMessage(message))
					.map(message => JSON.stringify([message.role, message.content])),
			);
			for (let request = 1; request < history.length; request++) {
				expect(history[request]!.slice(0, history[request - 1]!.length)).toEqual(history[request - 1]!);
			}
			const reminder = JSON.stringify([
				"developer",
				renderDateCwdReminder("2026-08-15", normalizePromptPath(tempDir.path())),
			]);
			expect(history[4]!.filter(message => message === reminder)).toHaveLength(1);
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});

	it("resends the first user turn with its own date when the session is reopened on a later day", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		const api = "test-date-cwd-reminder-reopen";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder-reopen",
			name: "Date cwd reminder reopen",
			api,
			provider: "managed-primary",
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		// A resumed session and a revived subagent both build a new session over the transcript.
		const open = (sessionManager: SessionManager) =>
			createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager,
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "compaction.enabled": false }),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				taskDepth: 1,
				agentId: "SubAgent",
			});

		try {
			setSystemTime(new Date(2026, 7, 14, 10));
			const { session: first } = await open(SessionManager.create(tempDir.path(), tempDir.join("sessions")));
			const sessionFile = first.sessionManager.getSessionFile()!;
			await first.sendUserMessage("first");
			await first.dispose();

			setSystemTime(new Date(2026, 7, 16, 10));
			const { session: reopened } = await open(await SessionManager.open(sessionFile));
			sessions.push(reopened);
			await reopened.sendUserMessage("second");

			expect(contexts).toHaveLength(2);
			const wire = contexts.map(context =>
				context.messages.map(message => JSON.stringify([message.role, message.content])),
			);
			expect(wire[1]!.slice(0, wire[0]!.length)).toEqual(wire[0]!);
			expect(contexts[1]!.messages.at(-1)?.content).toEqual([
				{ type: "text", text: renderDateCwdReminder("2026-08-16", normalizePromptPath(tempDir.path())) },
				{ type: "text", text: "second" },
			]);
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});

	// If this regresses, the requests after a compaction resend the turns it kept with other reminders than they
	// were first sent with, or without them, so a provider re-reads the kept turns instead of continuing from its
	// cached copy of them; or they resend a cut turn's date.
	it("resends the turns a compaction kept with the reminders they were sent with", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const api = "test-date-cwd-reminder-compaction";
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => {
				if (request !== 2) {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("ok") });
					return;
				}
				// The second turn's tool continuation runs on the next day.
				setSystemTime(new Date(2026, 7, 16, 0, 1));
				const toolCall = {
					type: "toolCall" as const,
					id: "read-1",
					name: "read",
					arguments: { path: "notes.txt" },
				};
				const message: AssistantMessage = {
					...createAssistantMessage(""),
					content: [toolCall],
					stopReason: "toolUse",
				};
				stream.push({ type: "start", partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
				stream.push({ type: "done", reason: "toolUse", message });
			});
			return stream;
		});
		const model = buildModel({
			id: "date-cwd-reminder-compaction",
			name: "Date cwd reminder compaction",
			api,
			provider: "managed-primary",
			// Remote endpoint: a loopback URL would turn on append-only context, which pins message identity.
			baseUrl: "https://api.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		// The compaction keeps the second turn on: it carries a reminder of its own, and the next day's reminder
		// follows its tool result.
		const keepFromSecond: ExtensionFactory = pi => {
			pi.on("session_before_compact", async event => {
				const second = event.branchEntries.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						JSON.stringify(entry.message.content).includes("second"),
				);
				if (!second) throw new Error("The second turn is not on the branch");
				return {
					compaction: {
						summary: "The user said first.",
						shortSummary: undefined,
						firstKeptEntryId: second.id,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		};
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings: Settings.isolated({ "compaction.enabled": false, "compaction.keepRecentTokens": 1 }),
			model,
			toolNames: ["read"],
			disableExtensionDiscovery: true,
			extensions: [keepFromSecond],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			taskDepth: 1,
			agentId: "SubAgent",
		});
		sessions.push(session);

		const cwd = normalizePromptPath(tempDir.path());
		setSystemTime(new Date(2026, 7, 14, 23, 59));
		try {
			await session.sendUserMessage("first");
			setSystemTime(new Date(2026, 7, 15, 0, 1));
			await session.sendUserMessage("second");
			await session.waitForIdle();
			await session.compact();
			await session.sendUserMessage("third");
			await session.sendUserMessage("fourth");

			expect(contexts).toHaveLength(5);
			const wire = contexts.map(context =>
				context.messages.map(message => JSON.stringify([message.role, message.content])),
			);
			// The last request before the compaction ends with the second turn, its tool call and result, and the
			// next day's reminder.
			const kept = wire[2]!.slice(2);
			expect(kept[0]).toBe(
				JSON.stringify([
					"user",
					[
						{ type: "text", text: renderDateCwdReminder("2026-08-15", cwd) },
						{ type: "text", text: "second" },
					],
				]),
			);
			expect(kept.at(-1)).toBe(JSON.stringify(["developer", renderDateCwdReminder("2026-08-16", cwd)]));
			// After it: the summary with today's reminder, then the kept turns as they were sent.
			const summary = contexts[3]!.messages[0]!;
			if (summary.role !== "user") throw new Error(`The first turn after the compaction is a ${summary.role} turn`);
			const summaryText =
				typeof summary.content === "string"
					? summary.content
					: summary.content.map(part => (part.type === "text" ? part.text : "")).join("\n\n");
			expect(summaryText).toStartWith(renderDateCwdReminder("2026-08-16", cwd));
			expect(summaryText).toContain("The user said first.");
			expect(wire[3]!.slice(1, 1 + kept.length)).toEqual(kept);
			expect(JSON.stringify(contexts[3]!.messages)).not.toContain("2026-08-14");
			expect(wire[4]!.slice(0, wire[3]!.length)).toEqual(wire[3]!);
		} finally {
			setSystemTime();
			authStorage.close();
		}
	});
});
