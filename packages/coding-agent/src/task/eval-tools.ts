import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { EvalKernelNotRunningError } from "../eval/executor-base";
import { borrowVmContext, invokeJsTool } from "../eval/js/context-manager";
import { resolveJsKernelIdentity } from "../eval/js";
import {
	borrowPythonKernelSession,
	callPythonTool,
	describePythonTools,
	type PythonToolInvokeOptions,
} from "../eval/py/executor";
import { resolvePythonKernelIdentity } from "../eval/py";
import type { EvalToolDescriptor, EvalToolInvokeResult } from "../eval/types";
import type { CustomTool } from "../extensibility/custom-tools/types";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { schemaDeclaresIntentField } from "../utils/tool-schema";

import { cfgEvalToolsEnabled } from "../eval/settings";

interface EvalToolQueryResult {
	tools: EvalToolDescriptor[];
	missing: string[];
}

interface EvalToolKernelIdentity {
	python: Omit<PythonToolInvokeOptions, "toolSession" | "parentToolCallId" | "signal">;
	js: { sessionKey: string };
}

async function queryPythonTools(
	session: ToolSession,
	names: string[],
	signal?: AbortSignal,
): Promise<EvalToolQueryResult> {
	try {
		return await describePythonTools(names, {
			...resolvePythonKernelIdentity(session),
			toolSession: session,
			signal,
		});
	} catch (error) {
		if (error instanceof EvalKernelNotRunningError) return { tools: [], missing: names };
		throw error;
	}
}

async function queryJsTools(session: ToolSession, names: string[], signal?: AbortSignal): Promise<EvalToolQueryResult> {
	try {
		const result = await invokeJsTool(
			{ op: "describe", names },
			{ ...resolveJsKernelIdentity(session), session, signal },
		);
		if (!result.ok) throw new ToolError(result.error);
		if (!("tools" in result)) throw new ToolError("JavaScript tool describe request returned an invalid response");
		return { tools: result.tools, missing: result.missing };
	} catch (error) {
		if (error instanceof EvalKernelNotRunningError) return { tools: [], missing: names };
		throw error;
	}
}

async function queryAllEvalTools(
	session: ToolSession,
	names: string[],
	signal?: AbortSignal,
): Promise<EvalToolDescriptor[]> {
	const [python, js] = await Promise.all([
		queryPythonTools(session, names, signal),
		queryJsTools(session, names, signal),
	]);
	const byName = new Map<string, EvalToolDescriptor>();
	for (const descriptor of [...python.tools, ...js.tools]) {
		const existing = byName.get(descriptor.name);
		if (existing && existing.language !== descriptor.language) {
			throw new ToolError(
				`eval tool "${descriptor.name}" is defined in both the Python and JS kernels; undefine one`,
			);
		}
		byName.set(descriptor.name, descriptor);
	}
	return [...byName.values()];
}

/** Whether this session may expose kernel-defined tools to subagents (`eval.tools.enabled`). */
export function evalToolsEnabled(session: ToolSession): boolean {
	return cfgEvalToolsEnabled.get(session.settings) !== false;
}

/** Resolve named kernel-defined tools for a child session. */
export async function describeEvalTools(
	session: ToolSession,
	names: readonly string[],
	signal?: AbortSignal,
): Promise<EvalToolDescriptor[]> {
	const requested = [...new Set(names.filter(name => name.length > 0))];
	if (requested.length === 0) return [];
	if (!evalToolsEnabled(session)) {
		throw new ToolError("Eval-defined tools are disabled; set eval.tools.enabled=true to expose them to subagents.");
	}
	const tools = await queryAllEvalTools(session, requested, signal);
	const found = new Set(tools.map(tool => tool.name));
	const missing = requested.filter(name => !found.has(name));
	if (missing.length > 0) {
		const available = (await listEvalTools(session, signal))
			.map(tool => tool.name)
			.sort((left, right) => left.localeCompare(right));
		throw new ToolError(
			`Unknown eval tool(s): ${missing.join(", ")}. Define them with @tool (Python) or tool(fn, {…}) (JS) in an eval cell first. Available: ${available.join(", ") || "none"}`,
		);
	}
	const byName = new Map(tools.map(tool => [tool.name, tool]));
	return requested.flatMap(name => {
		const descriptor = byName.get(name);
		return descriptor ? [descriptor] : [];
	});
}

/** List every tool currently defined across retained eval kernels. */
export async function listEvalTools(session: ToolSession, signal?: AbortSignal): Promise<EvalToolDescriptor[]> {
	if (!evalToolsEnabled(session)) return [];
	return await queryAllEvalTools(session, [], signal);
}

function stripHarnessIntent(
	params: Record<string, unknown>,
	parameters: Record<string, unknown>,
): Record<string, unknown> {
	if (!Object.hasOwn(params, INTENT_FIELD)) return params;
	if (schemaDeclaresIntentField(parameters)) return params;
	const { [INTENT_FIELD]: _intent, ...args } = params;
	return args;
}

function resultText(value: unknown): string {
	if (typeof value === "string") return value || "(empty result)";
	if (value === null || value === undefined) return "(no result)";
	return JSON.stringify(value, null, 2) ?? String(value);
}

function errorResult(
	name: string,
	language: EvalToolDescriptor["language"],
	error: string,
): AgentToolResult<{ evalTool: string; language: EvalToolDescriptor["language"]; isError: boolean }> {
	return {
		content: [{ type: "text", text: error }],
		details: { evalTool: name, language, isError: true },
		isError: true,
	};
}

/**
 * Hold the retained kernels these descriptors are called on, and return the
 * release. The tools resolve `session`'s kernel identity, so a consumer that
 * can call them after the cell that created them — a background subagent —
 * must hold its kernel for as long as that is true, or the owner's next cell in
 * another directory reclaims it mid-run.
 */
export function borrowEvalToolKernels(session: ToolSession, descriptors: readonly EvalToolDescriptor[]): () => void {
	const releases: Array<() => void> = [];
	if (descriptors.some(descriptor => descriptor.language === "python")) {
		releases.push(borrowPythonKernelSession(resolvePythonKernelIdentity(session)));
	}
	if (descriptors.some(descriptor => descriptor.language === "js")) {
		releases.push(borrowVmContext(resolveJsKernelIdentity(session).sessionKey));
	}
	return () => {
		for (const release of releases) release();
	};
}

/**
 * Materialize kernel-defined descriptors as custom tools for a child session.
 *
 * A child can retain tools after it parks, so the spawning session stays weak.
 * Kernel identities are captured by value: moving the parent to another key
 * must not redirect a borrowed tool away from the kernel that defined it.
 */
export function createEvalCustomTools(session: ToolSession, descriptors: EvalToolDescriptor[]): CustomTool[] {
	if (descriptors.length > 0 && !evalToolsEnabled(session)) {
		throw new ToolError("Eval-defined tools are disabled; set eval.tools.enabled=true to expose them to subagents.");
	}
	const owner = new WeakRef(session);
	const identity: EvalToolKernelIdentity = {
		python: resolvePythonKernelIdentity(session),
		js: resolveJsKernelIdentity(session),
	};
	return descriptors.map(descriptor => evalCustomTool(owner, descriptor, identity));
}

/** Keep only a weak session reference and the defining kernel's identity in each tool. */
function evalCustomTool(
	owner: WeakRef<ToolSession>,
	descriptor: EvalToolDescriptor,
	identity: EvalToolKernelIdentity,
): CustomTool {
	return {
		name: descriptor.name,
		label: descriptor.name,
		description: descriptor.description,
		parameters: descriptor.parameters,
		loadMode: "essential",
		async execute(toolCallId, rawParams, _onUpdate, _ctx, signal) {
			const session = owner.deref();
			if (!session) {
				return errorResult(
					descriptor.name,
					descriptor.language,
					`The session whose ${descriptor.language} kernel defined "${descriptor.name}" has ended.`,
				);
			}
			const params = isRecord(rawParams) ? rawParams : {};
			const args = stripHarnessIntent(params, descriptor.parameters);
			let result: EvalToolInvokeResult;
			try {
				if (descriptor.language === "python") {
					result = await callPythonTool(descriptor.name, args, {
						...identity.python,
						toolSession: session,
						parentToolCallId: toolCallId,
						signal,
					});
				} else {
					const jsResult = await invokeJsTool(
						{ op: "call", name: descriptor.name, args },
						{ ...identity.js, session, parentToolCallId: toolCallId, signal },
					);
					result =
						"tools" in jsResult ? { ok: false, error: "JavaScript tool call returned a descriptor" } : jsResult;
				}
			} catch (error) {
				if (error instanceof EvalKernelNotRunningError) {
					return errorResult(descriptor.name, descriptor.language, error.message);
				}
				throw error;
			}
			if (!result.ok) return errorResult(descriptor.name, descriptor.language, result.error);
			return {
				content: [{ type: "text", text: resultText(result.value) }],
				details: { evalTool: descriptor.name, language: descriptor.language },
			};
		},
	};
}
