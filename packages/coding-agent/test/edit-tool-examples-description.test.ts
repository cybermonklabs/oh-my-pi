/**
 * A tool class answers some wire fields from its prototype: the edit tool answers `examples` there. An extension
 * wrapper turns those getters into own fields, but a caller that hands the agent loop the tool class itself (the SDK
 * without an extension runner, a test, a subagent built from the class) does not. `normalizeTools` reads the fields of
 * such a tool the way the wire reads them, so the examples the request carries are the examples its description shows.
 */
import { expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { normalizeTools } from "@oh-my-pi/pi-agent-core/agent-loop";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

/** The edit tool in `patch` mode, unwrapped: the mode is given, so it reads no setting of the session. */
function patchEditTool(): EditTool {
	const session = { registerDisposeCallback: () => {} } as unknown as ToolSession;
	return new EditTool(session, "patch");
}

it("the unwrapped edit tool answers its examples from the prototype, which a spread drops (control)", () => {
	const tool = patchEditTool();
	const spread: Record<string, unknown> = { ...tool };
	const read: unknown = Reflect.get(tool, "examples");
	expect({ spread: spread.examples, read: Array.isArray(read) && read.length > 0 }).toEqual({
		spread: undefined,
		read: true,
	});
});

it("normalizeTools renders the unwrapped edit tool's examples into the description it sends them with", () => {
	const tool = patchEditTool();
	const spec = normalizeTools([tool as unknown as AgentTool], { injectIntent: false })?.[0];
	// The control: the spec is the edit tool's, and the wire carries the examples the prototype answers.
	expect(spec?.name).toBe("edit");
	expect(spec?.examples).toBe(tool.examples);
	expect({
		block: spec?.description.includes("<examples>") ?? false,
		keepsDescription: spec?.description.startsWith(tool.description) ?? false,
	}).toEqual({ block: true, keepsDescription: true });
});
