/**
 * A native RPC `branch` sent while a prompt's run is live leaves that run streaming to its normal end (rpc-mode.ts:
 * "`branch` leaves a live run streaming to its normal yield"). The run goes on in the branch, and its later model
 * requests belong to that branch. The prompt's session binding stops input that has not reached a provider yet. Once
 * the prompt's first request went out, a branch must not stop the run's next request. Input that the original
 * session accepted and that no provider received yet stays with that session: a follow-up queued there, a prompt
 * whose run waits for its first credential, and a native `/retry` continuation in the same wait.
 *
 * The child (fixtures/input-session-binding-branch-rpc-agent.ts) runs RPC mode over a real SDK session. This file
 * serves its model on a loopback Anthropic gateway, so each request goes through the SDK's own stream guard. The
 * child's one tool holds its result until this file creates the tool release file. In its credential modes the child
 * also holds the first credential lookup of its agent loop until this file creates the credential release file.
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import type { RpcCommand, RpcPromptStatus, RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { isRecord, readJsonl, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import {
	type MessagesRequest,
	streamedAnswer,
	textOf,
	toolCallAnswer,
	toolResultOf,
	waitForFile,
} from "./helpers/input-session-rpc";

type Frame = Record<string, unknown>;
type FixtureMode =
	| "hold-unanswered-credentials"
	| "hold-credentials"
	| "retry-hold-credentials"
	| "hold-follow-up-at-wire"
	| "retry-hold-preparation"
	| "retry-hold-compaction"
	| "retry-hold-compaction-hook";

// The fixture's names for its held tool, its release files and its second seeded question.
const HELD_TOOL = "held_lookup";
const RELEASE_FILE = "release-held-lookup";
const CREDENTIALS_HELD_FILE = "credentials-held";
const CREDENTIALS_RELEASE_FILE = "release-credentials";
const SECOND_SEEDED_QUESTION = "Which ledger rows close this week?";
// The fixture's held tool result.
const LEDGER_RESULT = "ledger row 7 is balanced";

const PROMPT = "Check ledger row 7 with held_lookup, then report it.";
const FINAL_TEXT = "Ledger row 7 balances after the lookup.";
const FIRST_CALL = "toolu_1";
const FOLLOW_UP = "Afterwards also list ledger row 9 for the audit.";
const FOLLOW_UP_REPLY = "Ledger row 9 is listed for the audit.";
const CREDENTIAL_PROMPT = "Summarize ledger row 3 from the notes.";
const CREDENTIAL_REPLY = "Ledger row 3 was closed on Monday.";
const RETRY_REPLY = "Retried answer: rows 2 and 5 close this week.";
const WAIT_MS = 15_000;
const TEST_MS = 60_000;

interface GatewayRequest {
	body: MessagesRequest;
	/** The provider session the request names, from its header or its metadata. */
	session: string | null;
}

interface Gateway extends AsyncDisposable {
	origin: string;
	/** The run's own requests (they declare the held tool), oldest first. */
	main: GatewayRequest[];
	/** The raw body of every `/v1/messages` request, the run's own and any other. */
	bodies: string[];
	/** Every other request, for the failure trace. */
	side: string[];
}

function sessionOf(request: Request, body: MessagesRequest): string | null {
	const header = request.headers.get("x-claude-code-session-id");
	if (header) return header;
	const metadata: unknown = Reflect.get(body, "metadata");
	const userId = isRecord(metadata) ? metadata.user_id : undefined;
	if (typeof userId !== "string") return null;
	try {
		const parsed: unknown = JSON.parse(userId);
		return isRecord(parsed) && typeof parsed.session_id === "string" ? parsed.session_id : null;
	} catch {
		return null;
	}
}

function textAnswer(turn: number, text: string): Response {
	return streamedAnswer(turn, { type: "text", text: "" }, [{ type: "text_delta", text }], "end_turn");
}

/** The run's first request calls the held tool, its second gets {@link FINAL_TEXT}, any later one `later`. */
function toolRun(later = FINAL_TEXT): (turn: number) => Response {
	return turn => {
		if (turn === 1) return toolCallAnswer(1, HELD_TOOL, {});
		return textAnswer(turn, turn === 2 ? FINAL_TEXT : later);
	};
}

/** Answers the run's `n`th request with `reply(n)`; any other request with a plain text. */
function openGateway(reply: (turn: number) => Response): Gateway {
	const main: GatewayRequest[] = [];
	const bodies: string[] = [];
	const side: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method !== "POST" || url.pathname !== "/v1/messages") {
				side.push(`${request.method} ${url.pathname}`);
				return new Response("not served", { status: 404 });
			}
			const raw = await request.text();
			bodies.push(raw);
			const body = JSON.parse(raw) as MessagesRequest;
			if (!body.tools?.some(tool => tool.name === HELD_TOOL)) {
				side.push(`POST ${url.pathname} without ${HELD_TOOL}`);
				return textAnswer(100 + side.length, "side reply");
			}
			main.push({ body, session: sessionOf(request, body) });
			return reply(main.length);
		},
	});
	return {
		origin: `http://127.0.0.1:${server.port}`,
		main,
		bodies,
		side,
		[Symbol.asyncDispose]: async () => {
			await server.stop(true);
		},
	};
}

interface BranchRpc {
	directory: string;
	frames: Frame[];
	send: (command: RpcCommand) => Promise<void>;
	response: (id: string) => Promise<Frame>;
	waitFor: (description: string, match: (frame: Frame) => boolean) => Promise<Frame>;
	state: () => Promise<RpcSessionState>;
	/** Waits for the fixture to create `file` in the working directory. */
	awaitFile: (file: string) => Promise<void>;
	/**
	 * Reads every frame the fixture wrote so far (a state response follows them), then creates `file`. Returns how
	 * many frames came before the release.
	 */
	releaseAfterDrain: (file: string) => Promise<number>;
	/** The first `session_settled` frame written after the first `mark` frames. */
	settledAfter: (mark: number) => Promise<Frame>;
	finish: () => Promise<void>;
}

async function withBranchRpc(
	gateway: Gateway,
	mode: FixtureMode | undefined,
	run: (rpc: BranchRpc) => Promise<void>,
): Promise<void> {
	await using dir = await TempDir.create("@omp-rpc-branch-binding-");
	const directory = dir.path();
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "fixtures", "input-session-binding-branch-rpc-agent.ts"),
			gateway.origin,
			...(mode ? [mode] : []),
		],
		{
			cwd: directory,
			env: {
				...Bun.env,
				HOME: directory,
				TMPDIR: directory,
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				// The gateway is on loopback: no proxy may sit between the child and it.
				NO_PROXY: "127.0.0.1,localhost",
				no_proxy: "127.0.0.1,localhost",
			},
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
	const send = async (command: RpcCommand) => {
		child.stdin.write(`${JSON.stringify(command)}\n`);
		await withTimeout(Promise.resolve(child.stdin.flush()), WAIT_MS, "RPC input did not flush");
	};
	const response = (id: string) => waitFor(`response ${id}`, frame => frame.type === "response" && frame.id === id);
	let stateCount = 0;
	const state = async () => {
		const id = `branch-state-${++stateCount}`;
		await send({ type: "get_state", id });
		const frame = await response(id);
		expect(frame).toMatchObject({ success: true });
		return frame.data as RpcSessionState;
	};
	const rpc: BranchRpc = {
		directory,
		frames,
		send,
		response,
		waitFor,
		state,
		awaitFile: file =>
			withTimeout(waitForFile(path.join(directory, file)), WAIT_MS, `The fixture did not create ${file}`),
		releaseAfterDrain: async file => {
			await state();
			const mark = frames.length;
			await Bun.write(path.join(directory, file), "");
			return mark;
		},
		settledAfter: mark =>
			waitFor(`session_settled after frame ${mark}`, frame => {
				return frame.type === "session_settled" && frames.indexOf(frame) >= mark;
			}),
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
		await waitFor("ready", frame => frame.type === "ready", 30_000);
		await run(rpc);
	} catch (cause) {
		const traced: Record<string, true> = {
			response: true,
			prompt_result: true,
			notice: true,
			extension_error: true,
			tool_execution_start: true,
			tool_execution_end: true,
			queue_update: true,
			agent_end: true,
			auto_retry_start: true,
			auto_retry_end: true,
			session_settled: true,
		};
		const trace = frames.flatMap(({ type, id, command, success, status, error, message, toolName, followUp }) =>
			traced[String(type)] ? [{ type, id, command, success, status, error, message, toolName, followUp }] : [],
		);
		const requests = gateway.main.map(({ session, body }) => ({ session, messages: body.messages.length }));
		throw new Error(
			`${String(cause)}\nRPC frames: ${JSON.stringify(trace)}\nGateway: ${JSON.stringify({ requests, side: gateway.side })}`,
			{ cause },
		);
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await withTimeout(child.exited, WAIT_MS, "RPC fixture did not stop");
	}
}

function journalFile(state: RpcSessionState): string {
	if (!state.sessionFile) throw new Error("RPC returned no session file");
	return state.sessionFile;
}

/** Drain the subprocess so duplicates after settlement also count as failures. */
async function finishPrompt(rpc: BranchRpc, id: string, status: RpcPromptStatus, settled: Frame): Promise<void> {
	await rpc.finish();
	const receipts = rpc.frames.filter(
		frame => frame.id === id && (frame.type === "response" || frame.type === "prompt_result"),
	);
	expect(receipts).toMatchObject([
		{ type: "response", command: "prompt", success: true },
		{ type: "prompt_result", agentInvoked: true, status },
	]);
	expect(receipts).toHaveLength(2);
	expect(rpc.frames.indexOf(receipts[1]!)).toBeLessThan(rpc.frames.indexOf(settled));
}

/** The held tool's result in `request`: its text and whether it is marked as an error. */
function heldResultOf(request: GatewayRequest | undefined): { text: string; isError: boolean } | undefined {
	const block = toolResultOf(request?.body, FIRST_CALL);
	return block && { text: textOf(block), isError: block.is_error === true };
}

const HELD_RESULT = { text: expect.stringContaining(LEDGER_RESULT), isError: false };

/** The 1-based numbers of the run's requests whose messages carry `text`. */
function requestsCarrying(gateway: Gateway, text: string): number[] {
	return gateway.main.flatMap((request, index) => (textOf(request.body.messages).includes(text) ? [index + 1] : []));
}

/** Starts the prompt and returns once the held tool runs, the prompt is acknowledged and one request went out. */
async function startHeldRun(rpc: BranchRpc, gateway: Gateway, id: string): Promise<void> {
	await rpc.send({ type: "prompt", id, message: PROMPT });
	expect(await rpc.response(id)).toMatchObject({ success: true });
	await rpc.waitFor(`${HELD_TOOL} start`, frame => {
		return frame.type === "tool_execution_start" && frame.toolName === HELD_TOOL;
	});
	expect(gateway.main).toHaveLength(1);
}

/** Branches at the newest user entry whose text holds `text`; returns the response and the selected journal. */
async function branchAt(
	rpc: BranchRpc,
	text: string,
): Promise<{ branch: { success: unknown; cancelled: unknown }; file: string }> {
	await rpc.send({ type: "get_branch_messages", id: "branch-points" });
	const points = await rpc.response("branch-points");
	expect(points).toMatchObject({ success: true });
	const listed = isRecord(points.data) && Array.isArray(points.data.messages) ? points.data.messages : [];
	const target = listed.findLast(
		(entry: unknown): entry is { entryId: string; text: string } =>
			isRecord(entry) &&
			typeof entry.entryId === "string" &&
			typeof entry.text === "string" &&
			entry.text.includes(text),
	);
	if (!target) throw new Error(`No branch point holds ${JSON.stringify(text)}: ${JSON.stringify(listed)}`);
	await rpc.send({ type: "branch", id: "live-branch", entryId: target.entryId });
	const branched = await rpc.response("live-branch");
	const file = journalFile(await rpc.state());
	return {
		branch: { success: branched.success, cancelled: isRecord(branched.data) ? branched.data.cancelled : undefined },
		file,
	};
}

test(
	"keeps a live run's next provider request after an RPC branch while its tool is held",
	async () => {
		await using gateway = openGateway(toolRun());
		await withBranchRpc(gateway, undefined, async rpc => {
			const original = await rpc.state();
			const originalFile = journalFile(original);
			await startHeldRun(rpc, gateway, "branch-run");

			const branched = await branchAt(rpc, PROMPT);
			const requestsAtBranch = gateway.main.length;

			// The second request can only follow the tool result, which waits for this release.
			const mark = await rpc.releaseAfterDrain(RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			const [first, second] = gateway.main;
			expect({
				branch: branched.branch,
				movedToNewJournal: branched.file !== originalFile,
				requestsAtBranch,
				firstRequestSession: first?.session,
				providerRequests: gateway.main.length,
				heldResult: heldResultOf(second),
			}).toEqual({
				branch: { success: true, cancelled: false },
				movedToNewJournal: true,
				requestsAtBranch: 1,
				firstRequestSession: original.sessionId,
				providerRequests: 2,
				heldResult: HELD_RESULT,
			});

			await finishPrompt(rpc, "branch-run", "completed", settled);
			const branchedJournal = await Bun.file(branched.file).text();
			const originalJournal = await Bun.file(originalFile).text();
			expect({
				branchedHoldsFinal: branchedJournal.includes(FINAL_TEXT),
				originalHoldsFinal: originalJournal.includes(FINAL_TEXT),
			}).toEqual({ branchedHoldsFinal: true, originalHoldsFinal: false });
		});
	},
	TEST_MS,
);

test(
	"control: completes the same held run with two provider requests when no branch is sent",
	async () => {
		await using gateway = openGateway(toolRun());
		await withBranchRpc(gateway, undefined, async rpc => {
			const original = await rpc.state();
			const originalFile = journalFile(original);
			await startHeldRun(rpc, gateway, "plain-run");

			const mark = await rpc.releaseAfterDrain(RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			const [first, second] = gateway.main;
			expect({
				firstRequestSession: first?.session,
				providerRequests: gateway.main.length,
				heldResult: heldResultOf(second),
			}).toEqual({
				firstRequestSession: original.sessionId,
				providerRequests: 2,
				heldResult: HELD_RESULT,
			});

			await finishPrompt(rpc, "plain-run", "completed", settled);
			expect((await Bun.file(originalFile).text()).includes(FINAL_TEXT)).toBe(true);
		});
	},
	TEST_MS,
);

/** Queues {@link FOLLOW_UP} behind the held run; returns its acknowledgement and whether A's queue showed it. */
async function queueFollowUp(rpc: BranchRpc, originalFile: string): Promise<{ ack: unknown; queuedInA: boolean }> {
	await rpc.send({ type: "follow_up", id: "queued-follow-up", message: FOLLOW_UP });
	const ack = await rpc.response("queued-follow-up");
	// The state response follows every frame the follow-up wrote, its queue update included.
	const selected = journalFile(await rpc.state());
	const queued = rpc.frames.some(
		frame =>
			frame.type === "queue_update" &&
			Array.isArray(frame.followUp) &&
			frame.followUp.some(entry => typeof entry === "string" && entry.includes(FOLLOW_UP)),
	);
	return { ack: ack.success, queuedInA: queued && selected === originalFile };
}

test(
	"keeps a follow-up queued in the original session out of the live run after an RPC branch",
	async () => {
		await using gateway = openGateway(toolRun(FOLLOW_UP_REPLY));
		await withBranchRpc(gateway, undefined, async rpc => {
			const originalFile = journalFile(await rpc.state());
			await startHeldRun(rpc, gateway, "opener");
			const followUp = await queueFollowUp(rpc, originalFile);

			const branched = await branchAt(rpc, PROMPT);
			const requestsAtBranch = gateway.main.length;

			const mark = await rpc.releaseAfterDrain(RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				followUp,
				branch: branched.branch,
				movedToNewJournal: branched.file !== originalFile,
				requestsAtBranch,
				providerRequests: gateway.main.length,
				heldResult: heldResultOf(gateway.main[1]),
				requestsCarryingFollowUp: requestsCarrying(gateway, FOLLOW_UP),
				anyBodyCarriesFollowUp: gateway.bodies.some(body => body.includes(FOLLOW_UP)),
			}).toEqual({
				followUp: { ack: true, queuedInA: true },
				branch: { success: true, cancelled: false },
				movedToNewJournal: true,
				requestsAtBranch: 1,
				providerRequests: 2,
				heldResult: HELD_RESULT,
				requestsCarryingFollowUp: [],
				anyBodyCarriesFollowUp: false,
			});

			await finishPrompt(rpc, "opener", "completed", settled);
			const branchedJournal = await Bun.file(branched.file).text();
			expect({
				branchedHoldsFinal: branchedJournal.includes(FINAL_TEXT),
				branchedHoldsFollowUp: branchedJournal.includes(FOLLOW_UP),
			}).toEqual({ branchedHoldsFinal: true, branchedHoldsFollowUp: false });
		});
	},
	TEST_MS,
);

test(
	"control: delivers the same queued follow-up as a third provider request when no branch is sent",
	async () => {
		await using gateway = openGateway(toolRun(FOLLOW_UP_REPLY));
		await withBranchRpc(gateway, undefined, async rpc => {
			const originalFile = journalFile(await rpc.state());
			await startHeldRun(rpc, gateway, "opener");
			const followUp = await queueFollowUp(rpc, originalFile);

			const mark = await rpc.releaseAfterDrain(RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				followUp,
				providerRequests: gateway.main.length,
				heldResult: heldResultOf(gateway.main[1]),
				requestsCarryingFollowUp: requestsCarrying(gateway, FOLLOW_UP),
			}).toEqual({
				followUp: { ack: true, queuedInA: true },
				providerRequests: 3,
				heldResult: HELD_RESULT,
				requestsCarryingFollowUp: [3],
			});

			await finishPrompt(rpc, "opener", "completed", settled);
			const originalJournal = await Bun.file(originalFile).text();
			expect({
				originalHoldsFollowUp: originalJournal.includes(FOLLOW_UP),
				originalHoldsFollowUpReply: originalJournal.includes(FOLLOW_UP_REPLY),
			}).toEqual({ originalHoldsFollowUp: true, originalHoldsFollowUpReply: true });
		});
	},
	TEST_MS,
);

test(
	"sends no provider request for a prompt held at its first credential after an RPC branch to a seeded entry",
	async () => {
		await using gateway = openGateway(turn => textAnswer(turn, CREDENTIAL_REPLY));
		await withBranchRpc(gateway, "hold-credentials", async rpc => {
			const originalFile = journalFile(await rpc.state());
			await rpc.send({ type: "prompt", id: "credential-prompt", message: CREDENTIAL_PROMPT });
			const ack = await rpc.response("credential-prompt");
			await rpc.awaitFile(CREDENTIALS_HELD_FILE);
			const requestsAtHold = gateway.main.length;

			const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);

			const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				ack: ack.success,
				requestsAtHold,
				branch: branched.branch,
				movedToNewJournal: branched.file !== originalFile,
				providerRequests: gateway.main.length,
				anyBodyCarriesPrompt: gateway.bodies.some(body => body.includes(CREDENTIAL_PROMPT)),
			}).toEqual({
				ack: true,
				requestsAtHold: 0,
				branch: { success: true, cancelled: false },
				movedToNewJournal: true,
				providerRequests: 0,
				anyBodyCarriesPrompt: false,
			});

			await finishPrompt(rpc, "credential-prompt", "aborted", settled);
			const branchedJournal = await Bun.file(branched.file).text();
			expect({
				branchedHoldsPrompt: branchedJournal.includes(CREDENTIAL_PROMPT),
				branchedHoldsReply: branchedJournal.includes(CREDENTIAL_REPLY),
			}).toEqual({ branchedHoldsPrompt: false, branchedHoldsReply: false });
		});
	},
	TEST_MS,
);

test(
	"control: delivers the prompt held at its first credential in the original session when no branch is sent",
	async () => {
		await using gateway = openGateway(turn => textAnswer(turn, CREDENTIAL_REPLY));
		await withBranchRpc(gateway, "hold-credentials", async rpc => {
			const originalFile = journalFile(await rpc.state());
			await rpc.send({ type: "prompt", id: "credential-prompt", message: CREDENTIAL_PROMPT });
			const ack = await rpc.response("credential-prompt");
			await rpc.awaitFile(CREDENTIALS_HELD_FILE);
			const requestsAtHold = gateway.main.length;

			const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				ack: ack.success,
				requestsAtHold,
				providerRequests: gateway.main.length,
				requestsCarryingPrompt: requestsCarrying(gateway, CREDENTIAL_PROMPT),
			}).toEqual({
				ack: true,
				requestsAtHold: 0,
				providerRequests: 1,
				requestsCarryingPrompt: [1],
			});

			await finishPrompt(rpc, "credential-prompt", "completed", settled);
			const originalJournal = await Bun.file(originalFile).text();
			expect({
				originalHoldsPrompt: originalJournal.includes(CREDENTIAL_PROMPT),
				originalHoldsReply: originalJournal.includes(CREDENTIAL_REPLY),
			}).toEqual({ originalHoldsPrompt: true, originalHoldsReply: true });
		});
	},
	TEST_MS,
);

/** The text of the last user turn `request` sends. */
function lastUserText(request: GatewayRequest | undefined): string {
	const users = request?.body.messages.filter(message => message.role === "user") ?? [];
	return textOf(users.at(-1)?.content);
}

test(
	"sends no provider request for a native /retry held at its first credential after an RPC branch to a seeded entry",
	async () => {
		await using gateway = openGateway(turn => textAnswer(turn, RETRY_REPLY));
		await withBranchRpc(gateway, "retry-hold-credentials", async rpc => {
			const originalFile = journalFile(await rpc.state());
			await rpc.send({ type: "prompt", id: "manual-retry", message: "/retry" });
			const ack = await rpc.response("manual-retry");
			await rpc.awaitFile(CREDENTIALS_HELD_FILE);
			const requestsAtHold = gateway.bodies.length;

			const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);

			const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				ack: { success: ack.success, agentInvoked: isRecord(ack.data) ? ack.data.agentInvoked : undefined },
				requestsAtHold,
				branch: branched.branch,
				movedToNewJournal: branched.file !== originalFile,
				providerRequests: gateway.bodies.length,
			}).toEqual({
				ack: { success: true, agentInvoked: true },
				requestsAtHold: 0,
				branch: { success: true, cancelled: false },
				movedToNewJournal: true,
				providerRequests: 0,
			});

			await finishPrompt(rpc, "manual-retry", "aborted", settled);
			expect(gateway.bodies).toHaveLength(0);
			expect((await Bun.file(branched.file).text()).includes(RETRY_REPLY)).toBe(false);
		});
	},
	TEST_MS,
);

test(
	"control: retries the seeded failed reply with native /retry when no branch is sent",
	async () => {
		await using gateway = openGateway(turn => textAnswer(turn, RETRY_REPLY));
		await withBranchRpc(gateway, "retry-hold-credentials", async rpc => {
			const originalFile = journalFile(await rpc.state());
			await rpc.send({ type: "prompt", id: "manual-retry", message: "/retry" });
			const ack = await rpc.response("manual-retry");
			await rpc.awaitFile(CREDENTIALS_HELD_FILE);
			const requestsAtHold = gateway.bodies.length;

			const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
			const settled = await rpc.settledAfter(mark);
			expect({
				ack: { success: ack.success, agentInvoked: isRecord(ack.data) ? ack.data.agentInvoked : undefined },
				requestsAtHold,
				providerRequests: gateway.bodies.length,
				retriedQuestion: lastUserText(gateway.main[0]).includes(SECOND_SEEDED_QUESTION),
			}).toEqual({
				ack: { success: true, agentInvoked: true },
				requestsAtHold: 0,
				providerRequests: 1,
				retriedQuestion: true,
			});

			await finishPrompt(rpc, "manual-retry", "completed", settled);
			expect(gateway.bodies).toHaveLength(1);
			const seededQuestions: Frame[] = [];
			for await (const entry of readJsonl<unknown>(Bun.file(originalFile).stream())) {
				if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
				if (entry.message.role === "user" && textOf(entry.message.content).trim() === SECOND_SEEDED_QUESTION) {
					seededQuestions.push(entry.message);
				}
			}
			expect(seededQuestions).toHaveLength(1);
			expect((await Bun.file(originalFile).text()).includes(RETRY_REPLY)).toBe(true);
		});
	},
	TEST_MS,
);

for (const { name, branch, wireRequests, followUpRequests } of [
	{
		name: "does not make a replacement request when the follow-up loses its journal during the wire hold",
		branch: true,
		wireRequests: 2,
		followUpRequests: [],
	},
	{
		name: "sends the same follow-up when its journal survives the wire hold",
		branch: false,
		wireRequests: 3,
		followUpRequests: [3],
	},
]) {
	test(
		name,
		async () => {
			await using gateway = openGateway(toolRun(FOLLOW_UP_REPLY));
			await withBranchRpc(gateway, "hold-follow-up-at-wire", async rpc => {
				const originalFile = journalFile(await rpc.state());
				await startHeldRun(rpc, gateway, "opener");
				expect(await queueFollowUp(rpc, originalFile)).toEqual({ ack: true, queuedInA: true });
				await rpc.releaseAfterDrain(RELEASE_FILE);
				await rpc.awaitFile("follow-up-wire-held");
				expect(gateway.main).toHaveLength(2);
				expect(heldResultOf(gateway.main[1])).toEqual(HELD_RESULT);
				expect(gateway.bodies.some(body => body.includes(FOLLOW_UP))).toBe(false);
				let selectedFile = originalFile;
				if (branch) {
					const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);
					expect(branched.branch).toEqual({ success: true, cancelled: false });
					selectedFile = branched.file;
					expect(selectedFile).not.toBe(originalFile);
				}
				const mark = await rpc.releaseAfterDrain("release-follow-up-wire");
				const settled = await rpc.settledAfter(mark);
				await finishPrompt(rpc, "opener", "completed", settled);
				expect(gateway.bodies).toHaveLength(wireRequests);
				expect(requestsCarrying(gateway, FOLLOW_UP)).toEqual(followUpRequests);
				const selectedJournal = await Bun.file(selectedFile).text();
				expect(selectedJournal.includes(FOLLOW_UP)).toBe(!branch);
				expect(selectedJournal.includes(FOLLOW_UP_REPLY)).toBe(!branch);
			});
		},
		TEST_MS,
	);
}

for (const branch of [false, true]) {
	test(
		`native /retry ${branch ? "drops" : "replays"} the tool batch held in preparation`,
		async () => {
			await using gateway = openGateway(turn => textAnswer(turn, RETRY_REPLY));
			await withBranchRpc(gateway, "retry-hold-preparation", async rpc => {
				const originalFile = journalFile(await rpc.state());
				await rpc.send({ type: "prompt", id: "replay-retry", message: "/retry" });
				expect((await rpc.response("replay-retry")).success).toBe(true);
				await rpc.awaitFile("retry-preparation-held");
				expect(gateway.bodies).toHaveLength(0);
				let selectedFile = originalFile;
				if (branch) {
					const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);
					expect(branched.branch).toEqual({ success: true, cancelled: false });
					selectedFile = branched.file;
					expect(selectedFile).not.toBe(originalFile);
				}
				const mark = await rpc.releaseAfterDrain("release-retry-preparation");
				const settled = await rpc.settledAfter(mark);
				const toolRan = await Bun.file(path.join(rpc.directory, "retried-lookup-executed")).exists();
				expect(toolRan).toBe(!branch);
				await finishPrompt(rpc, "replay-retry", branch ? "aborted" : "completed", settled);
				expect(gateway.bodies).toHaveLength(branch ? 0 : 1);
				const selectedJournal = await Bun.file(selectedFile).text();
				expect(selectedJournal.includes(LEDGER_RESULT)).toBe(!branch);
				expect(selectedJournal.includes(RETRY_REPLY)).toBe(!branch);
			});
		},
		TEST_MS,
	);
}

for (const branch of [false, true]) {
	test(
		`keeps mid-run replay compaction with its originating journal (branch: ${branch})`,
		async () => {
			await using gateway = openGateway(turn => textAnswer(turn, RETRY_REPLY));
			await withBranchRpc(gateway, "retry-hold-compaction", async rpc => {
				const originalFile = journalFile(await rpc.state());
				await rpc.send({ type: "prompt", id: "compact-replay", message: "/retry" });
				expect((await rpc.response("compact-replay")).success).toBe(true);
				await rpc.awaitFile("retry-compaction-held");
				expect(gateway.bodies).toHaveLength(0);
				let selectedFile = originalFile;
				if (branch) {
					const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);
					expect(branched.branch).toEqual({ success: true, cancelled: false });
					selectedFile = branched.file;
					expect(selectedFile).not.toBe(originalFile);
				}
				const mark = await rpc.releaseAfterDrain("release-retry-compaction");
				const settled = await rpc.settledAfter(mark);
				const selected = await Bun.file(selectedFile).text();
				expect(selected.includes('"toolCallId":"call_retry_lookup"')).toBe(!branch);
				expect(selected.includes('"type":"compaction"')).toBe(!branch);
				await finishPrompt(rpc, "compact-replay", branch ? "aborted" : "completed", settled);
				if (branch) expect(gateway.bodies).toEqual([]);
				else expect(gateway.bodies.length).toBeGreaterThan(0);
			});
		},
		TEST_MS,
	);
}

for (const branch of [false, true]) {
	test(
		`keeps compaction hook after replay persistence with its journal (branch: ${branch})`,
		async () => {
			await using gateway = openGateway(turn => textAnswer(turn, RETRY_REPLY));
			await withBranchRpc(gateway, "retry-hold-compaction-hook", async rpc => {
				const originalFile = journalFile(await rpc.state());
				await rpc.send({ type: "prompt", id: "compact-replay-hook", message: "/retry" });
				expect((await rpc.response("compact-replay-hook")).success).toBe(true);
				await rpc.awaitFile("retry-compaction-hook-held");
				expect(await Bun.file(originalFile).text()).toContain("ledger row 7 is balanced");
				expect(gateway.bodies).toEqual([]);
				let selectedFile = originalFile;
				if (branch) {
					const branched = await branchAt(rpc, SECOND_SEEDED_QUESTION);
					expect(branched.branch).toEqual({ success: true, cancelled: false });
					selectedFile = branched.file;
					expect(selectedFile).not.toBe(originalFile);
				}
				const mark = await rpc.releaseAfterDrain("release-retry-compaction-hook");
				const settled = await rpc.settledAfter(mark);
				if (branch) expect(gateway.bodies).toEqual([]);
				else
					expect(
						gateway.side.filter(call => call === "POST /v1/messages without held_lookup").length,
					).toBeGreaterThan(0);
				const selected = await Bun.file(selectedFile).text();
				expect(selected.includes('"type":"compaction"')).toBe(!branch);
				expect(selected.includes('"toolCallId":"call_retry_lookup"')).toBe(!branch);
				await finishPrompt(rpc, "compact-replay-hook", branch ? "aborted" : "completed", settled);
			});
		},
		TEST_MS,
	);
}

// Native RPC review controls.
const UNANSWERED_BRANCH_POINT = "Which notes should we review next?";

async function journalMessages(file: string): Promise<{ role: unknown; text: string }[]> {
	const messages = [];
	for await (const entry of readJsonl<unknown>(Bun.file(file).stream())) {
		if (isRecord(entry) && entry.type === "message" && isRecord(entry.message)) {
			messages.push({ role: entry.message.role, text: textOf(entry.message.content).trim() });
		}
	}
	return messages;
}

for (const reopen of [false, true]) {
	test(
		`RPC review: held opener completes once ${reopen ? "after reopening the active session" : "without reopening the session"}`,
		async () => {
			await using gateway = openGateway(turn => textAnswer(turn, CREDENTIAL_REPLY));
			await withBranchRpc(gateway, "hold-credentials", async rpc => {
				const original = await rpc.state();
				const originalFile = journalFile(original);
				const id = "held-opener";
				await rpc.send({ type: "prompt", id, message: CREDENTIAL_PROMPT });
				expect(await rpc.response(id)).toMatchObject({ success: true });
				await rpc.awaitFile(CREDENTIALS_HELD_FILE);
				if (reopen) {
					await rpc.send({
						type: "open_session",
						id: "reopen-active",
						sessionId: original.sessionId,
						sessionDir: path.dirname(originalFile),
					});
					expect(await rpc.response("reopen-active")).toMatchObject({
						success: true,
						data: { cancelled: false, sessionId: original.sessionId, sessionFile: originalFile },
					});
				}
				expect(await rpc.state()).toMatchObject({ sessionFile: originalFile, isSettled: false });
				expect(gateway.bodies).toHaveLength(0);
				const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
				const settled = await rpc.settledAfter(mark);
				expect(await rpc.state()).toMatchObject({ sessionFile: originalFile, sessionId: original.sessionId });
				await finishPrompt(rpc, id, "completed", settled);
				expect(gateway.bodies).toHaveLength(1);
				expect(gateway.main[0]?.session).toBe(original.sessionId);
				expect(lastUserText(gateway.main[0])).toContain(CREDENTIAL_PROMPT);
				expect((await journalMessages(originalFile)).slice(-2)).toEqual([
					{ role: "user", text: CREDENTIAL_PROMPT },
					{ role: "assistant", text: CREDENTIAL_REPLY },
				]);
			});
		},
		TEST_MS,
	);
}

for (const retryEnabled of [false, true]) {
	test(
		`RPC review: stale opener aborts before POST with automatic retry ${retryEnabled ? "enabled" : "disabled"}`,
		async () => {
			await using gateway = openGateway(turn => textAnswer(turn, CREDENTIAL_REPLY));
			await withBranchRpc(gateway, "hold-unanswered-credentials", async rpc => {
				const original = await rpc.state();
				await rpc.send({ type: "set_auto_retry", id: "configure-retry", enabled: retryEnabled });
				expect(await rpc.response("configure-retry")).toMatchObject({ success: true });
				const id = "stale-opener";
				await rpc.send({ type: "prompt", id, message: CREDENTIAL_PROMPT });
				expect(await rpc.response(id)).toMatchObject({ success: true });
				await rpc.awaitFile(CREDENTIALS_HELD_FILE);
				const branched = await branchAt(rpc, UNANSWERED_BRANCH_POINT);
				expect(branched.branch).toEqual({ success: true, cancelled: false });
				expect(branched.file).not.toBe(journalFile(original));
				const branchMessages = await journalMessages(branched.file);
				expect(branchMessages.at(-1)).toEqual({ role: "user", text: SECOND_SEEDED_QUESTION });
				expect(gateway.bodies).toHaveLength(0);

				const mark = await rpc.releaseAfterDrain(CREDENTIALS_RELEASE_FILE);
				const settled = await rpc.settledAfter(mark);
				expect(await rpc.state()).toMatchObject({ sessionFile: branched.file, isSettled: true });
				await rpc.finish();
				const receipts = rpc.frames.filter(
					frame => frame.id === id && (frame.type === "response" || frame.type === "prompt_result"),
				);
				expect({
					retryEvents: rpc.frames.flatMap(frame => {
						return frame.type === "auto_retry_start" || frame.type === "auto_retry_end" ? [frame.type] : [];
					}),
					providerPosts: gateway.bodies.length,
					lastProviderUser: lastUserText(gateway.main.at(-1)).trim(),
					receipts: receipts.map(({ type, success, agentInvoked, status }) => ({
						type,
						success,
						agentInvoked,
						status,
					})),
				}).toEqual({
					retryEvents: [],
					providerPosts: 0,
					lastProviderUser: "",
					receipts: [
						{ type: "response", success: true, agentInvoked: undefined, status: undefined },
						{ type: "prompt_result", success: undefined, agentInvoked: true, status: "aborted" },
					],
				});
				expect(rpc.frames.indexOf(receipts[1]!)).toBeLessThan(rpc.frames.indexOf(settled));
				expect(await journalMessages(branched.file)).toEqual(branchMessages);
			});
		},
		TEST_MS,
	);
}
