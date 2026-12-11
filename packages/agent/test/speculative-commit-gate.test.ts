import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import { SpeculativeOperationCoordinator } from "@oh-my-pi/pi-agent-core/speculative-execution";
import type {
	AgentContext,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	SpeculativeChildHandle,
	ToolSpeculationAssessment,
} from "@oh-my-pi/pi-agent-core/types";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createAssistantMessage, createUserMessage, refusalOwner, refusalResponse } from "./helpers";

const schema = type({ path: "string" });

interface CommitGateHarness {
	tool: AgentTool<typeof schema>;
	coordinator: SpeculativeOperationCoordinator;
	file: { content: string; version: number };
	speculativeExecutions: string[];
	ordinaryExecutions: string[];
}

function setup(): CommitGateHarness {
	// Simulated versioned file: the speculative read snapshots content+digest
	// at execution time; host validation compares the snapshot digest against
	// the live version, vetoing when the file changed after execution.
	const file = { content: "parent-content", version: 1 };
	const speculativeExecutions: string[] = [];
	const ordinaryExecutions: string[] = [];
	const tool: AgentTool<typeof schema> = {
		name: "read",
		label: "Read",
		description: "Versioned file read for commit-gate tests",
		parameters: schema,
		speculation: {
			finalized: {
				assess: ({ args }) =>
					typeof args.path === "string"
						? {
								eligible: true,
								effect: {
									kind: "local_read",
									resources: [{ scheme: "file", path: args.path, access: "read" }],
								},
							}
						: { eligible: false, reason: "path must be a string" },
				async execute({ args }) {
					speculativeExecutions.push(String(args.path));
					return {
						kind: "result",
						result: { content: [{ type: "text", text: `${file.content}#v${file.version}` }] },
						isError: false,
					};
				},
			},
		},
		async execute(_toolCallId, args) {
			ordinaryExecutions.push(args.path);
			return { content: [{ type: "text", text: `${file.content}#v${file.version}` }] };
		},
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
	const loopConfig: AgentLoopConfig = {
		model: createMockModel({ responses: [] }).model,
		convertToLlm: messages =>
			messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
	};
	const coordinator = new SpeculativeOperationCoordinator(
		{
			enabled: true,
			host: {
				authorize: () => ({ allowed: true }),
				validate: ({ physicalOutcome }) => {
					const text = physicalOutcome.result.content.find(entry => entry.type === "text")?.text ?? "";
					const digest = text.match(/#v(\d+)$/)?.[1];
					if (digest === undefined) return true;
					return Number(digest) === file.version;
				},
			},
		},
		{ context, loopConfig },
	);
	return { tool, coordinator, file, speculativeExecutions, ordinaryExecutions };
}

describe("speculative commit gate", () => {
	it("discards result-dependent children without executing when the parent commit is vetoed", async () => {
		const { tool, coordinator, file, speculativeExecutions, ordinaryExecutions } = setup();
		const parent = await coordinator.admit({
			candidateId: "parent",
			parentToolCallId: "eval-1",
			dependencies: [],
			toolCall: { type: "toolCall", id: "parent-call", name: "read", arguments: { path: "/tmp/parent.txt" } },
			tool,
			source: "eval_shadow",
		});
		await coordinator.finalizeAdmissions();

		const parentOutcome = await parent?.outcome;
		expect(parentOutcome?.kind).toBe("result");

		// Dependent read whose args derive from the parent's speculative result.
		const parentText =
			parentOutcome?.kind === "result"
				? (parentOutcome.result.content.find(entry => entry.type === "text")?.text ?? "")
				: "";
		const childArgs = { path: `/tmp/derived-${parentText}.txt` };
		const child = await coordinator.admit({
			candidateId: "child",
			parentToolCallId: "eval-1",
			dependencies: ["parent"],
			toolCall: { type: "toolCall", id: "child-call", name: "read", arguments: childArgs },
			tool,
			source: "eval_shadow",
		});

		// The file changes after speculative execution but before commit, so
		// host validation vetoes the parent's stale snapshot.
		file.content = "rewritten-content";
		file.version = 2;

		await expect(parent?.commit({ path: "/tmp/parent.txt" })).resolves.toBeUndefined();
		await expect(child?.outcome).rejects.toThrow(/dependency parent/);
		await expect(child?.commit(childArgs)).resolves.toBeUndefined();

		// The dependent must never have touched the derived path: it is
		// discarded on the veto instead of consuming the stale result.
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt"]);

		const fallback = await tool.execute("parent-call", { path: "/tmp/parent.txt" });
		expect(ordinaryExecutions).toEqual(["/tmp/parent.txt"]);
		expect(fallback.content.find(entry => entry.type === "text")?.text).toBe("rewritten-content#v2");
		await coordinator.close("test complete");
	});

	it("runs and claims dependents once their dependencies commit", async () => {
		const { tool, coordinator, speculativeExecutions } = setup();
		const parent = await coordinator.admit({
			candidateId: "parent",
			parentToolCallId: "eval-1",
			dependencies: [],
			toolCall: { type: "toolCall", id: "parent-call", name: "read", arguments: { path: "/tmp/parent.txt" } },
			tool,
			source: "eval_shadow",
		});
		await coordinator.finalizeAdmissions();

		const parentOutcome = await parent?.outcome;
		expect(parentOutcome?.kind).toBe("result");
		const parentText =
			parentOutcome?.kind === "result"
				? (parentOutcome.result.content.find(entry => entry.type === "text")?.text ?? "")
				: "";
		const childArgs = { path: `/tmp/derived-${parentText}.txt` };
		const child = await coordinator.admit({
			candidateId: "child",
			parentToolCallId: "eval-1",
			dependencies: ["parent"],
			toolCall: { type: "toolCall", id: "child-call", name: "read", arguments: childArgs },
			tool,
			source: "eval_shadow",
		});

		// Stable file: the parent commits, which releases the queued dependent.
		const committed = await parent?.commit({ path: "/tmp/parent.txt" });
		expect(committed?.content.find(entry => entry.type === "text")?.text).toBe("parent-content#v1");

		const childOutcome = await child?.outcome;
		expect(childOutcome?.kind).toBe("result");
		const claimed = await child?.commit(childArgs);
		expect(claimed?.content.find(entry => entry.type === "text")?.text).toBe("parent-content#v1");
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt", childArgs.path]);
		// Already-committed fast path: a dependent admitted after its
		// dependency committed starts without waiting for another release.
		const grandchild = await coordinator.admit({
			candidateId: "grandchild",
			parentToolCallId: "eval-1",
			dependencies: ["child"],
			toolCall: {
				type: "toolCall",
				id: "grandchild-call",
				name: "read",
				arguments: { path: "/tmp/grandchild.txt" },
			},
			tool,
			source: "eval_shadow",
		});
		const grandchildOutcome = await grandchild?.outcome;
		expect(grandchildOutcome?.kind).toBe("result");
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt", childArgs.path, "/tmp/grandchild.txt"]);
		await coordinator.close("test complete");
	});
});

describe("speculation uses the captured refusal authority", () => {
	for (const path of ["terminal event", "trailing result"] as const) {
		it.each([
			["Error", new Error("approval's preparation refused")],
			["string", "approval's preparation refused"],
			["undefined", undefined],
		] as const)(
			`does not release speculative work after %s while approval waits on the ${path}`,
			async (_label, refusal) => {
				const { tool, speculativeExecutions, ordinaryExecutions } = setup();
				const { owner, refuse } = refusalOwner();
				const approving = Promise.withResolvers<void>();
				const approve = Promise.withResolvers<void>();
				const message = createAssistantMessage(
					[{ type: "toolCall", id: "approval-parent", name: tool.name, arguments: { path: "/tmp/approved" } }],
					"toolUse",
				);
				const call = message.content[0];
				if (call?.type !== "toolCall") throw new Error("missing parent call");
				const response = refusalResponse(message, path);
				const running = agentLoop(
					[createUserMessage("read after approval")],
					{ systemPrompt: [""], messages: [], tools: [tool] },
					{
						model: createMockModel({ responses: [] }).model,
						convertToLlm: messages => messages as Message[],
						runRefusal: () => owner,
						beforeToolCall: async () => {
							approving.resolve();
							await approve.promise;
						},
						speculativeToolExecution: {
							enabled: true,
							host: { authorize: () => ({ allowed: true, deferBeforeToolCall: true }) },
						},
					},
					undefined,
					() => response,
				)
					.result()
					.then(
						messages => ({ kind: "result" as const, messages }),
						error => ({ kind: "refusal" as const, error }),
					);
				try {
					await approving.promise;
					refuse(refusal);
					approve.resolve();
					const outcome = await running;
					expect(speculativeExecutions).toEqual([]);
					expect(ordinaryExecutions).toEqual([]);
					expect(outcome).toEqual({ kind: "refusal", error: refusal });
					if (outcome.kind === "refusal") expect(outcome.error).toBe(refusal);
				} finally {
					approve.resolve();
					await running;
				}
			},
		);
	}

	for (const boundary of [
		"assessment",
		"authorization",
		"evidence capture",
		"host validation",
		"host commit",
		"dependency release",
	] as const) {
		it(`starts no new execution or commit after refusal during ${boundary}`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { owner, refuse } = refusalOwner();
			const effectsAfterRefusal: string[] = [];
			const executions: string[] = [];
			const commits: string[] = [];
			const gate = async () => {
				entered.resolve();
				await release.promise;
			};
			const tool: AgentTool<typeof schema> = {
				name: "read",
				label: "Read",
				description: "Records speculative execution and commit effects",
				parameters: schema,
				speculation: {
					finalized: {
						async assess({ args }): Promise<ToolSpeculationAssessment> {
							if (boundary === "assessment" && args.path === "/tmp/parent") await gate();
							return { eligible: true, effect: { kind: "pure" } };
						},
						async execute({ toolCall }) {
							executions.push(toolCall.id);
							if (owner.refusal) effectsAfterRefusal.push(`execute ${toolCall.id}`);
							return {
								kind: "result",
								result: { content: [{ type: "text", text: `snapshot ${toolCall.id}` }] },
								isError: false,
							};
						},
						async commit({ toolCall }, outcome) {
							commits.push(toolCall.id);
							if (owner.refusal) effectsAfterRefusal.push(`policy commit ${toolCall.id}`);
							return outcome.result;
						},
					},
				},
				async execute() {
					throw new Error("the coordinator fixture must not use ordinary execution");
				},
			};
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
			const loopConfig: AgentLoopConfig = {
				model: createMockModel({ responses: [] }).model,
				convertToLlm: messages => messages as Message[],
				runRefusal: () => owner,
			};
			const coordinator = new SpeculativeOperationCoordinator(
				{
					enabled: true,
					host: {
						async authorize({ candidateId }) {
							if (owner.refusal) effectsAfterRefusal.push(`authorize ${candidateId}`);
							if (boundary === "authorization" && candidateId === "parent") await gate();
							return { allowed: true };
						},
						async captureEvidence({ candidateId }) {
							if (boundary === "evidence capture" && candidateId === "parent") await gate();
							return true;
						},
						async validate({ candidateId }) {
							if (boundary === "host validation" && candidateId === "parent") await gate();
							return true;
						},
						async commit({ candidateId, physicalOutcome }, commitDefault) {
							if (owner.refusal) effectsAfterRefusal.push(`host commit ${candidateId}`);
							if (
								(boundary === "host commit" || boundary === "dependency release") &&
								candidateId === "parent"
							) {
								await gate();
							}
							return {
								kind: "committed",
								result: boundary === "dependency release" ? physicalOutcome.result : await commitDefault(),
							};
						},
					},
				},
				{ context, loopConfig, signal: owner.refusalSignal },
			);
			let parent: SpeculativeChildHandle | undefined;
			let child: SpeculativeChildHandle | undefined;
			let commit: Promise<unknown> | undefined;
			const admission = coordinator.admit({
				candidateId: "parent",
				parentToolCallId: "outer",
				dependencies: [],
				toolCall: { type: "toolCall", id: "parent", name: tool.name, arguments: { path: "/tmp/parent" } },
				tool,
				source: "eval_shadow",
			});
			try {
				if (boundary === "host validation" || boundary === "host commit" || boundary === "dependency release") {
					parent = await admission;
					await parent?.outcome;
					child = await coordinator.admit({
						candidateId: "child",
						parentToolCallId: "outer",
						dependencies: ["parent"],
						toolCall: { type: "toolCall", id: "child", name: tool.name, arguments: { path: "/tmp/child" } },
						tool,
						source: "eval_shadow",
					});
					commit = parent?.commit({ path: "/tmp/parent" }).catch(error => ({ error }));
				}
				await entered.promise;
				refuse(new Error(`refused during ${boundary}`));
				release.resolve();
				parent ??= await admission;
				await commit;
				await parent?.outcome.catch(() => undefined);
				await coordinator.close("request refused");
				await child?.outcome.catch(() => undefined);
				expect(effectsAfterRefusal).toEqual([]);
				if (boundary === "assessment" || boundary === "authorization" || boundary === "evidence capture") {
					expect(executions).toEqual([]);
				} else {
					expect(executions).toEqual(["parent"]);
				}
				expect(commits).toEqual([]);
			} finally {
				release.resolve();
				await admission;
				await commit;
				await coordinator.close("test complete");
			}
		});
	}

	it("uses ordinary execution after a genuine host-commit fallback", async () => {
		const { tool, speculativeExecutions, ordinaryExecutions } = setup();
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "fallback", name: tool.name, arguments: { path: "/tmp/fallback" } }] },
				{ content: ["done"] },
			],
		});
		const result: AgentMessage[] = await agentLoop(
			[createUserMessage("read")],
			context,
			{
				model: mock.model,
				convertToLlm: messages => messages as Message[],
				speculativeToolExecution: {
					enabled: true,
					host: {
						authorize: () => ({ allowed: true }),
						commit: async () => ({ kind: "fallback", reason: "genuine host conflict" }),
					},
				},
			},
			undefined,
			mock.stream,
		).result();
		expect(speculativeExecutions).toEqual(["/tmp/fallback"]);
		expect(ordinaryExecutions).toEqual(["/tmp/fallback"]);
		expect(result.find(message => message.role === "toolResult")).toMatchObject({ isError: false });
	});
});

describe("speculative drain and cleanup retain stopped-owner semantics", () => {
	it("does not start a second evidence capture when the first synchronously refuses the owner", async () => {
		const { tool } = setup();
		const { owner, refuse } = refusalOwner();
		const evidence: string[] = [];
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const loopConfig: AgentLoopConfig = {
			model: createMockModel({ responses: [] }).model,
			convertToLlm: messages => messages as Message[],
			beforeToolCall: () => undefined,
		};
		const coordinator = new SpeculativeOperationCoordinator(
			{
				enabled: true,
				maxInFlight: 2,
				host: {
					authorize: () => ({ allowed: true, deferBeforeToolCall: true }),
					captureEvidence: ({ candidateId }) => {
						evidence.push(candidateId);
						refuse(new Error("first evidence refused"));
						return true;
					},
				},
			},
			{ context, loopConfig, signal: owner.refusalSignal },
		);
		try {
			for (const id of ["first", "second"]) {
				coordinator.admitFinalized(
					context,
					{ type: "toolCall", id, name: tool.name, arguments: { path: `/tmp/${id}` } },
					loopConfig,
					owner.refusalSignal,
				);
			}
			await coordinator.settleAdmissions();
			expect(coordinator.size).toBe(2);
			expect(evidence).toEqual([]);
			await coordinator.finalizeAdmissions();
			expect(evidence).toEqual(["first"]);
		} finally {
			await coordinator.close("test complete");
		}
	});

	for (const stop of ["refusal", "none"] as const) {
		it(`preserves the commit outcome when discard observes ${stop}`, async () => {
			const { tool } = setup();
			const { owner, refuse } = refusalOwner();
			const discarding = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const conflict = new Error("genuine commit conflict");
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
			const coordinator = new SpeculativeOperationCoordinator(
				{
					enabled: true,
					host: {
						authorize: () => ({ allowed: true }),
						commit: async () => {
							throw conflict;
						},
						discard: async () => {
							discarding.resolve();
							await release.promise;
						},
					},
				},
				{
					context,
					loopConfig: {
						model: createMockModel({ responses: [] }).model,
						convertToLlm: messages => messages as Message[],
					},
					signal: owner.refusalSignal,
				},
			);
			const handle = await coordinator.admit({
				candidateId: "candidate",
				parentToolCallId: "outer",
				dependencies: [],
				toolCall: { type: "toolCall", id: "candidate", name: tool.name, arguments: { path: "/tmp/read" } },
				tool,
				source: "eval_shadow",
			});
			if (!handle) throw new Error("Expected admitted candidate");
			await handle.outcome;
			const committing = handle.commit({ path: "/tmp/read" }).then(
				result => ({ kind: "result" as const, result }),
				error => ({ kind: "error" as const, error }),
			);
			try {
				await discarding.promise;
				if (stop === "refusal") refuse(new Error("discard refused"));
				release.resolve();
				expect(await committing).toEqual(
					stop === "none" ? { kind: "error", error: conflict } : { kind: "result", result: undefined },
				);
				expect(coordinator.size).toBe(0);
			} finally {
				release.resolve();
				await committing;
				await coordinator.close("test complete");
			}
		});
	}
});
