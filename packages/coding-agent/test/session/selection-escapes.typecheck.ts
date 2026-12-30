/**
 * INFRA-3570 design section 5: a write that goes around the session's commit point does not compile. Each statement
 * below is one such write, and the `@ts-expect-error` above it names the error it must raise. `check:types` compiles
 * this file (the package's tsconfig includes `test`); `bun test` never runs it (its name does not end in `.test.ts`).
 * A form that compiles again leaves its directive unused, which `check:types` reports as TS2578.
 */
import { Effort } from "@oh-my-pi/pi-ai";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";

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
