import { describe, expect, it } from "bun:test";
import type { FileDiagnosticsResult } from "@oh-my-pi/pi-tui/tools/lsp";
import { getDiagnosticsForFile } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import { DiagnosticsLedger, diagnosticIdentity } from "@oh-my-pi/pi-coding-agent/lsp/diagnostics-ledger";
import type { Diagnostic, DiagnosticSeverity, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";

const FILE_A = "/repo/src/a.ts";
const FILE_B = "/repo/src/b.ts";

const TYPE_ERROR =
	'src/a.ts:12:5 [error] pyright: Type "str" is not assignable to declared type "int" (reportAssignmentType)';
const TYPE_ERROR_SHIFTED =
	'src/a.ts:48:19 [error] pyright: Type "str" is not assignable to declared type "int" (reportAssignmentType)';
const PRIVATE_IMPORT =
	'src/a.ts:20:7 [warning] pyright: "device" is not exported from module "torch" (reportPrivateImportUsage)';
const PRIVATE_IMPORT_SHIFTED =
	'src/a.ts:58:11 [warning] pyright: "device" is not exported from module "torch" (reportPrivateImportUsage)';
const NEW_ERROR =
	'src/a.ts:60:3 [error] pyright: Cannot access attribute "missing" for class "Widget" (reportAttributeAccessIssue)';
const UNUSED_VARIABLE = "src/a.ts:3:7 [warning] [biome] This variable is unused. (lint/correctness/noUnusedVariables)";
const BIOME_CANCELLED = { incomplete: [{ server: "biome", reason: "request cancelled" }] };

function makeDiagnostics(
	messages: string[],
	options: { summary?: string; errored?: boolean; server?: string } = {},
): FileDiagnosticsResult {
	return {
		server: options.server ?? "pyright",
		messages,
		summary: options.summary ?? (messages.length === 0 ? "OK" : `${messages.length} diagnostic(s)`),
		errored: options.errored ?? messages.some(message => message.includes("[error]")),
	};
}

/** A result whose messages name the server that reported each one. */
function attributed(
	reports: Array<[message: string, server: string]>,
	status: Pick<FileDiagnosticsResult, "incomplete" | "unreported"> = {},
): FileDiagnosticsResult {
	return {
		...makeDiagnostics(reports.map(([message]) => message)),
		messageServers: reports.map(([, server]) => server),
		...status,
	};
}

describe("DiagnosticsLedger", () => {
	it("returns all messages unchanged the first time a file is reduced", () => {
		const ledger = new DiagnosticsLedger();
		const first = makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT], { summary: "1 error(s), 1 warning(s)" });

		const reduced = ledger.reduce(FILE_A, first);

		expect(reduced).toBe(first);
		expect(reduced.messages).toEqual([TYPE_ERROR, PRIVATE_IMPORT]);
	});

	it("fully suppresses an identical second reduce", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]));

		const reduced = ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]));

		expect(reduced.messages).toEqual([]);
		expect(reduced.summary).toBe("no issues");
		expect(reduced.errored).toBe(false);
	});

	it("returns only genuinely new messages and recomputes summary state", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR, PRIVATE_IMPORT]));

		const reduced = ledger.reduce(
			FILE_A,
			makeDiagnostics([TYPE_ERROR_SHIFTED, PRIVATE_IMPORT_SHIFTED, NEW_ERROR], {
				summary: "2 error(s), 1 warning(s)",
			}),
		);

		expect(reduced.messages).toEqual([NEW_ERROR]);
		expect(reduced.summary).toBe("1 error(s)");
		expect(reduced.errored).toBe(true);
		expect(reduced.server).toBe("pyright");
	});

	it("re-surfaces a diagnostic after it was removed", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));
		ledger.reduce(FILE_A, makeDiagnostics([]));

		const reduced = ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));

		expect(reduced.messages).toEqual([TYPE_ERROR]);
	});

	it("tracks files independently", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));

		const reduced = ledger.reduce(FILE_B, makeDiagnostics([TYPE_ERROR]));

		expect(reduced.messages).toEqual([TYPE_ERROR]);
	});
});

describe("diagnosticIdentity", () => {
	it("strips path, line, and column while preserving diagnostic identity", () => {
		const first = "fixtures/pkg:2/example.ts:12:5 [error] pyright: Broken import (E1)";
		const shifted = "fixtures/pkg:2/example.ts:99:27 [error] pyright: Broken import (E1)";

		expect(diagnosticIdentity(first)).toBe("[error] pyright: Broken import (E1)");
		expect(diagnosticIdentity(shifted)).toBe(diagnosticIdentity(first));
	});

	it("distinguishes severity and code changes", () => {
		const base = diagnosticIdentity("src/a.ts:1:1 [error] pyright: Broken import (E1)");

		expect(diagnosticIdentity("src/a.ts:1:1 [warning] pyright: Broken import (E1)")).not.toBe(base);
		expect(diagnosticIdentity("src/a.ts:1:1 [error] pyright: Broken import (E2)")).not.toBe(base);
	});

	it("falls back to the full message when the prefix is unparseable", () => {
		const message = "pyright: Broken import (E1)";

		expect(diagnosticIdentity(message)).toBe(message);
	});
});

describe("DiagnosticsLedger incomplete reports", () => {
	it("retains a failed server's identity and reason when all findings were already shown", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));
		const reduced = ledger.reduce(FILE_A, {
			...makeDiagnostics([TYPE_ERROR]),
			incomplete: [{ server: "biome", reason: "native exited after SIGKILL" }],
		});
		expect(reduced.messages).toEqual([]);
		expect(reduced.summary).toContain("biome");
		expect(reduced.summary).toContain("SIGKILL");
		expect(reduced.summary).not.toContain("no issues");
	});

	it("re-reports a completed server's reintroduced finding while another server is incomplete", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, attributed([[TYPE_ERROR, "pyright"]]));
		// pyright's report arrived without the finding; only biome left the file unverified.
		ledger.reduce(FILE_A, attributed([], BIOME_CANCELLED));

		const reduced = ledger.reduce(FILE_A, attributed([[TYPE_ERROR, "pyright"]], BIOME_CANCELLED));

		expect(reduced.messages).toEqual([TYPE_ERROR]);
		expect(reduced.errored).toBe(true);
		expect(reduced.summary).not.toContain("no issues");
	});

	it("does not re-report an incomplete server's earlier finding until that server completes", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(
			FILE_A,
			attributed([
				[TYPE_ERROR, "pyright"],
				[UNUSED_VARIABLE, "biome"],
			]),
		);
		ledger.reduce(FILE_A, attributed([[TYPE_ERROR, "pyright"]], BIOME_CANCELLED));
		// biome's finding was never shown to have disappeared, so it is not new.
		const recovered = ledger.reduce(
			FILE_A,
			attributed([
				[TYPE_ERROR, "pyright"],
				[UNUSED_VARIABLE, "biome"],
			]),
		);
		expect(recovered.messages).toEqual([]);

		// A complete biome report without the finding clears it.
		ledger.reduce(FILE_A, attributed([[TYPE_ERROR, "pyright"]]));
		const reintroduced = ledger.reduce(
			FILE_A,
			attributed([
				[TYPE_ERROR, "pyright"],
				[UNUSED_VARIABLE, "biome"],
			]),
		);
		expect(reintroduced.messages).toEqual([UNUSED_VARIABLE]);
		expect(reintroduced.messageServers).toEqual(["biome"]);
	});

	it("retains an identity of unknown server while any server is unverified", () => {
		const ledger = new DiagnosticsLedger();
		ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR]));
		ledger.reduce(FILE_A, attributed([], BIOME_CANCELLED));

		expect(ledger.reduce(FILE_A, makeDiagnostics([TYPE_ERROR])).messages).toEqual([]);
	});
});

describe("getDiagnosticsForFile message servers", () => {
	function finding(message: string, line: number, severity: DiagnosticSeverity): Diagnostic {
		return { message, severity, range: { start: { line, character: 0 }, end: { line, character: 1 } } };
	}

	function linter(diagnostics: Diagnostic[]): ServerConfig {
		return {
			command: "message-servers-linter",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({ format: async (_path, content) => content, lint: async () => diagnostics }),
		};
	}

	it("names each message's server through deduplication, sorting and the message limit", async () => {
		const hints = Array.from({ length: 60 }, (_, index) => finding(`hint ${index}`, 20 + index, 4));
		const result = await getDiagnosticsForFile("/repo/src/a.ts", "/repo", [
			["first", linter([finding("shared", 4, 2), finding("first only", 9, 1)])],
			["second", linter([finding("shared", 4, 2), finding("second only", 1, 1), ...hints])],
		]);

		expect(result?.messages.slice(0, 3)).toEqual([
			"src/a.ts:2:1 [error] second only",
			"src/a.ts:10:1 [error] first only",
			"src/a.ts:5:1 [warning] shared",
		]);
		expect(result?.messages).toHaveLength(50);
		expect(result?.messageServers).toEqual([
			"second",
			"first",
			"first",
			...Array.from({ length: 47 }, () => "second"),
		]);
	});
});
