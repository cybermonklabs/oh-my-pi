import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";

const kBuiltinToolNames = new Set<string>(BUILTIN_TOOL_NAMES);

/**
 * Each tool `text` names, by the first word of a backticked span, in order: a built-in tool's name, or one of
 * `offeredNames`, the other names a request offers its tools by (a tool's wire name).
 */
export function namedBuiltinTools(text: string, offeredNames: Iterable<string> = []): string[] {
	const known = new Set([...kBuiltinToolNames, ...offeredNames]);
	return [...text.matchAll(/`([^`]+)`/g)]
		.map(match => /^[a-z_]+/.exec(match[1])?.[0])
		.filter((name): name is string => name !== undefined && known.has(name));
}

/** The `# Memory` block of a system prompt's text: its heading through the line before the next blank line. */
export function memoryBlock(text: string): string {
	const block = /^# Memory\n[\s\S]*?(?=\n\n|$(?![\s\S]))/m.exec(text)?.[0];
	if (block === undefined) throw new Error("the system prompt has no # Memory block");
	return block;
}
