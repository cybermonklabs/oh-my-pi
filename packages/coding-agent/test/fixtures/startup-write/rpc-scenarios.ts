import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, parseJsonlLenient } from "@oh-my-pi/pi-utils";
import type { RawRpc, WireFrame } from "../../helpers/raw-rpc";
import { terminal as hasTerminalResults } from "../../helpers/rpc-terminal";

export class ContractViolation extends Error {}
export function requireContract(condition: unknown, message: string): asserts condition {
	if (!condition) throw new ContractViolation(message);
}

export interface RpcScenarioContext {
	holdMs: number;
	readBacking?: (file: string) => Promise<string>;
	noBarrier?: boolean;
}
export interface RpcScenario {
	name: string;
	rows: readonly string[];
	scenario?: string;
	endsSession?: boolean;
	run(rpc: RawRpc, context: RpcScenarioContext): Promise<void>;
}

const answeredControls = new WeakMap<RawRpc, Set<string>>();
let stateSequence = 0;
async function control(rpc: RawRpc, action: string): Promise<void> {
	const answered = answeredControls.get(rpc) ?? new Set<string>();
	answeredControls.set(rpc, answered);
	const pending = () =>
		rpc.seen.find(
			frame =>
				frame.type === "extension_ui_request" &&
				frame.method === "select" &&
				frame.title === "startup RPC control" &&
				typeof frame.id === "string" &&
				!answered.has(frame.id),
		);
	await rpc.until(`control dialog for ${action}`, () => pending() !== undefined);
	const request = pending();
	if (!request || typeof request.id !== "string") throw new Error(`Missing control dialog for ${action}`);
	answered.add(request.id);
	await rpc.send({ type: "extension_ui_response", id: request.id, value: action });
	if (action !== "shutdown") await rpc.held(`control:${action}`);
}

async function expectHeld(rpc: RawRpc, ...ids: string[]): Promise<void> {
	const id = `state-${++stateSequence}`;
	await rpc.send({ type: "get_state", id });
	await rpc.response(id);
	for (const heldId of ids)
		requireContract(
			!rpc.seen.some(frame => frame.id === heldId && (frame.type === "response" || frame.type === "prompt_result")),
			`${heldId} answered before startup admission`,
		);
	requireContract(
		!rpc.seen.some(frame => frame.type === "notice" && frame.source === "startup-rpc-setup"),
		"Prompt setup invoked a model while startup admission was held",
	);
}
function modelCalls(rpc: RawRpc): WireFrame[] {
	return rpc.seen.filter(frame => frame.type === "notice" && frame.source === "startup-rpc-model");
}
function result(rpc: RawRpc, id: string, status: string, invoked = true): WireFrame {
	const responses = rpc.seen.filter(frame => frame.type === "response" && frame.id === id);
	const accepted = responses.filter(frame => frame.success === true);
	const results = rpc.seen.filter(frame => frame.type === "prompt_result" && frame.id === id);
	// docs/rpc.md: an ordinary `prompt` that fails before reaching the agent also gets
	// the legacy error response; `abort_and_prompt` never answers twice.
	const legacyErrors =
		accepted[0]?.command === "prompt" && results[0]?.status === "error" && results[0]?.agentInvoked === false ? 1 : 0;
	requireContract(
		accepted.length === 1 &&
			responses.length === 1 + legacyErrors &&
			results.length === 1 &&
			rpc.seen.indexOf(results[0]) > rpc.seen.indexOf(accepted[0]),
		`${id} must receive exactly one accepted response before exactly one own prompt_result`,
	);
	requireContract(
		results[0].status === status &&
			results[0].agentInvoked === invoked &&
			typeof results[0].sessionSettled === "boolean",
		`${id} has the wrong terminal outcome or cancellation fields`,
	);
	return results[0];
}
async function terminal(rpc: RawRpc, ...ids: string[]): Promise<void> {
	await rpc.until(`results ${ids.join(",")}`, () => hasTerminalResults(rpc.seen, ids));
}
async function oneNote(rpc: RawRpc, context: RpcScenarioContext, destination?: string): Promise<void> {
	const receipt: unknown = await Bun.file(path.join(rpc.directory, "receipt.json")).json();
	if (
		!isRecord(receipt) ||
		typeof receipt.sessionFile !== "string" ||
		typeof receipt.sessionId !== "string" ||
		typeof receipt.entryId !== "string"
	) {
		throw new Error("Missing real backing receipt");
	}
	const file = destination ?? receipt.sessionFile;
	const raw = context.readBacking ? await context.readBacking(file) : await Bun.file(file).text();
	const entries = parseJsonlLenient<unknown>(raw).filter(isRecord);
	const notes = entries.filter(entry => entry.type === "custom_message" && entry.customType === "rpc-startup-note");
	requireContract(
		notes.length === 1 && notes[0].id === receipt.entryId,
		"Backing storage must contain exactly the original startup entry",
	);
	requireContract(
		entries.some(entry => entry.type === "session" && entry.id === receipt.sessionId),
		"Backing journal must retain the written receipt's persisted session identity",
	);
}
async function sendHeld(rpc: RawRpc, id: string, message: string): Promise<void> {
	await rpc.send({ type: "prompt", id, message });
	await rpc.held(`input:${message}`);
}
export async function releaseFile(rpc: RawRpc): Promise<void> {
	await Bun.write(path.join(rpc.directory, "release-startup"), "release backing I/O");
}
const countCalls = (rpc: RawRpc, count: number) =>
	requireContract(
		modelCalls(rpc).length === count,
		`Expected ${count} primary model calls, observed ${modelCalls(rpc).length}`,
	);
async function sessionState(rpc: RawRpc): Promise<{ sessionId: string; sessionFile: string }> {
	const id = `state-${++stateSequence}`;
	await rpc.send({ type: "get_state", id });
	await rpc.response(id);
	const data = rpc.seen.find(frame => frame.type === "response" && frame.id === id)?.data;
	if (!isRecord(data) || typeof data.sessionId !== "string" || typeof data.sessionFile !== "string")
		throw new Error("get_state did not report the session identity and file");
	return { sessionId: data.sessionId, sessionFile: data.sessionFile };
}

export const RPC_SCENARIOS: RpcScenario[] = [
	...(["plain", "skill"] as const).map(route => ({
		name: `P01 raw JSONL keeps the original ${route} ticket beyond the client deadline and admits it once`,
		rows: ["P01"],
		async run(rpc: RawRpc, context: RpcScenarioContext) {
			await rpc.held("startup held");
			const message = route === "skill" ? "/skill:startup-probe original owned failure" : "original owned failure";
			await sendHeld(rpc, "P", message);
			await expectHeld(rpc, "P");
			// Real time and raw JSONL: a fake clock cannot prove the unchanged client deadline is exceeded.
			await Bun.sleep(context.holdMs);
			await expectHeld(rpc, "P");
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			countCalls(rpc, 1);
			await oneNote(rpc, context);
		},
	})),
	{
		name: "P03 abort cancels only the original held ticket; later input still waits for the same note",
		rows: ["P03", "S06"],
		async run(rpc, context) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "original must never run");
			await expectHeld(rpc, "P");
			await rpc.send({ type: "abort", id: "abort" });
			await rpc.response("abort");
			await terminal(rpc, "P");
			result(rpc, "P", "aborted");
			await sendHeld(rpc, "Q", "later owned failure");
			await expectHeld(rpc, "Q");
			await control(rpc, "release");
			await rpc.response("Q");
			await rpc.finish("P", "Q");
			result(rpc, "P", "aborted");
			result(rpc, "Q", "error");
			countCalls(rpc, 1);
			requireContract(
				!JSON.stringify(modelCalls(rpc)).includes("original must never run"),
				"Cancelled input ran after release",
			);
			await oneNote(rpc, context);
		},
	},
	...(["plain", "skill"] as const).map(route => ({
		name: `P02 recovered ${route} input reports its own turn once with one stored note`,
		rows: ["P02"],
		scenario: "recover",
		async run(rpc: RawRpc, context: RpcScenarioContext) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", route === "plain" ? "owned failure" : "/skill:startup-probe owned failure");
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.held("startup written");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			countCalls(rpc, 1);
			await oneNote(rpc, context);
		},
	})),
	{
		name: "P04 an IRC run started after ticket creation cannot donate its yield to a late-installed barrier",
		rows: ["P04"],
		scenario: "late",
		async run(rpc, context) {
			await rpc.send({ type: "prompt", id: "P", message: "autonomous before barrier owned failure" });
			await rpc.held("startup held");
			countCalls(rpc, 1);
			await rpc.until("autonomous yield", () =>
				rpc.seen.some(
					frame => frame.type === "agent_end" || (frame.type === "agent_pause" && frame.yielded === true),
				),
			);
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			countCalls(rpc, 2);
			await oneNote(rpc, context);
		},
	},
	...(["irc", "yield"] as const).map(contender => ({
		name: `P04 a held ticket survives an autonomous ${contender} contender at release`,
		rows: ["P04"],
		async run(rpc: RawRpc) {
			await rpc.held("startup held");
			await control(rpc, contender);
			await sendHeld(rpc, "P", "owned failure");
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.until("first model request", () => modelCalls(rpc).length > 0);
			await control(rpc, "finish-model");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			requireContract(
				modelCalls(rpc).some(frame => String(frame.message).includes("owned failure")),
				"Original RPC input did not execute",
			);
		},
	})),
	{
		name: "P04 a queued follow-up keeps its message through an unrelated autonomous abort",
		rows: ["P04"],
		async run(rpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "owned failure");
			await control(rpc, "release");
			await rpc.response("P");
			await terminal(rpc, "P");
			await control(rpc, "irc");
			await rpc.until("autonomous model request", () => modelCalls(rpc).length === 2);
			await rpc.send({ type: "prompt", id: "Q", message: "queued after P", streamingBehavior: "followUp" });
			await rpc.response("Q");
			await rpc.send({ type: "abort", id: "abort-contender" });
			await rpc.response("abort-contender");
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "Q"),
				"Unrelated abort settled queued Q",
			);
			await rpc.send({ type: "promote_queued_message", id: "promote", message: "queued after P" });
			await rpc.response("promote");
			requireContract(
				(() => {
					const promoted = rpc.seen.find(frame => frame.id === "promote")?.data;
					return isRecord(promoted) && promoted.promoted === true;
				})(),
				"Queued Q was not retained",
			);
			await rpc.finish("P", "Q");
			result(rpc, "P", "error");
			result(rpc, "Q", "completed");
			countCalls(rpc, 3);
		},
	},
	{
		name: "P05 P08 held plain inputs retain busy semantics; acknowledged follow-up is removable by its own message",
		rows: ["P05", "P08", "S13"],
		async run(rpc, context) {
			if (!context.noBarrier) await rpc.held("startup held");
			await sendHeld(rpc, "A", "owner long turn");
			if (context.noBarrier) {
				await rpc.response("A");
				await rpc.until("ordinary owner provider request", () => modelCalls(rpc).length === 1);
			}
			await rpc.send({ type: "prompt", id: "B", message: "plain busy input" });
			await rpc.send({ type: "prompt", id: "Q", message: "queued input", streamingBehavior: "followUp" });
			if (!context.noBarrier) {
				await expectHeld(rpc, "A", "B", "Q");
				await control(rpc, "release");
			}
			await rpc.response("A");
			await rpc.until("owner provider request", () => modelCalls(rpc).length === 1);
			await rpc.response("Q");
			await rpc.send({ type: "remove_queued_message", id: "remove", message: "queued input", queue: "followUp" });
			await rpc.response("remove");
			requireContract(
				(rpc.seen.find(frame => frame.id === "remove")?.data as WireFrame)?.removed === true,
				"Acknowledged queued Q was not removable",
			);
			await control(rpc, "finish-model");
			await rpc.finish("A", "B", "Q");
			result(rpc, "A", "completed");
			result(rpc, "Q", "aborted");
			result(rpc, "B", "error", false);
			countCalls(rpc, 1);
		},
	},
	{
		name: "P06 an unrelated refusal before a late startup hold is not the held prompt's outcome",
		rows: ["P06"],
		scenario: "late",
		async run(rpc) {
			await rpc.send({ type: "prompt", id: "P", message: "cap before barrier" });
			await rpc.held("startup held");
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "completed");
			countCalls(rpc, 1);
		},
	},
	{
		name: "P06 the held prompt's own later refusal preserves the cost-cap drop contract",
		rows: ["P06"],
		async run(rpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "own refused input");
			await control(rpc, "cap");
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			const own = result(rpc, "P", "error");
			requireContract(isRecord(own.error) && own.error.code === "cost_cap", "Own cost refusal lost its drop code");
			countCalls(rpc, 0);
		},
	},
	{
		name: "P07 abort_and_prompt cancels the held original ticket and keeps the replacement unclaimed",
		rows: ["P07", "S07"],
		async run(rpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "cancelled original");
			await rpc.send({ type: "abort_and_prompt", id: "N", message: "replacement owned failure" });
			await rpc.response("N");
			await terminal(rpc, "P");
			result(rpc, "P", "aborted");
			await rpc.held("input:replacement owned failure");
			await expectHeld(rpc);
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "N"),
				"Replacement completed while held",
			);
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.finish("P", "N");
			result(rpc, "N", "error");
			countCalls(rpc, 1);
		},
	},
	{
		name: "P09 no-barrier abort_and_prompt responds before a held native input hook",
		rows: ["P09"],
		scenario: "no-barrier-hook",
		async run(rpc) {
			await rpc.send({ type: "abort_and_prompt", id: "N", message: "replacement completed" });
			await rpc.held("input held");
			await rpc.response("N");
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "N"),
				"No-barrier replacement skipped its held input hook",
			);
			countCalls(rpc, 0);
			await control(rpc, "release-input");
			await rpc.finish("N");
			result(rpc, "N", "completed");
			countCalls(rpc, 1);
		},
	},
	{
		name: "P09 abort_and_prompt reports a setup failure only through its original result",
		rows: ["P09"],
		scenario: "no-barrier-hook-setup-error",
		async run(rpc) {
			await rpc.send({ type: "abort_and_prompt", id: "N", message: "replacement setup failure" });
			await rpc.held("input held");
			await rpc.response("N");
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "N"),
				"Replacement completed before its real setup failure",
			);
			countCalls(rpc, 0);
			await control(rpc, "release-input");
			await rpc.finish("N");
			const own = result(rpc, "N", "error", false);
			const response = rpc.seen.find(frame => frame.type === "response" && frame.id === "N");
			requireContract(
				response?.command === "abort_and_prompt",
				"Replacement response lost its abort_and_prompt command",
			);
			requireContract(
				isRecord(own.error) &&
					Object.keys(own.error).length === 2 &&
					own.error.message === "RPC probe setup failure" &&
					own.error.retryable === false,
				"Replacement result must carry exactly its own setup error and retryability",
			);
			countCalls(rpc, 0);
		},
	},
	...(["startup", "late"] as const).map(installation => ({
		name: `P09 abort_and_prompt keeps its response after abort with ${installation === "startup" ? "an installed" : "a late-installed"} barrier and recovers its own ticket`,
		rows: ["P09"],
		scenario: `${installation}-hook-recover`,
		async run(rpc: RawRpc, context: RpcScenarioContext) {
			if (installation === "startup") await rpc.held("startup held");
			await rpc.send({ type: "abort_and_prompt", id: "N", message: "replacement owned failure" });
			await rpc.held("input held");
			await rpc.response("N");
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "N"),
				"Responded replacement completed in its input hook",
			);
			await control(rpc, "release-input");
			await rpc.held("input:replacement owned failure");
			if (installation === "late") await rpc.held("startup held");
			await expectHeld(rpc);
			requireContract(
				!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "N"),
				"Held replacement borrowed another result",
			);
			countCalls(rpc, 0);
			await control(rpc, "irc");
			await expectHeld(rpc);
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.held("startup written");
			await rpc.until("replacement or autonomous provider request", () => modelCalls(rpc).length > 0);
			await control(rpc, "finish-model");
			await rpc.finish("N");
			result(rpc, "N", "error");
			requireContract(
				modelCalls(rpc).some(frame => String(frame.message).includes("replacement owned failure")),
				"Replacement never ran its own input",
			);
			await oneNote(rpc, context);
		},
	})),
	{
		name: "P09 aborting a responded late-held replacement leaves the same barrier closed",
		rows: ["P09"],
		scenario: "late-hook",
		async run(rpc) {
			await rpc.send({ type: "abort_and_prompt", id: "N", message: "replacement must never run" });
			await rpc.held("input held");
			await rpc.response("N");
			await control(rpc, "release-input");
			await rpc.held("startup held");
			await rpc.send({ type: "abort", id: "abort" });
			await rpc.response("abort");
			await terminal(rpc, "N");
			result(rpc, "N", "aborted");
			await sendHeld(rpc, "Q", "later owned failure");
			await expectHeld(rpc, "Q");
			await control(rpc, "release");
			await rpc.response("Q");
			await rpc.finish("N", "Q");
			result(rpc, "Q", "error");
			requireContract(
				!JSON.stringify(modelCalls(rpc)).includes("replacement must never run"),
				"Cancelled replacement ran after release",
			);
		},
	},
	{
		name: "P07 a vetoed replacement keeps held inputs on the original note",
		rows: ["P07", "S09"],
		async run(rpc, context) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "owned failure");
			await control(rpc, "veto");
			await rpc.send({ type: "new_session", id: "vetoed" });
			await rpc.response("vetoed");
			requireContract(
				(rpc.seen.find(frame => frame.id === "vetoed")?.data as WireFrame)?.cancelled === true,
				"Vetoed transition was not cancelled",
			);
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			await oneNote(rpc, context);
		},
	},
	...(["replacement", "shutdown", "eof"] as const).map(ending => ({
		name: `P07 ${ending} cancels every old held ticket once before teardown drains`,
		rows: ["P07", ending === "replacement" ? "S08" : ending === "shutdown" ? "S11" : "S12"],
		endsSession: true,
		async run(rpc: RawRpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "first stale input");
			await rpc.send({ type: "prompt", id: "Q", message: "second stale input" });
			if (ending === "replacement") await rpc.send({ type: "new_session", id: "new" });
			else if (ending === "shutdown") await control(rpc, "shutdown");
			else rpc.endInput();
			await terminal(rpc, "P", "Q");
			await releaseFile(rpc);
			if (ending === "replacement") {
				await rpc.response("new");
				await rpc.finish("P", "Q");
			} else await rpc.waitForExit();
			result(rpc, "P", "aborted");
			result(rpc, "Q", "aborted");
			countCalls(rpc, 0);
		},
	})),
	{
		name: "P07 a replacement keeps input pipelined after its frame in the new session",
		rows: ["P07", "S08"],
		endsSession: true,
		async run(rpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "first stale input");
			await rpc.send({ type: "prompt", id: "Q", message: "second stale input" });
			await rpc.send({ type: "new_session", id: "new" });
			await rpc.send({ type: "prompt", id: "R", message: "new session owned failure" });
			await terminal(rpc, "P", "Q");
			result(rpc, "P", "aborted");
			result(rpc, "Q", "aborted");
			requireContract(
				!rpc.seen.some(frame => frame.id === "R" && (frame.type === "response" || frame.type === "prompt_result")),
				"Pipelined R passed an unfinished transition",
			);
			countCalls(rpc, 0);
			await releaseFile(rpc);
			await rpc.response("new");
			await rpc.response("R");
			await rpc.finish("P", "Q", "R");
			result(rpc, "P", "aborted");
			result(rpc, "Q", "aborted");
			result(rpc, "R", "error");
			countCalls(rpc, 1);
			requireContract(
				JSON.stringify(modelCalls(rpc)).includes("new session owned failure"),
				"New-session input did not own its result",
			);
			requireContract(
				rpc.seen.findIndex(frame => frame.type === "response" && frame.id === "R") >
					rpc.seen.findIndex(frame => frame.type === "response" && frame.id === "new"),
				"R answered before replacement",
			);
		},
	},
	{
		name: "S14 typed /move to an existing directory keeps the pending startup receipt and the held ticket",
		rows: ["S14"],
		scenario: "typed-move",
		async run(rpc, context) {
			await rpc.held("startup held");
			const before = await sessionState(rpc);
			const target = path.resolve(rpc.directory, "moved-project");
			await fs.promises.mkdir(target, { recursive: true });
			// Sent before the held prompt: ordered input dispatch runs the move first.
			await rpc.send({ type: "prompt", id: "M", message: `/move ${target}` });
			await rpc.send({ type: "prompt", id: "P", message: "moved held input" });
			await expectHeld(rpc, "P");
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.held("startup written");
			// A typed builtin finishes locally: its success response (agentInvoked: false) is its
			// completion and it gets no prompt_result (docs/rpc.md, Request/Response Correlation).
			await rpc.response("M");
			await terminal(rpc, "P");
			const after = await sessionState(rpc);
			await rpc.finish("P");
			const moveResponses = rpc.seen.filter(frame => frame.type === "response" && frame.id === "M");
			requireContract(
				moveResponses.length === 1 &&
					moveResponses[0].success === true &&
					isRecord(moveResponses[0].data) &&
					moveResponses[0].data.agentInvoked === false &&
					!rpc.seen.some(frame => frame.type === "prompt_result" && frame.id === "M"),
				"Typed /move did not complete once through its successful local-only response",
			);
			result(rpc, "P", "completed");
			countCalls(rpc, 1);
			const at = (predicate: (frame: WireFrame) => boolean) => rpc.seen.findIndex(predicate);
			const moveDone = at(frame => frame.type === "response" && frame.id === "M");
			const heldResponse = at(frame => frame.type === "response" && frame.id === "P");
			const written = at(
				frame =>
					frame.type === "extension_ui_request" &&
					frame.method === "notify" &&
					frame.message === "startup written",
			);
			requireContract(moveDone < heldResponse, "The held prompt was admitted before the typed move finished");
			requireContract(
				written >= 0 && written < heldResponse,
				"The barrier opened before the startup write was confirmed",
			);
			requireContract(
				after.sessionId === before.sessionId &&
					path.basename(after.sessionFile) === path.basename(before.sessionFile) &&
					path.dirname(after.sessionFile) !== path.dirname(before.sessionFile),
				"Typed /move did not move the same session to the target's bucket",
			);
			const acquired = rpc.seen.find(
				frame =>
					frame.type === "extension_ui_request" &&
					frame.method === "notify" &&
					String(frame.message).startsWith("receipt:"),
			);
			const receipt: unknown = await Bun.file(path.join(rpc.directory, "receipt.json")).json();
			requireContract(
				isRecord(receipt) &&
					acquired !== undefined &&
					`receipt:${receipt.entryId}` === acquired.message &&
					receipt.sessionId === before.sessionId &&
					[before.sessionFile, after.sessionFile].includes(String(receipt.sessionFile)),
				"The pending startup entry lost its id or receipt across the typed move",
			);
			await oneNote(rpc, context, after.sessionFile);
		},
	},
	...(["own-user", "own-custom"] as const).map(command => ({
		name: `a local /${command} command keeps its extension-scheduled turn's outcome`,
		rows: ["P05"],
		async run(rpc: RawRpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", `/${command}`);
			await expectHeld(rpc, "P");
			await control(rpc, "release");
			await rpc.response("P");
			await rpc.finish("P");
			result(rpc, "P", "error");
			countCalls(rpc, 1);
		},
	})),
	{
		name: "a local extension's queued user send is owned by its command, not every active prompt",
		rows: ["P05", "S13"],
		scenario: "no-barrier",
		async run(rpc) {
			await rpc.send({ type: "prompt", id: "A", message: "owner long turn" });
			await rpc.response("A");
			await rpc.until("owner model", () => modelCalls(rpc).length === 1);
			await rpc.send({ type: "prompt", id: "L", message: "/own-queue" });
			await rpc.response("L");
			await rpc.held("extension queued");
			await rpc.send({
				type: "remove_queued_message",
				id: "remove",
				message: "extension queued",
				queue: "followUp",
			});
			await rpc.response("remove");
			await control(rpc, "finish-model");
			await rpc.finish("A", "L");
			result(rpc, "A", "completed");
			result(rpc, "L", "aborted");
			countCalls(rpc, 1);
		},
	},
	{
		name: "a no-barrier local extension command keeps its local-only response/result contract",
		rows: ["S13"],
		scenario: "no-barrier",
		async run(rpc) {
			await rpc.send({ type: "prompt", id: "L", message: "/local" });
			await rpc.response("L");
			await rpc.finish("L");
			result(rpc, "L", "completed", false);
			countCalls(rpc, 0);
		},
	},
	{
		name: "P01 abort stays responsive after the admission deadline without replacing the original ticket",
		rows: ["P01"],
		async run(rpc, context) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "original must never run");
			// Real time across the 30-second admission deadline, in a separate RPC process.
			await Bun.sleep(context.holdMs);
			await expectHeld(rpc, "P");
			await rpc.send({ type: "abort", id: "abort-after-deadline" });
			await rpc.response("abort-after-deadline");
			await terminal(rpc, "P");
			result(rpc, "P", "aborted");
			await sendHeld(rpc, "Q", "later owned failure");
			await expectHeld(rpc, "Q");
			await control(rpc, "release");
			await rpc.response("Q");
			await rpc.finish("P", "Q");
			result(rpc, "P", "aborted");
			result(rpc, "Q", "error");
			countCalls(rpc, 1);
			requireContract(
				!JSON.stringify(modelCalls(rpc)).includes("original must never run"),
				"Aborted deadline-held input ran",
			);
			await oneNote(rpc, context);
		},
	},
];

/** Driver-only lifecycle variants use the same real channel and assertions. */
export const RPC_LIFECYCLE_SCENARIOS: RpcScenario[] = [
	...(["switch", "open"] as const).map(replacement => ({
		name: `S08 successful ${replacement} cancels old waits before draining`,
		scenario: replacement === "switch" ? "startup-switch" : undefined,
		rows: ["S08"],
		endsSession: true,
		async run(rpc: RawRpc) {
			await rpc.held("startup held");
			await sendHeld(rpc, "P", "first stale input");
			await rpc.send({ type: "prompt", id: "Q", message: "second stale input" });
			if (replacement === "switch") {
				const target = (await Bun.file(path.join(rpc.directory, "successor.json")).json()) as {
					sessionFile: string;
				};
				await rpc.send({ type: "switch_session", id: "change", sessionPath: target.sessionFile });
			} else await rpc.send({ type: "open_session", id: "change", sessionDir: path.join(rpc.directory, "opened") });
			await terminal(rpc, "P", "Q");
			result(rpc, "P", "aborted");
			result(rpc, "Q", "aborted");
			countCalls(rpc, 0);
			await releaseFile(rpc);
			await rpc.response("change");
			await rpc.finish("P", "Q");
			countCalls(rpc, 0);
		},
	})),
	{
		name: "S09 input submitted after a veto still waits for the original startup note",
		rows: ["S09"],
		async run(rpc, context) {
			await rpc.held("startup held");
			await control(rpc, "veto");
			await rpc.send({ type: "new_session", id: "vetoed" });
			await rpc.response("vetoed");
			requireContract(
				(rpc.seen.find(frame => frame.id === "vetoed")?.data as WireFrame)?.cancelled === true,
				"Replacement ignored its veto",
			);
			await sendHeld(rpc, "Q", "later owned failure");
			await expectHeld(rpc, "Q");
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.response("Q");
			await rpc.finish("Q");
			result(rpc, "Q", "error");
			await oneNote(rpc, context);
		},
	},
	{
		name: "S10 extension-UI resetSessionContext keeps the pending note, supports abort and retains the written receipt",
		rows: ["S10"],
		async run(rpc, context) {
			await rpc.held("startup held");
			const original = await sessionState(rpc);
			const expectPendingContext = async (label: string) => {
				await rpc.send({ type: "get_messages", id: `messages-${label}` });
				await rpc.response(`messages-${label}`);
				const messages = rpc.seen.find(frame => frame.id === `messages-${label}`)?.data;
				requireContract(
					isRecord(messages) &&
						Array.isArray(messages.messages) &&
						messages.messages.some(
							message =>
								isRecord(message) && message.role === "custom" && message.customType === "rpc-startup-note",
						),
					"Native reset removed the pending startup message from the context",
				);
				await rpc.send({ type: "get_entries", id: `entries-${label}` });
				await rpc.response(`entries-${label}`);
				const entries = rpc.seen.find(frame => frame.id === `entries-${label}`)?.data;
				requireContract(
					isRecord(entries) &&
						Array.isArray(entries.entries) &&
						entries.entries.some(
							entry =>
								isRecord(entry) && entry.type === "custom_message" && entry.customType === "rpc-startup-note",
						) &&
						!entries.entries.some(entry => isRecord(entry) && entry.type === "reset_boundary"),
					"Pending or aborted native reset changed the retained note or recorded a reset boundary",
				);
			};
			await sendHeld(rpc, "P", "first stale input");
			// The existing extension-UI side channel invokes the actual host's public reset operation.
			await control(rpc, "reset-context");
			await rpc.held("reset-context:barrier:closed");
			await expectHeld(rpc);
			requireContract(
				!rpc.seen.some(
					frame =>
						frame.type === "extension_ui_request" &&
						frame.method === "notify" &&
						(frame.message === "reset-context:completed" || frame.message === "reset-context:cancelled"),
				),
				"Native reset settled before the startup write or abort",
			);
			await expectPendingContext("pending-reset");
			countCalls(rpc, 0);
			await rpc.send({ type: "abort", id: "abort-reset" });
			await rpc.response("abort-reset");
			await rpc.held("reset-context:cancelled");
			await terminal(rpc, "P");
			result(rpc, "P", "aborted");
			await expectPendingContext("aborted-reset");
			await sendHeld(rpc, "Q", "later owned failure");
			await expectHeld(rpc, "Q");
			countCalls(rpc, 0);
			await control(rpc, "release");
			await rpc.response("Q");
			await terminal(rpc, "Q");
			result(rpc, "Q", "error");
			countCalls(rpc, 1);
			await control(rpc, "reset-context");
			await rpc.held("reset-context:completed");
			await rpc.send({ type: "get_entries", id: "entries-after-reset" });
			await rpc.response("entries-after-reset");
			const data = rpc.seen.find(frame => frame.id === "entries-after-reset")?.data;
			const receipt = (await Bun.file(path.join(rpc.directory, "receipt.json")).json()) as { entryId: string };
			requireContract(
				isRecord(data) &&
					Array.isArray(data.entries) &&
					data.entries.some(entry => isRecord(entry) && entry.id === receipt.entryId) &&
					data.entries.some(entry => isRecord(entry) && entry.type === "reset_boundary"),
				"Successful native reset lost the retained startup entry or its reset boundary",
			);
			const current = await sessionState(rpc);
			// resetSessionContext rotates the provider identity exposed by get_state.
			// oneNote checks the persisted header identity against the original write receipt.
			requireContract(
				path.resolve(current.sessionFile) === path.resolve(original.sessionFile),
				"Native context reset replaced its backing journal",
			);
			await oneNote(rpc, context);
			const raw = context.readBacking
				? await context.readBacking(current.sessionFile)
				: await Bun.file(current.sessionFile).text();
			requireContract(
				parseJsonlLenient<unknown>(raw)
					.filter(isRecord)
					.some(entry => entry.type === "reset_boundary"),
				"Successful native reset did not persist its reset boundary",
			);
			await rpc.finish("P", "Q");
		},
	},
];
