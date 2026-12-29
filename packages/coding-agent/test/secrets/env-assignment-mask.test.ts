import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { builtinCredentialSecretEntries } from "@oh-my-pi/pi-coding-agent/secrets";
import { obfuscateProviderContext } from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import * as storeMask from "@oh-my-pi/pi-coding-agent/secrets/session-store-mask";
import { MARKER_PREFIX } from "@oh-my-pi/pi-coding-agent/secrets/session-store-matcher";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord } from "@oh-my-pi/pi-utils";

// Synthetic values only. Neither is in the environment of the masker or the obfuscator.
const BROKER_TOKEN = "3f9a0c1b7e2d4a6b8c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b";
const PAT = "ghp_Zq8LmR2vT6yW0pXc4NbK1sJd7GhJ9aEf3iOq";
const TOKEN_FILE_ASSIGNMENT = "OMP_AUTH_BROKER_TOKEN_FILE=/run/secrets/omp-auth-broker-token";
/** Assignments that hold no secret, each of which must stay as it is. */
const READABLE = [
	"PATH=/usr/local/bin:/usr/bin",
	TOKEN_FILE_ASSIGNMENT,
	"OMP_AUTH_BROKER_URL=https://broker.example.internal:8443/v1",
	"GIT_CONFIG_KEY_0=user.name",
	"SSH_ASKPASS=/usr/lib/ssh/x11-ssh-askpass",
	"TOKEN_CACHE=$XDG_CACHE_HOME/omp",
	"HOME=/home/agent",
];
const ASSIGNMENTS = [READABLE[0], `OMP_AUTH_BROKER_TOKEN=${BROKER_TOKEN}`, ...READABLE.slice(1), `GITHUB_PAT=${PAT}`];

/** A `/proc/<pid>/environ` read (NUL between assignments) and `env` output (a line each). */
const DUMPS = [
	["NUL-separated", ASSIGNMENTS.join("\0")],
	["newline-separated", `${ASSIGNMENTS.join("\n")}\n`],
] as const;

function expectMasked(text: string): void {
	expect(text).not.toContain(BROKER_TOKEN);
	expect(text).not.toContain(BROKER_TOKEN.slice(0, 16));
	expect(text).not.toContain(PAT);
	expect(text).toContain("OMP_AUTH_BROKER_TOKEN=");
	expect(text).toContain("GITHUB_PAT=");
	for (const assignment of READABLE) expect(text).toContain(assignment);
}

let root: string;
let cwd: string;
let agentDir: string;

beforeEach(async () => {
	root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "env-assignment-mask-"));
	cwd = path.join(root, "project");
	agentDir = path.join(root, "agent");
	await fs.promises.mkdir(cwd, { recursive: true });
	await fs.promises.mkdir(agentDir, { recursive: true });
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.promises.rm(root, { recursive: true, force: true });
});

function masker(): storeMask.SessionStoreMasker {
	return new storeMask.SessionStoreMasker({ env: () => ({}), agentDir });
}

/** The text of `dump`, sent as a tool result, as the session file stores it, and the whole file. */
async function storedText(dump: string): Promise<{ text: string; file: string }> {
	spyOn(storeMask, "processSessionStoreMasker").mockReturnValue(masker());
	const manager = SessionManager.create(cwd, path.join(root, "sessions"), new FileSessionStorage());
	manager.setStoreMasking({ enabled: () => true, agentDir });
	await manager.ensureOnDisk();
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call_1",
		toolName: "read",
		content: [{ type: "text", text: dump }],
		isError: false,
		timestamp: 1,
	});
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const stored = await Bun.file(file).text();
	const texts: string[] = [];
	for (const record of Bun.JSONL.parse(stored)) {
		if (!isRecord(record) || !isRecord(record.message) || !Array.isArray(record.message.content)) continue;
		for (const block of record.message.content) {
			if (isRecord(block) && typeof block.text === "string") texts.push(block.text);
		}
	}
	expect(texts).toHaveLength(1);
	return { text: texts[0], file: stored };
}

/** The text of `dump`, sent as a tool result, as the provider receives it. */
function providerText(dump: string): string {
	const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries(), () => "c0ffee".repeat(8));
	const context: Context = {
		systemPrompt: ["system prompt"],
		messages: [
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: dump }],
				isError: false,
				timestamp: 1,
			},
		],
		tools: [],
	};
	const sent = obfuscateProviderContext(obfuscator, context).messages[0];
	if (sent.role !== "toolResult" || sent.content[0].type !== "text") throw new Error("Expected a text tool result");
	return sent.content[0].text;
}

describe("an environment dump is masked by variable name, though omp's environment does not hold it", () => {
	it.each(DUMPS)("masks a %s dump in the session store's mask", (_name, dump) => {
		// The control: the dump holds both values before masking.
		expect(dump).toContain(BROKER_TOKEN);
		expect(dump).toContain(PAT);
		expectMasked(masker().snapshot(cwd).maskText(dump));
	});

	it.each(DUMPS)("stores a %s dump masked in the session file", async (_name, dump) => {
		const { text, file } = await storedText(dump);
		// The control: the tool result is in the file.
		expect(text).toContain("PATH=/usr/local/bin:/usr/bin");
		expectMasked(text);
		expect(file).not.toContain(BROKER_TOKEN);
	});

	it.each(DUMPS)("masks a %s dump in the provider-bound text", (_name, dump) => {
		expectMasked(providerText(dump));
	});
});

/** A synthetic 64-hex value, distinct for each seed. */
function synthetic(seed: string): string {
	return crypto.createHash("sha256").update(seed).digest("hex");
}

/** An assignment line: the text before the value, the value, the text after it. */
interface Form {
	before: string;
	value: string;
	after: string;
}

/**
 * The forms of an assignment the dotenv parser takes (`node:util` parseEnv, which omp's .env loading
 * uses): a quoted value, blanks around `=`, `export`, and the boundaries of each.
 */
const FORMS: readonly Form[] = [
	{ before: "OMP_AUTH_BROKER_TOKEN='", value: synthetic("single"), after: "'" },
	{ before: 'OMP_AUTH_BROKER_TOKEN="', value: synthetic("double"), after: '"' },
	{ before: "OMP_AUTH_BROKER_TOKEN = ", value: synthetic("spaced"), after: "" },
	{ before: 'SAMI_OMP_AUTH_BROKER_TOKEN= "', value: synthetic("blank after"), after: '"' },
	{ before: "PI_AUTH_BROKER_TOKEN ='", value: synthetic("blank before"), after: "'" },
	{ before: "export DEPLOY_TOKEN = '", value: synthetic("export"), after: "'" },
	{ before: "\tSERVICE_SECRET\t=\t", value: synthetic("tabs"), after: "" },
	{ before: "API_KEY=`", value: synthetic("backtick"), after: "`" },
	// A quote of the other kind and blanks inside a quoted value.
	{ before: 'DB_PASSWORD="', value: "correct horse 'battery' staple", after: '"' },
	{ before: "DB_PASSWORD='", value: `say "hi" to ${synthetic("inner").slice(0, 8)}`, after: "'" },
	// An escaped quote of the same kind, which does not end the value.
	{
		before: 'API_TOKEN="',
		value: `${synthetic("escaped").slice(0, 12)}\\"${synthetic("escaped").slice(12, 24)}`,
		after: '"',
	},
	// Eight characters, the shortest value masked, and a comment after the closing quote.
	{ before: 'API_TOKEN = "', value: "k7Qz-2mP", after: '" # eight characters' },
	// An unclosed quote: the value runs to the end of the line.
	{ before: "API_TOKEN='", value: synthetic("unclosed"), after: "" },
	// A credential shape under a name that is not a secret's.
	{ before: 'GITHUB_PAT="', value: `ghp_${synthetic("pat quoted").slice(0, 36)}`, after: '"' },
	{ before: "GITHUB_PAT = ", value: `ghp_${synthetic("pat spaced").slice(0, 36)}`, after: "" },
];

/** Assignments in the same forms that hold no secret, each of which must stay as it is. */
const READABLE_FORMS = [
	"OMP_AUTH_BROKER_TOKEN_FILE = '/run/secrets/omp-auth-broker-token'",
	'OMP_AUTH_BROKER_URL="https://broker.example.internal:8443/v1"',
	"GIT_CONFIG_KEY_0 = 'user.name'",
	'SSH_ASKPASS = "/usr/lib/ssh/x11-ssh-askpass"',
	'TOKEN_CACHE="$XDG_CACHE_HOME/omp"',
	"API_TOKEN='$(vault read -field=token secret/api)'",
	"API_TOKEN = <your token here>",
	// Seven characters, one fewer than the shortest value masked.
	"API_TOKEN='Q7z-2mP'",
	"API_TOKEN = Q7z-2mP",
	// Empty quotes.
	'API_TOKEN=""',
	"API_TOKEN=''",
	// Source code: blanks around `=` count only at the start of a line, as in a dotenv file.
	'const SERVICE_TOKEN_LABEL = "service-token-label";',
];

/** Each form, then a readable line: every readable line follows a form (FORMS is the longer list). */
const LINES = FORMS.flatMap((form, index) => [
	`${form.before}${form.value}${form.after}`,
	READABLE_FORMS[index % READABLE_FORMS.length],
]);

/** The lines as the session store must hold them: each value, and only the value, replaced by the rule's marker. */
const STORE_LINES = FORMS.flatMap((form, index) => [
	`${form.before}${MARKER_PREFIX}pattern:env-assignment]${form.after}`,
	READABLE_FORMS[index % READABLE_FORMS.length],
]);

/** A .env file (a line each, LF or CRLF) and a NUL-separated read. */
const FORM_DUMPS = [
	["LF", "\n"],
	["CRLF", "\r\n"],
	["NUL", "\0"],
] as const;

describe("a quoted or blank-spaced assignment to a secret-named variable is masked", () => {
	it.each(FORM_DUMPS)(
		"masks the values of a %s dump in the session store's mask, and only them",
		(_name, separator) => {
			expect(FORMS.length).toBeGreaterThanOrEqual(READABLE_FORMS.length);
			const dump = LINES.join(separator);
			// The control: the dump holds every value before masking.
			for (const form of FORMS) expect(dump).toContain(form.value);
			const mask = masker().snapshot(cwd);
			const masked = mask.maskText(dump);
			expect(masked.split(separator)).toEqual(STORE_LINES);
			// Masking masked text changes nothing.
			expect(mask.maskText(masked)).toBe(masked);
		},
	);

	it.each(FORM_DUMPS)("stores the values of a %s dump masked in the session file", async (_name, separator) => {
		const { text, file } = await storedText(LINES.join(separator));
		expect(text.split(separator)).toEqual(STORE_LINES);
		for (const form of FORMS) expect(file).not.toContain(form.value);
	});

	it.each(FORM_DUMPS)(
		"masks the values of a %s dump in the provider-bound text, and only them",
		(_name, separator) => {
			const sent = providerText(LINES.join(separator)).split(separator);
			expect(sent).toHaveLength(LINES.length);
			FORMS.forEach((form, index) => {
				const line = sent[2 * index];
				expect(line).not.toContain(form.value);
				// The name, the `=`, the blanks and the quotes stay; the value is one placeholder.
				const placeholder = "\\$\\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\\$\\$";
				expect(line).toMatch(
					new RegExp(`^${RegExp.escape(form.before)}${placeholder}${RegExp.escape(form.after)}$`),
				);
				expect(sent[2 * index + 1]).toBe(READABLE_FORMS[index % READABLE_FORMS.length]);
			});
		},
	);
});
