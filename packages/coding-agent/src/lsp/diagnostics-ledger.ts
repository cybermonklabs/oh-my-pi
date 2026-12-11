import { type FileDiagnosticsResult, hasUnverifiedDiagnostics } from "@oh-my-pi/pi-tui/tools/lsp";
import { unreportedSummary } from "./diagnostics";
import { summarizeDiagnosticMessages } from "./utils";

const DIAGNOSTIC_LOCATION_PREFIX_RE = /^.*?:\d+:\d+\s+/;

export function diagnosticIdentity(message: string): string {
	return message.replace(DIAGNOSTIC_LOCATION_PREFIX_RE, "");
}

export class DiagnosticsLedger {
	readonly #seen = new Map<string, Set<string>>();

	reduce(absPath: string, result: FileDiagnosticsResult): FileDiagnosticsResult {
		const previous = this.#seen.get(absPath);
		const currentIdentities = new Set<string>();
		const fresh: string[] = [];

		for (const message of result.messages) {
			const identity = diagnosticIdentity(message);
			currentIdentities.add(identity);
			if (!previous?.has(identity)) {
				fresh.push(message);
			}
		}

		// An incomplete scan cannot establish that previously reported findings
		// disappeared. Retain them until a complete report says otherwise.
		if (hasUnverifiedDiagnostics(result)) {
			for (const identity of previous ?? []) currentIdentities.add(identity);
		}
		if (currentIdentities.size === 0) this.#seen.delete(absPath);
		else this.#seen.set(absPath, currentIdentities);

		if (fresh.length === result.messages.length) {
			return result;
		}

		const reduced = summarizeDiagnosticMessages(fresh);
		return {
			...result,
			messages: fresh,
			...reduced,
			summary: unreportedSummary(
				result.unreported ?? [],
				fresh.length > 0 || !hasUnverifiedDiagnostics(result) ? reduced.summary : undefined,
				result.incomplete,
			),
		};
	}
}

export interface DiagnosticsLedgerOwner {
	diagnosticsLedger?: DiagnosticsLedger;
}

export function getDiagnosticsLedger(owner: DiagnosticsLedgerOwner): DiagnosticsLedger {
	owner.diagnosticsLedger ??= new DiagnosticsLedger();
	return owner.diagnosticsLedger;
}
