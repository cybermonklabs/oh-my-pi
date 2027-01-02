import { expect, test } from "bun:test";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RpcCommand, RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { RawFileEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
const ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

type Frame = Record<string, unknown>;
type Pause =
	| "abort"
	| "copy-rollback"
	| "normalization"
	| "pending-input"
	| "protocol-new"
	| "reload-send"
	| "retry-receipt"
	| "skill-read"
	| "skill-read-switch-hook";
const WAIT_MS = 12_000;
const TEST_MS = 45_000;
const IMAGE: ImageContent = { type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" };
const REFUSED = "The message was not sent: the session was being replaced or reloaded. Send it again.";

interface BindingRpc {
	directory: string;
	frames: Frame[];
	send: (...commands: RpcCommand[]) => Promise<void>;
	response: (id: string) => Promise<Frame>;
	result: (id: string) => Promise<Frame>;
	waitFor: (description: string, match: (frame: Frame) => boolean) => Promise<Frame>;
	state: () => Promise<RpcSessionState>;
	signal: (name: string) => Promise<void>;
	finish: () => Promise<void>;
}

/** Raw input keeps acknowledgements and late prompt results for the same request ID. */
async function withRpc(pause: Pause | undefined, run: (rpc: BindingRpc) => Promise<void>): Promise<void> {
	await using dir = await TempDir.create("@omp-rpc-input-binding-");
	const directory = dir.path();
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "input-session-binding-rpc-agent.ts"),
			...(pause ? [pause] : []),
		],
		{
			cwd: directory,
			env: { ...Bun.env, HOME: directory, TMPDIR: directory, PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const frames: Frame[] = [];
	const reader = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const read = async () => {
		const next = await reader.next();
		if (next.done) return false;
		if (isRecord(next.value)) frames.push(next.value);
		return true;
	};
	const waitFor = (description: string, match: (frame: Frame) => boolean, timeout = WAIT_MS) =>
		withTimeout(
			(async () => {
				for (;;) {
					const found = frames.find(match);
					if (found) return found;
					if (!(await read())) throw new Error(`RPC output closed before ${description}`);
				}
			})(),
			timeout,
			`RPC timed out waiting for ${description}`,
		);
	const send = async (...commands: RpcCommand[]) => {
		child.stdin.write(commands.map(command => `${JSON.stringify(command)}\n`).join(""));
		await withTimeout(Promise.resolve(child.stdin.flush()), WAIT_MS, "RPC input did not flush");
	};
	const response = (id: string) => waitFor(`response ${id}`, frame => frame.type === "response" && frame.id === id);
	let stateId = 0;
	const rpc: BindingRpc = {
		directory,
		frames,
		send,
		response,
		result: id => waitFor(`prompt_result ${id}`, frame => frame.type === "prompt_result" && frame.id === id),
		waitFor,
		state: async () => {
			const id = `state-${++stateId}`;
			await send({ type: "get_state", id });
			const frame = await response(id);
			expect(frame).toMatchObject({ success: true });
			return frame.data as RpcSessionState;
		},
		signal: async name => {
			await Bun.write(path.join(directory, name), "");
		},
		finish: async () => {
			child.stdin.end();
			await withTimeout(
				(async () => {
					while (await read()) {}
				})(),
				WAIT_MS,
				"RPC output did not close",
			);
			expect(await withTimeout(child.exited, WAIT_MS, "RPC fixture did not exit")).toBe(0);
		},
	};
	try {
		await waitFor("ready", frame => frame.type === "ready", 20_000);
		await run(rpc);
	} catch (cause) {
		const trace = frames.flatMap(({ type, id, command, success, status, level, message, source }) =>
			type === "response" || type === "prompt_result" || type === "notice" || type === "extension_error"
				? [{ type, id, command, success, status, level, message, source }]
				: [],
		);
		throw new Error(`${String(cause)}\nRPC frames: ${JSON.stringify(trace)}`, { cause });
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await withTimeout(child.exited, WAIT_MS, "RPC fixture did not stop");
	}
}

function journalPath(state: RpcSessionState): string {
	if (!state.sessionFile) throw new Error("RPC returned no session file");
	return state.sessionFile;
}

function copiedJournal(rpc: BindingRpc, original: RpcSessionState): string {
	const originalPath = journalPath(original);
	const copy = path.join(rpc.directory, "copy", path.basename(originalPath));
	expect(copy).not.toBe(originalPath);
	return copy;
}

async function armCopy(rpc: BindingRpc): Promise<void> {
	await rpc.send({ type: "prompt", id: "arm-copy", message: "/arm-copy-switch" });
	expect(await rpc.response("arm-copy")).toMatchObject({ success: true });
	expect(await Bun.file(path.join(rpc.directory, "copy-armed")).exists()).toBe(true);
}

async function expectSelection(
	rpc: BindingRpc,
	source: string,
	expected: Pick<RpcSessionState, "sessionFile" | "sessionId">,
): Promise<void> {
	const notice = await rpc.waitFor(source, frame => frame.source === source);
	expect(notice).toMatchObject({ type: "notice", level: "info" });
	expect(JSON.parse(String(notice.message))).toEqual(expected);
}

async function selectCopy(rpc: BindingRpc, original: RpcSessionState): Promise<string> {
	await rpc.signal("copy-requested");
	const copy = copiedJournal(rpc, original);
	// The extension can observe the new selection even when abort_and_prompt
	// still blocks get_state on the serial command path.
	await expectSelection(rpc, "binding-selection", { sessionFile: copy, sessionId: original.sessionId });
	return copy;
}

async function held(rpc: BindingRpc, name: string, id: string): Promise<void> {
	await rpc.waitFor(name, frame => frame.source === "binding-held" && frame.message === name);
	expect(rpc.frames.some(frame => frame.type === "response" && frame.id === id)).toBe(false);
}

function providerRequests(rpc: BindingRpc): unknown[] {
	return rpc.frames.flatMap(frame =>
		frame.type === "notice" && frame.source === "binding-provider" ? [JSON.parse(String(frame.message))] : [],
	);
}

function queuedInputSeen(rpc: BindingRpc, text: string, queue: "steering" | "followUp"): boolean {
	return rpc.frames.some(frame => {
		const entries = frame[queue];
		return frame.type === "queue_update" && Array.isArray(entries) && entries.includes(text);
	});
}

async function journalInput(file: string): Promise<{ users: string[]; skills: number }> {
	const users: string[] = [];
	let skills = 0;
	let sawHeader = false;
	for await (const row of readJsonl<RawFileEntry>(Bun.file(file).stream())) {
		if (row.type === "session") sawHeader = true;
		if (row.type === "custom_message" && row.customType === "skill-prompt") skills++;
		if (row.type === "message" && row.message.role === "user") {
			const content = row.message.content;
			users.push(
				typeof content === "string"
					? content
					: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join(""),
			);
		}
	}
	if (!sawHeader) throw new Error(`Journal has no session header: ${file}`);
	return { users, skills };
}

function promptStatus(rpc: BindingRpc, id: string): unknown {
	const ack = rpc.frames.findIndex(frame => frame.type === "response" && frame.id === id);
	const results = rpc.frames.filter(frame => frame.type === "prompt_result" && frame.id === id);
	expect(ack).toBeGreaterThanOrEqual(0);
	expect(results).toHaveLength(1);
	expect(rpc.frames.indexOf(results[0]!)).toBeGreaterThan(ack);
	return results[0]!.status;
}

test.each([
	{
		name: "refuses held and queued native prompts after an extension selects a same-ID copy",
		change: "extension",
		status: "aborted",
	},
	{
		name: "refuses held and queued native prompts after a native switch commits the same-ID copy",
		change: "native",
		status: "aborted",
	},
	{
		name: "delivers native prompts in order when the selected session stays unchanged",
		change: "none",
		status: "completed",
	},
	{
		name: "delivers held and queued native prompts when a native switch is vetoed",
		change: "veto",
		status: "completed",
	},
] as const)(
	"$name",
	async ({ change, status }) => {
		await withRpc(undefined, async rpc => {
			if (change === "extension") await armCopy(rpc);
			const original = await rpc.state();
			await rpc.send({ type: "prompt", id: "held", message: "hold this prompt" });
			await held(rpc, "input-hook", "held");
			await rpc.send({ type: "prompt", id: "queued", message: "queued behind hook", streamingBehavior: "followUp" });
			// The state response is behind the queued frame on the serial command path, while
			// the input hook still owns admission. The second frame has therefore been read in A.
			expect(await rpc.state()).toMatchObject({ sessionFile: original.sessionFile });
			expect(rpc.frames.some(frame => frame.type === "response" && frame.id === "queued")).toBe(false);
			if (change === "extension") {
				await selectCopy(rpc, original);
			} else if (change !== "none") {
				const copy = copiedJournal(rpc, original);
				if (change === "veto") await rpc.signal("veto-switch");
				await rpc.send({ type: "switch_session", id: "native-switch", sessionPath: copy });
				expect(await rpc.response("native-switch")).toMatchObject({
					success: true,
					data: { cancelled: change === "veto" },
				});
				expect(await rpc.state()).toMatchObject({
					sessionFile: change === "veto" ? original.sessionFile : copy,
					sessionId: original.sessionId,
				});
			}
			await rpc.signal("input-hook-release");
			await rpc.result("held");
			await rpc.result("queued");
			const selected = journalPath(await rpc.state());
			await rpc.finish();

			const delivers = status === "completed";
			const expectedUsers = delivers ? ["hold this prompt", "queued behind hook"] : [];
			const laterHooks = rpc.frames
				.filter(frame => frame.source === "binding-later-hook")
				.map(frame => frame.message);
			expect({
				statuses: [promptStatus(rpc, "held"), promptStatus(rpc, "queued")],
				requests: providerRequests(rpc),
				journal: await journalInput(selected),
			}).toEqual({
				statuses: [status, status],
				requests: expectedUsers.map(user => ({
					sessionFile: selected,
					user: expect.stringContaining(user),
					images: 0,
				})),
				journal: { users: expectedUsers, skills: 0 },
			});
			// Keep the native-commit case as a delivery control. It already invalidates the
			// frame on stable, but its pre-existing hook chain can still finish locally.
			if (change !== "native") expect(laterHooks).toEqual(expectedUsers);
		});
	},
	TEST_MS,
);

test.each([
	{
		name: "aborts a native prompt whose input hooks were interrupted by a rolled-back copy switch",
		rollback: true,
	},
	{
		name: "redacts a native prompt when the input hooks complete without a switch",
		rollback: false,
	},
])(
	"$name",
	async ({ rollback }) => {
		await withRpc("copy-rollback", async rpc => {
			if (rollback) await armCopy(rpc);
			const original = await rpc.state();
			const originalFile = journalPath(original);
			const copy = copiedJournal(rpc, original);
			const selected = { sessionFile: rollback ? copy : originalFile, sessionId: original.sessionId };
			await rpc.send({ type: "prompt", id: "redaction", message: "redact this prompt" });
			await held(rpc, "input-hook", "redaction");
			if (rollback) {
				await rpc.signal("copy-requested");
				await expectSelection(rpc, "binding-copy-installed", selected);
			}

			await rpc.signal("input-hook-release");
			// This notice follows the real runner's return, while rollback is still held.
			await expectSelection(rpc, "binding-input-returned", selected);
			expect(rpc.frames.filter(frame => frame.source === "binding-later-hook").map(frame => frame.message)).toEqual(
				rollback ? [] : ["redact this prompt"],
			);
			if (rollback) {
				await rpc.signal("copy-install-release");
				expect(
					await rpc.waitFor("extension copy rollback", frame => frame.source === "binding-selection"),
				).toMatchObject({
					type: "notice",
					level: "error",
					message: expect.stringContaining("fixture failed after installing the copy"),
				});
			}

			expect(await rpc.response("redaction")).toMatchObject({ command: "prompt", success: true });
			await rpc.result("redaction");
			expect(await rpc.state()).toMatchObject({ sessionFile: originalFile, sessionId: original.sessionId });
			await rpc.finish();

			expect({
				status: promptStatus(rpc, "redaction"),
				requests: providerRequests(rpc),
				original: await journalInput(originalFile),
				copy: await journalInput(copy),
			}).toEqual({
				status: rollback ? "aborted" : "completed",
				requests: rollback
					? []
					: [{ sessionFile: originalFile, user: expect.stringContaining("[redacted]"), images: 0 }],
				original: { users: rollback ? [] : ["[redacted]"], skills: 0 },
				copy: { users: [], skills: 0 },
			});
		});
	},
	TEST_MS,
);

// The prompt holds the ordered input queue until the selection rolls back; the steer and follow-up were sent while it was
// pending, so no restored journal owns them.
test.each(["switch", "branch"] as const)(
	"refuses a steer and a follow-up sent while an extension %s is pending, and the journal keeps neither after rollback",
	async change => {
		await withRpc("pending-input", async rpc => {
			// A branch starts before a user request that has one before it.
			const seeds = change === "branch" ? ["seed one", "seed two"] : [];
			for (const [index, seed] of seeds.entries()) {
				await rpc.send({ type: "prompt", id: `seed-${index}`, message: seed });
				expect(await rpc.result(`seed-${index}`)).toMatchObject({ status: "completed" });
			}
			const original = await rpc.state();
			const originalFile = journalPath(original);
			const copy = copiedJournal(rpc, original);
			if (change === "switch") {
				await armCopy(rpc);
				await rpc.signal("copy-requested");
				await expectSelection(rpc, "binding-copy-installed", { sessionFile: copy, sessionId: original.sessionId });
			} else {
				await rpc.send({ type: "prompt", id: "arm-branch", message: "/arm-branch" });
				expect(await rpc.response("arm-branch")).toMatchObject({ success: true });
				await rpc.signal("branch-requested");
				await rpc.waitFor("the held branch", frame => frame.source === "binding-branch-held");
			}
			await rpc.send(
				{ type: "prompt", id: "pending-prompt", message: "prompt sent while pending" },
				{ type: "steer", id: "pending-steer", message: "steer sent while pending" },
				{ type: "follow_up", id: "pending-follow-up", message: "follow-up sent while pending" },
			);
			// Behind the three frames on the serial command path: each has captured its input before this answers.
			await rpc.state();
			await rpc.signal(change === "switch" ? "copy-install-release" : "branch-release");
			expect(
				await rpc.waitFor(
					"the rollback",
					frame => frame.source === (change === "switch" ? "binding-selection" : "binding-branch"),
				),
			).toMatchObject({ type: "notice", level: "error", message: expect.stringContaining("fixture failed") });
			const answers = [await rpc.response("pending-steer"), await rpc.response("pending-follow-up")].map(
				({ command, success, error }) => ({ command, success, error }),
			);
			await rpc.result("pending-prompt");
			const after = await rpc.state();
			await rpc.finish();

			expect({
				answers,
				prompt: promptStatus(rpc, "pending-prompt"),
				selected: after.sessionFile,
				queued: after.queuedMessageCount,
				requests: providerRequests(rpc).filter(request => JSON.stringify(request).includes("while pending")),
				original: await journalInput(originalFile),
				copy: await journalInput(copy),
			}).toEqual({
				answers: [
					{ command: "steer", success: false, error: REFUSED },
					{ command: "follow_up", success: false, error: REFUSED },
				],
				prompt: "aborted",
				selected: originalFile,
				queued: 0,
				requests: [],
				original: { users: seeds, skills: 0 },
				copy: { users: [], skills: 0 },
			});
		});
	},
	TEST_MS,
);

// A reload's session_switch hook runs in the open reset window, so the hook's send waits for the window to close. A
// `/new` has closed its window by then: that send goes at once, which makes the second case a control.
test.each(["reload", "new"] as const)(
	"gives a native prompt one receipt for the custom send its input hook made during a %s's session_switch hook",
	async leave => {
		await withRpc("reload-send", async rpc => {
			await rpc.send({ type: "prompt", id: "arm-leave", message: `/arm-leave ${leave}` });
			expect(await rpc.response("arm-leave")).toMatchObject({ success: true });
			await rpc.waitFor("the held session_switch hook", frame => frame.source === "binding-leave-hook");
			await rpc.send({ type: "prompt", id: "parked", message: "park a custom send" });
			const ack = await rpc.response("parked");
			expect(ack).toMatchObject({ command: "prompt", success: true, data: { agentInvoked: true } });

			await rpc.signal("leave-hook-release");
			const result = await rpc.result("parked");
			await rpc.state();
			await rpc.finish();

			// The arm command is local, so the only model request is the custom send's turn.
			const turn = rpc.frames.findIndex(frame => frame.source === "binding-provider");
			expect({
				receipts: rpc.frames
					.filter(frame => frame.type === "prompt_result" && frame.id === "parked")
					.map(frame => ({ status: frame.status, agentInvoked: frame.agentInvoked })),
				turn: turn >= 0,
				afterTurn: rpc.frames.indexOf(result) > turn,
			}).toEqual({
				receipts: [{ status: "completed", agentInvoked: true }],
				turn: true,
				afterTurn: true,
			});
		});
	},
	TEST_MS,
);

// After the reload's window closed, the wake of the held send is in its preparation: a tagged withdrawal then ends it.
test(
	"gives a native prompt one receipt for the tagged custom send its input hook made during a reload's session_switch hook, withdrawn while its wake is prepared",
	async () => {
		await withRpc("reload-send", async rpc => {
			await rpc.send({ type: "prompt", id: "arm-leave", message: "/arm-leave reload" });
			expect(await rpc.response("arm-leave")).toMatchObject({ success: true });
			await rpc.waitFor("the held session_switch hook", frame => frame.source === "binding-leave-hook");
			await rpc.send({ type: "prompt", id: "parked", message: "park a tagged send" });
			expect(await rpc.response("parked")).toMatchObject({
				command: "prompt",
				success: true,
				data: { agentInvoked: true },
			});

			await rpc.signal("leave-hook-release");
			await rpc.waitFor(
				"the held wake preparation",
				frame => frame.source === "binding-held" && frame.message === "wake-preparation",
			);
			await rpc.signal("withdraw-parked");
			const withdrawal = await rpc.waitFor("the withdrawal", frame => frame.source === "binding-withdraw");
			await rpc.signal("wake-preparation-release");
			await rpc.result("parked");
			await rpc.state();
			await rpc.finish();

			expect({
				withdrawal: withdrawal.message,
				receipts: rpc.frames
					.filter(frame => frame.type === "prompt_result" && frame.id === "parked")
					.map(frame => ({ status: frame.status, agentInvoked: frame.agentInvoked })),
				requests: providerRequests(rpc),
			}).toEqual({
				withdrawal: "withdrew 1",
				receipts: [{ status: "aborted", agentInvoked: true }],
				requests: [],
			});
		});
	},
	TEST_MS,
);

test.each([
	{
		name: "refuses a native skill prompt after its file read crosses a same-ID copy switch",
		change: "extension",
		status: "aborted",
	},
	{
		name: "delivers the native skill prompt when the file read stays in the same session",
		change: "none",
		status: "completed",
	},
] as const)(
	"$name",
	async ({ change, status }) => {
		await withRpc("skill-read", async rpc => {
			if (change === "extension") await armCopy(rpc);
			const original = await rpc.state();
			await rpc.send({ type: "prompt", id: "skill", message: "/skill:reviewer focus on risks" });
			await held(rpc, "skill-read", "skill");
			const selected = change === "extension" ? await selectCopy(rpc, original) : journalPath(original);
			await rpc.signal("skill-read-release");
			await rpc.result("skill");
			await rpc.finish();

			const delivers = status === "completed";
			expect({
				status: promptStatus(rpc, "skill"),
				requests: providerRequests(rpc),
				journal: await journalInput(selected),
			}).toEqual({
				status,
				requests: delivers
					? [{ sessionFile: selected, user: expect.stringContaining("Review the supplied code."), images: 0 }]
					: [],
				journal: { users: [], skills: delivers ? 1 : 0 },
			});
		});
	},
	TEST_MS,
);

test(
	"acknowledges and aborts a native skill prompt while the copied session's switch hook is held",
	async () => {
		await withRpc("skill-read-switch-hook", async rpc => {
			await armCopy(rpc);
			const original = await rpc.state();
			const copy = copiedJournal(rpc, original);
			const selected = { sessionFile: copy, sessionId: original.sessionId };
			const id = "skill-during-switch-hook";
			await rpc.send({ type: "prompt", id, message: "/skill:reviewer focus on risks" });
			await held(rpc, "skill-read", id);

			await rpc.signal("copy-requested");
			await expectSelection(rpc, "binding-switch-hook", selected);
			await rpc.signal("skill-read-release");
			await expectSelection(rpc, "binding-skill-read-returned", selected);
			expect(await rpc.response(id)).toMatchObject({ command: "prompt", success: true });
			await rpc.result(id);
			expect(promptStatus(rpc, id)).toBe("aborted");

			await rpc.signal("session-switch-hook-release");
			await expectSelection(rpc, "binding-selection", selected);
			await rpc.finish();

			expect({
				requests: providerRequests(rpc),
				original: await journalInput(journalPath(original)),
				copy: await journalInput(copy),
			}).toEqual({
				requests: [],
				original: { users: [], skills: 0 },
				copy: { users: [], skills: 0 },
			});
		});
	},
	TEST_MS,
);

test(
	"acknowledges local consumption when a native input hook opens a new session",
	async () => {
		await withRpc(undefined, async rpc => {
			const original = await rpc.state();
			await rpc.send({ type: "prompt", id: "consumed", message: "consume this prompt" });
			const response = await rpc.response("consumed");
			const selected = await rpc.state();
			await rpc.finish();

			expect(await Bun.file(path.join(rpc.directory, "input-consumed")).text()).toBe("consume this prompt");
			expect(selected.sessionId).not.toBe(original.sessionId);
			expect(journalPath(selected)).not.toBe(journalPath(original));
			expect({
				response,
				results: rpc.frames.filter(frame => frame.type === "prompt_result" && frame.id === "consumed"),
				requests: providerRequests(rpc),
				journal: await journalInput(journalPath(selected)),
			}).toEqual({
				response: expect.objectContaining({ success: true, data: { agentInvoked: false } }),
				results: [],
				requests: [],
				journal: { users: [], skills: 0 },
			});
		});
	},
	TEST_MS,
);

test(
	"reports a late abort for an abort_and_prompt received before a same-ID copy switch",
	async () => {
		await withRpc("abort", async rpc => {
			await armCopy(rpc);
			const original = await rpc.state();
			await rpc.send({ type: "abort_and_prompt", id: "replacement", message: "replace the original turn" });
			await held(rpc, "abort", "replacement");
			const selected = await selectCopy(rpc, original);
			await rpc.signal("abort-release");
			expect(await rpc.response("replacement")).toMatchObject({ command: "abort_and_prompt", success: true });
			await rpc.result("replacement");
			expect(await rpc.state()).toMatchObject({ sessionFile: selected, sessionId: original.sessionId });
			await rpc.finish();

			expect({
				status: promptStatus(rpc, "replacement"),
				requests: providerRequests(rpc),
				journal: await journalInput(selected),
			}).toEqual({
				status: "aborted",
				requests: [],
				journal: { users: [], skills: 0 },
			});
		});
	},
	TEST_MS,
);

for (const [command, queue] of [
	["steer", "steering"],
	["follow_up", "followUp"],
] as const) {
	test.each([
		{
			change: "extension",
			name: `refuses native ${command} after image normalization crosses a same-ID copy switch`,
		},
		{ change: "none", name: `admits native ${command} with an image when the selected session stays unchanged` },
	] as const)(
		"$name",
		async ({ change }) => {
			await withRpc("normalization", async rpc => {
				if (change === "extension") await armCopy(rpc);
				const original = await rpc.state();
				const message = "text with an image";
				await rpc.send({ type: command, id: "queue", message, images: [IMAGE] });
				await held(rpc, "normalization", "queue");
				const selected = change === "extension" ? await selectCopy(rpc, original) : journalPath(original);
				await rpc.signal("normalization-release");
				const response = await rpc.response("queue");
				const delivers = change === "none";
				const expectedRequests = [];
				const expectedUsers: string[] = [];
				if (delivers && command === "follow_up") {
					expect((await rpc.state()).queuedMessages.followUp).toEqual([message]);
					const driver = "start a turn for the pending follow-up";
					await rpc.send({ type: "prompt", id: "drive-follow-up", message: driver });
					await rpc.result("drive-follow-up");
					expectedRequests.push({ sessionFile: selected, user: expect.stringContaining(driver), images: 0 });
					expectedUsers.push(driver);
				} else if (delivers) {
					await rpc.waitFor("queued image turn to end", frame => frame.type === "agent_end");
				}
				if (delivers) {
					expectedRequests.unshift({ sessionFile: selected, user: expect.stringContaining(message), images: 1 });
					expectedUsers.unshift(message);
				}
				const state = await rpc.state();
				await rpc.finish();

				expect({
					success: response.success,
					queued: queuedInputSeen(rpc, message, queue),
					queues: state.queuedMessages,
					requests: providerRequests(rpc),
					journal: await journalInput(selected),
				}).toEqual({
					success: delivers,
					queued: delivers,
					queues: { steering: [], followUp: [], liveSteered: 0 },
					requests: expectedRequests,
					journal: { users: expectedUsers, skills: 0 },
				});
			});
		},
		TEST_MS,
	);
}

test(
	"delivers a prompt pipelined after native new_session in the newly selected journal",
	async () => {
		await withRpc("protocol-new", async rpc => {
			const original = await rpc.state();
			await rpc.send({ type: "prompt", id: "before", message: "hold this prompt" });
			await held(rpc, "input-hook", "before");
			await rpc.send(
				{ type: "new_session", id: "new" },
				{ type: "prompt", id: "after", message: "intended for the new session" },
				{ type: "abort_branch_summary", id: "receipt-barrier" },
			);
			await held(rpc, "protocol-new", "new");
			// This side-channel acknowledgement proves the following prompt was read
			// while new_session was still held before its commit.
			expect(await rpc.response("receipt-barrier")).toMatchObject({ success: true });
			await rpc.signal("protocol-new-release");
			expect(await rpc.response("new")).toMatchObject({ success: true, data: { cancelled: false } });
			const selected = await rpc.state();
			expect(selected.sessionId).not.toBe(original.sessionId);
			expect(journalPath(selected)).not.toBe(journalPath(original));
			await rpc.signal("input-hook-release");
			await rpc.result("before");
			await rpc.result("after");
			await rpc.finish();

			expect({
				statuses: [promptStatus(rpc, "before"), promptStatus(rpc, "after")],
				requests: providerRequests(rpc),
				original: await journalInput(journalPath(original)),
				selected: await journalInput(journalPath(selected)),
			}).toEqual({
				statuses: ["aborted", "completed"],
				requests: [
					{
						sessionFile: selected.sessionFile,
						user: expect.stringContaining("intended for the new session"),
						images: 0,
					},
				],
				original: { users: [], skills: 0 },
				selected: { users: ["intended for the new session"], skills: 0 },
			});
		});
	},
	TEST_MS,
);

test.each([
	{ mode: "scheduled-retry", user: "Retry seed." },
	{ mode: "direct-control", user: "Direct hook control." },
] as const)(
	"consuming hook reports completion after $mode reaches the provider",
	async ({ mode, user }) => {
		await withRpc("retry-receipt", async rpc => {
			const file = journalPath(await rpc.state());
			const retry = mode === "scheduled-retry";
			if (retry) {
				await rpc.send({ type: "prompt", id: "retry-seed", message: "Retry seed." });
				expect(await rpc.result("retry-seed")).toMatchObject({ status: "error" });
			}
			const id = "awaited-hook";
			const start = rpc.frames.length;
			await rpc.send({ type: "prompt", id, message: `receipt ${mode}` });
			const ack = await rpc.response(id);
			const receipts = () => rpc.frames.filter(frame => frame.type === "prompt_result" && frame.id === id);
			let early = 0;
			if (retry) {
				await rpc.waitFor(
					"retry start",
					frame => frame.source === "binding-held" && frame.message === "retry-start",
				);
				await rpc.signal("receipt-fence");
				await rpc.waitFor("fence", frame => frame.source === "retry-receipt" && frame.message === "fence");
				early = receipts().length;
				await rpc.signal("retry-start-release");
			}
			const provider = await rpc.waitFor(
				"the awaited hook's provider request",
				frame =>
					rpc.frames.indexOf(frame) >= start &&
					frame.source === "binding-provider" &&
					String(frame.message).includes(user),
			);
			await rpc.waitFor(
				"the awaited hook's turn to finish",
				frame => frame.type === "agent_end" && rpc.frames.indexOf(frame) > rpc.frames.indexOf(provider),
			);
			await rpc.finish();
			expect(providerRequests(rpc)).toEqual(
				(retry ? ["Retry seed.", "Retry seed."] : ["Direct hook control."]).map(user => ({
					sessionFile: file,
					user,
					images: 0,
				})),
			);
			expect({
				ack: ack.data,
				early,
				receipts: receipts().map(frame => ({
					agentInvoked: frame.agentInvoked,
					status: frame.status,
					afterProvider: rpc.frames.indexOf(frame) > rpc.frames.indexOf(provider),
					afterAck: rpc.frames.indexOf(frame) > rpc.frames.indexOf(ack),
				})),
				tickets: rpc.frames
					.filter(frame => frame.source === "retry-receipt" && String(frame.message).startsWith("ticket stores"))
					.map(frame => frame.message),
			}).toEqual({
				ack: { agentInvoked: true },
				early: 0,
				receipts: [{ agentInvoked: true, status: "completed", afterProvider: true, afterAck: true }],
				tickets: ["ticket stores 0"],
			});
		});
	},
	TEST_MS,
);

test.each([
	{ scenario: "custom follow-up", status: "completed" },
	{ scenario: "late admission", status: "completed" },
	{ scenario: "local rewrite", status: "error" },
	{ scenario: "delete rewrite", status: "error" },
	{ scenario: "withdraw tagged", status: "aborted" },
] as const)(
	"consumed hook receipt settles correctly for $scenario",
	async ({ scenario, status }) => {
		await withRpc("retry-receipt", async rpc => {
			const id = "review-hook";
			const live = scenario === "custom follow-up" || scenario === "withdraw tagged";
			const receipt = () => rpc.frames.filter(frame => frame.type === "prompt_result" && frame.id === id);
			const notice = (message: string, source = "retry-receipt") =>
				rpc.waitFor(message, frame => frame.source === source && frame.message === message);
			if (live) {
				await rpc.send({ type: "prompt", id: "lead", message: "Hold a provider for receipt tests." });
				expect(await rpc.response("lead")).toMatchObject({ success: true });
				await notice("receipt-provider", "binding-held");
			}
			await rpc.send({ type: "prompt", id, message: `receipt ${scenario}` });
			let beforeRelease = 0;
			let acknowledgedBeforeRelease = false;
			if (scenario === "late admission") {
				await notice("receipt-admission", "binding-held");
				await rpc.signal("receipt-admission-release");
				await notice("receipt-provider", "binding-held");
				await rpc.signal("receipt-fence");
				await notice("fence");
				acknowledgedBeforeRelease = rpc.frames.some(frame => frame.type === "response" && frame.id === id);
				beforeRelease = receipt().length;
			} else if (scenario === "withdraw tagged") {
				await rpc.response(id);
				await rpc.signal("withdraw-receipt");
				await notice("withdrew 1");
				await rpc.signal("receipt-fence");
				await notice("fence");
				beforeRelease = receipt().length;
			} else {
				await rpc.response(id);
			}
			if (live || scenario === "late admission") await rpc.signal("receipt-provider-release");
			const ack = await rpc.response(id);
			if (scenario === "local rewrite") await notice("local command");
			else if (scenario === "delete rewrite") await rpc.result(id);
			else if (scenario === "custom follow-up") {
				const provider = await notice("custom follow-up reached provider");
				await rpc.waitFor(
					"custom follow-up turn end",
					frame => frame.type === "agent_end" && rpc.frames.indexOf(frame) > rpc.frames.indexOf(provider),
				);
			} else if (scenario === "late admission") {
				await rpc.waitFor("hook agent end", frame => frame.type === "agent_end");
			}
			if (live) await rpc.result("lead");
			await rpc.finish();
			const outcome = receipt().map(frame => ({
				agentInvoked: frame.agentInvoked,
				status: frame.status,
				afterAck: rpc.frames.indexOf(frame) > rpc.frames.indexOf(ack),
			}));
			expect({
				ack: ack.data,
				acknowledgedBeforeRelease,
				beforeRelease,
				outcome,
				tickets: rpc.frames.find(
					frame => frame.source === "retry-receipt" && String(frame.message).startsWith("ticket stores"),
				)?.message,
			}).toEqual({
				ack: scenario === "local rewrite" ? undefined : { agentInvoked: true },
				acknowledgedBeforeRelease: scenario === "late admission",
				beforeRelease: scenario === "withdraw tagged" ? 1 : 0,
				outcome: [{ status, agentInvoked: true, afterAck: true }],
				tickets: "ticket stores 0",
			});
		});
	},
	TEST_MS,
);
