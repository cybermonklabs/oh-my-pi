/**
 * INFRA-3570 design section 5: a write that goes around the session's commit point does not compile. Each statement
 * below is one such write, and the `@ts-expect-error` above it names the error it must raise. `check:types` compiles
 * this file (the package's tsconfig includes `test`); `bun test` never runs it (its name does not end in `.test.ts`).
 * A form that compiles again leaves its directive unused, which `check:types` reports as TS2578.
 */
import { Effort } from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import type { ModelPresetSession } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type {
	ModelControls,
	ModelControlsHost,
	ThinkingSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/model-controls";
import type { PrewalkCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import type { SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import type { TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";

declare const settings: Settings;
declare const host: ModelControlsHost;

// Selection settings: only a holder of a selection settings writer writes them, and an instance built by
// `Settings.isolated()` seeds them; a plain `Settings` takes no writer-less form.

// (b) a role set beside the selection, as `modes/setup.ts` did after its `select`
// @ts-expect-error TS2684: the writer-less form takes only an isolated instance
settings.setProjectModelRole("default", "p/m");

// (c) a role set by the model controls' host after a committed selection
// @ts-expect-error TS2684: the writer-less form takes only an isolated instance
host.settings.setModelRole("default", "p/m");

// The generic handle methods refuse a selection setting.
// @ts-expect-error TS2684: a selection setting is not an ordinary write target
cfgDefaultThinkingLevel.set(settings, Effort.High);
// @ts-expect-error TS2684: a selection setting is not an ordinary write target
cfgModelRoles.override(settings, {});

// @ts-expect-error TS2684: the writer-less form takes only an isolated instance
settings.clearProjectModelRole("default");

// The generic `Settings` methods take ordinary settings only.
// @ts-expect-error TS2345: a selection setting is not an ordinary setting
settings.writeEntry(cfgModelRoles, "default", "x");

// Session selections: a model or an effort is chosen through the session's commit point (`AgentSession.select` and
// the selection methods over it), and the session's selection records are written only by that commit point.
declare const m: Model;
declare const s: ModelPresetSession;
declare const controls: ModelControls;
declare const session: AgentSession;
declare const snap: ThinkingSnapshot;

// (a) a preset that switches the model, then sets the effort after the switch's await: its session has `select` only
// @ts-expect-error TS2339: a preset's session has no setModel
s.setModel(m, "default", { persist: false });
// @ts-expect-error TS2339: a preset's session has no setThinkingLevel
s.setThinkingLevel(Effort.High);

// (c) the model controls record a committed selection themselves, or set an effort outside a selection
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
host.sessionManager.appendModelChange("p/m");
// @ts-expect-error TS2551 (TS2339 with a suggestion): the model controls hold no effort setter; an effort is a selection
controls.setThinkingLevel(Effort.Low);

// (d) the session records a switch's model beside its adoption, or restores an effort after a selection's await
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
session.sessionManager.appendModelChange("p/m");
// @ts-expect-error TS2551 (TS2339 with a suggestion): the model controls restore no effort; a restore is a selection
controls.restoreThinkingSnapshot(snap);

// Every host the session hands its manager to holds it served.
declare const recoveryHost: TurnRecoveryHost;
declare const maintenanceHost: SessionMaintenanceHost;
declare const prewalkHost: PrewalkCoordinatorHost;
declare const ttsrHost: TtsrCoordinatorHost;
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
recoveryHost.sessionManager.appendThinkingLevelChange("high");
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
maintenanceHost.sessionManager.appendModelChange("p/m");
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
prewalkHost.sessionManager.appendModelChange("p/m");
// @ts-expect-error TS2349: the served manager's record methods are the commit point's
ttsrHost.sessionManager.appendThinkingLevelChange("high");
