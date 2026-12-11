import type { FileDiagnosticsResult } from "./lsp";

/** Whether any selected server left the file unverified. */
export function hasUnverifiedDiagnostics(
	result: Pick<FileDiagnosticsResult, "unreported" | "incomplete"> | undefined,
): boolean {
	return Boolean(result?.incomplete?.length || result?.unreported?.length);
}
