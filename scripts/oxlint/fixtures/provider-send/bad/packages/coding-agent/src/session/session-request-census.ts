export const NO_CONVERSATION_REQUESTS = {
	planted: { file: "packages/coding-agent/src/planted/tickets.ts", reason: "a planted request" },
	elsewhere: { file: "packages/coding-agent/src/planted/imports.ts", reason: "a key another file owns" },
	gone: { file: "packages/coding-agent/src/planted/gone.ts", reason: "an entry whose file does not exist" },
} as const;
