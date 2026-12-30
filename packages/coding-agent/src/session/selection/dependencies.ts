/**
 * The dependency key of a prepared selection (INFRA-3570 design section 1, "Prepare"): the values each prepared value
 * was computed from, captured with the data. The commit captures them again and compares ({@link dependencyChanges}):
 * what changed decides whether the choice prepares again or answers `superseded` (`validate`, `commit.ts`). The
 * validity deadline is not compared here: the commit checks the clock against it.
 */
import type { JournalRevision, SelectionDependencies } from "./types";

/** What {@link captureDependencies} reads: each value as it stood when the prepared value was computed from it. */
export interface DependencySources {
	readonly selectionGeneration: number;
	readonly explicitGeneration: number;
	readonly conversationGeneration: number;
	readonly holdIdentity: object | undefined;
	readonly journals: SelectionDependencies["journals"];
	/** `ModelRegistry.routeInputsRevision`. */
	readonly registryRevision: number;
	/** `Agent.modelResolverRevision`. */
	readonly resolverRevision: number;
	readonly validUntilMs: number;
	readonly streaming: boolean;
	readonly pendingModelReturn: boolean;
	readonly viewInputsRevision?: number;
}

/** The first captured value that differs between two keys, named for the log and the tests. */
export type DependencyChange =
	| {
			readonly kind:
				| "selectionGeneration"
				| "explicitGeneration"
				| "conversationGeneration"
				| "holdIdentity"
				| "registryRevision"
				| "resolverRevision"
				| "run"
				| "viewInputsRevision";
	  }
	| {
			readonly kind: "journal";
			readonly destination: "live" | "staged" | "found";
			readonly field: keyof JournalRevision;
	  };

/** The key of a prepared value, from what it was computed from. */
export function captureDependencies(sources: DependencySources): SelectionDependencies {
	return {
		selectionGeneration: sources.selectionGeneration,
		explicitGeneration: sources.explicitGeneration,
		conversationGeneration: sources.conversationGeneration,
		holdIdentity: sources.holdIdentity,
		journals: sources.journals.map(({ destination, revision }) => ({ destination, revision: { ...revision } })),
		routeInputs: { registryRevision: sources.registryRevision, resolverRevision: sources.resolverRevision },
		validUntilMs: sources.validUntilMs,
		run: { streaming: sources.streaming, pendingModelReturn: sources.pendingModelReturn },
		...(sources.viewInputsRevision !== undefined ? { viewInputsRevision: sources.viewInputsRevision } : {}),
	};
}

/**
 * The first difference between `prepared`, the key a selection was prepared at, and `current`, the same values read
 * at its commit; undefined when none differs ({@link dependencyChanges} lists all of them).
 */
export function compareDependencies(
	prepared: SelectionDependencies,
	current: SelectionDependencies,
): DependencyChange | undefined {
	return dependencyChanges(prepared, current)[0];
}

/**
 * Every difference between `prepared`, the key a selection was prepared at, and `current`, the same values read at its
 * commit, in the order of the key; empty when none differs. Each journal `prepared` holds is compared with `current`'s
 * journal of the same destination: its leaf, entry count, body revision (an in-place rewrite) and load revision (older
 * history read, the cold cut moved). A journal `current` lacks counts as changed.
 */
export function dependencyChanges(prepared: SelectionDependencies, current: SelectionDependencies): DependencyChange[] {
	const changes: DependencyChange[] = [];
	if (prepared.selectionGeneration !== current.selectionGeneration) changes.push({ kind: "selectionGeneration" });
	if (prepared.explicitGeneration !== current.explicitGeneration) changes.push({ kind: "explicitGeneration" });
	if (prepared.conversationGeneration !== current.conversationGeneration) {
		changes.push({ kind: "conversationGeneration" });
	}
	if (prepared.holdIdentity !== current.holdIdentity) changes.push({ kind: "holdIdentity" });
	for (const { destination, revision } of prepared.journals) {
		const now = current.journals.find(journal => journal.destination === destination)?.revision;
		if (!now) {
			changes.push({ kind: "journal", destination, field: "leafId" });
			continue;
		}
		if (revision.leafId !== now.leafId) changes.push({ kind: "journal", destination, field: "leafId" });
		if (revision.entryCount !== now.entryCount) changes.push({ kind: "journal", destination, field: "entryCount" });
		if (revision.bodyRevision !== now.bodyRevision) {
			changes.push({ kind: "journal", destination, field: "bodyRevision" });
		}
		if (revision.loadRevision !== now.loadRevision) {
			changes.push({ kind: "journal", destination, field: "loadRevision" });
		}
	}
	if (prepared.routeInputs.registryRevision !== current.routeInputs.registryRevision) {
		changes.push({ kind: "registryRevision" });
	}
	if (prepared.routeInputs.resolverRevision !== current.routeInputs.resolverRevision) {
		changes.push({ kind: "resolverRevision" });
	}
	if (
		prepared.run.streaming !== current.run.streaming ||
		prepared.run.pendingModelReturn !== current.run.pendingModelReturn
	) {
		changes.push({ kind: "run" });
	}
	if (prepared.viewInputsRevision !== undefined && prepared.viewInputsRevision !== current.viewInputsRevision) {
		changes.push({ kind: "viewInputsRevision" });
	}
	return changes;
}
