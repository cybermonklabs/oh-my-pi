/**
 * The selection contract's types (INFRA-3570 design section 1): what a caller asks a session's commit point for
 * ({@link SelectionIntent}), what preparation captures ({@link PreparedSelection}, {@link SelectionDependencies}), and
 * what the commit answers ({@link SelectionOutcome}, {@link RouteReport}).
 */
import type { AgentMessage, AgentRouteStop, PreparedModel, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort, Model } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import type { RoleWrite } from "../../config/selection-settings";
import type { ThinkingSnapshot } from "../model-controls";

export type { RoleWrite };

declare const TICKET: unique symbol;
/** A decided choice's basis: the selection generation it was decided at. Minted only by SessionCommitPoint.ticket(). */
export interface Ticket {
	readonly [TICKET]: true;
	readonly point: object;
	readonly generation: number;
}

/**
 * The effort a selection makes: `set` a new choice; `selector` a restore as the selector it is (auto or inherit:
 * prewalk's restoreEffort); `snapshot` an exact restore (a tagged prewalk withdrawal, a preparation's undo); `keep`
 * derived in the commit from the current state; `reapply` the session's selector applied again for the selected
 * model, read in the preparation's last step (after its awaits, so an effort chosen meanwhile is the one applied):
 * `auto` stays `auto`, else `preferredDefault` (the model's configured default level), else the current level. It
 * starts the `auto` bookkeeping over, as `set` does, and is recorded only when it changes the effort.
 */
export type EffortChoice =
	| { readonly kind: "set"; readonly level: ConfiguredThinkingLevel | undefined }
	| { readonly kind: "selector"; readonly level: ConfiguredThinkingLevel | undefined }
	| { readonly kind: "snapshot"; readonly snapshot: ThinkingSnapshot }
	| { readonly kind: "keep" }
	| { readonly kind: "reapply"; readonly preferredDefault?: ThinkingLevel };

export interface SelectionRecordDraft {
	readonly model?: { readonly selector: string; readonly role?: string; readonly fallback?: boolean };
	readonly effort?: {
		readonly level: ThinkingLevel | undefined;
		readonly configured: ConfiguredThinkingLevel | undefined;
	};
}

export interface SelectionIntent {
	readonly model?: Model;
	/** Default "explicit"; an explicit commit moves the explicit generation (design section 1 "Prewalk"). */
	readonly selection?: "explicit" | "automatic";
	/** Carried on prewalk restores. */
	readonly apiChosen?: boolean;
	readonly effort?: EffortChoice;
	readonly persistEffort?: boolean;
	readonly roles?: readonly RoleWrite[];
	/** `null` unsets the global default effort. */
	readonly defaultEffort?: ConfiguredThinkingLevel | null;
	/** `"derive"`: the record the commit derives (role from the intent). */
	readonly record?: SelectionRecordDraft | "derive" | "none";
	/** The role a derived model record names; default: the first role write's role, else "default". */
	readonly recordRole?: string;
	/** A decided choice: the ticket it was decided at. */
	readonly basis?: Ticket;
	/** The caller's own veto, asked in the commit's validation. */
	readonly cancel?: () => boolean;
	/** Presets only: a failure in preparation still writes the roles and the default effort. */
	readonly settingsFirst?: true;
}

export type CommittedRoute =
	/** `undefined`: the session holds no model (a role-only choice). */
	| { readonly installed: Model | undefined }
	| {
			readonly deferred: "streaming" | "model-return";
			readonly predicted: Model;
			readonly installed: Promise<RouteReport>;
	  };

export type SelectionOutcome =
	| {
			readonly kind: "committed";
			readonly generation: number;
			readonly route: CommittedRoute;
			readonly owed?: "hold";
			readonly failuresAfterCommit: readonly unknown[];
	  }
	| { readonly kind: "superseded" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "failed"; readonly error: unknown; readonly settings?: "written" };

export type RouteReport =
	| { readonly kind: "installed"; readonly route: Model; readonly kept: boolean }
	| { readonly kind: "refused"; readonly stop: AgentRouteStop }
	| { readonly kind: "failed"; readonly cause: unknown }
	| { readonly kind: "superseded" }
	| { readonly kind: "cancelled" }
	| { readonly kind: "disposed" };

export interface JournalRevision {
	readonly leafId: string | null;
	readonly entryCount: number;
	readonly bodyRevision: number;
	readonly loadRevision: number;
}

export interface SelectionDependencies {
	readonly selectionGeneration: number;
	readonly explicitGeneration: number;
	/** Moved by ConversationEdits.replace and every context install. */
	readonly conversationGeneration: number;
	readonly holdIdentity: object | undefined;
	readonly journals: readonly {
		readonly destination: "live" | "staged" | "found";
		readonly revision: JournalRevision;
	}[];
	readonly routeInputs: { readonly registryRevision: number; readonly resolverRevision: number };
	/** Earliest standing cooldown expiry among the candidates; `Infinity` if none. */
	readonly validUntilMs: number;
	readonly run: { readonly streaming: boolean; readonly pendingModelReturn: boolean };
	/** Route commits (PreparedView). */
	readonly viewInputsRevision?: number;
}

/** Opaque context built for one route; the commit asserts route === installed route. */
export interface RouteContext {
	readonly route: Model;
	readonly messages: readonly AgentMessage[];
	readonly builtFrom: JournalRevision;
}

export interface PreparedSelection {
	readonly intent: SelectionIntent;
	readonly dependencies: SelectionDependencies;
	readonly requested?: { readonly model: Model; readonly apiChosen: boolean | undefined };
	/** From Agent.prepareModel. */
	readonly route?: PreparedModel;
	readonly effort:
		| {
				readonly level: Effort | undefined;
				readonly disableReasoning: boolean;
				readonly configured: ConfiguredThinkingLevel | undefined;
		  }
		| "keep";
	readonly contexts: { readonly live?: RouteContext; readonly staged?: RouteContext; readonly found?: RouteContext };
	readonly records: SelectionRecordDraft;
	readonly settings: { readonly roles: readonly RoleWrite[]; readonly defaultEffort?: ConfiguredThinkingLevel | null };
	/** Explicit choices. */
	readonly releasesHandoff: boolean;
	/**
	 * The effort the prepared route runs at when its chain entry names one (`provider/id:high`, `:auto`): a fallback
	 * route's own level, held to the session's ceiling and fitted to it. The agent takes it in place of {@link effort}'s
	 * level when the commit installs the route; the session's own effort state stays the configured choice.
	 */
	readonly routeEffort?: { readonly level: Effort | undefined; readonly disableReasoning: boolean };
	readonly deferred?: "streaming" | "model-return";
}

export interface PublishedSelection {
	readonly requestedModel: Model | undefined;
	readonly route: Model | undefined;
	readonly effort: Effort | undefined;
	readonly configured: ConfiguredThinkingLevel | undefined;
	readonly generation: number;
}

/**
 * A write of the `auto` effort's per-turn state that is no selection (the configured selector stays `auto`), made
 * through {@link SessionCommitPoint.resolveEffort}: `classified` a user turn's classified level, kept as the base level
 * once the turn is sent (`pendingBase`, undefined when the turn resolved none); `lowered` a keyword's or an input's
 * level for the turn alone; `keep-base` the sent turn keeps its pending base level; `release-base` a cut released the
 * base level, so the next user turn classifies again.
 */
export type EffortResolution =
	| { readonly kind: "classified"; readonly level: Effort; readonly pendingBase: Effort | undefined }
	| { readonly kind: "lowered"; readonly level: Effort }
	| { readonly kind: "keep-base" }
	| { readonly kind: "release-base" };
