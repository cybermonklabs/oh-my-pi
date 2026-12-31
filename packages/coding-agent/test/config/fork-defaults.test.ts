import { expect, it } from "bun:test";
import { getStreamFirstEventTimeoutMs, getStreamIdleTimeoutMs } from "@oh-my-pi/pi-ai/utils/idle-iterator";
import "@oh-my-pi/pi-coding-agent/config/all-settings";
import { type AnySetting, lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEvalToolsEnabled } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgComposerPredictions } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgCompactionMethodOrder } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgCodexResetsExpirySalvage, cfgProvidersWebKeyless } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskCapEffortAtParent, cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgAsyncPrintWake, cfgGrepContextAfter, cfgGrepContextBefore } from "@oh-my-pi/pi-coding-agent/tools/settings";

/** The value omp reads for `setting` with no config file, no runtime override and its variable unset. */
function appDefault(setting: AnySetting): unknown {
	const name = setting.envName;
	const saved = name === undefined ? undefined : Bun.env[name];
	if (name !== undefined) delete Bun.env[name];
	try {
		return setting.get(Settings.isolated());
	} finally {
		if (name !== undefined && saved !== undefined) Bun.env[name] = saved;
	}
}

/** The defaults of the deployed line, against v19.9.0's own. */
const KEPT_SETTINGS: ReadonlyArray<readonly [AnySetting, unknown]> = [
	[cfgComposerPredictions, false],
	[cfgCompactionMethodOrder, ["remote", "snapcompact", "handoff", "shake", "soft"]],
	[cfgTaskMaxRecursionDepth, 2],
	[cfgEvalToolsEnabled, true],
	[cfgGrepContextBefore, 1],
	[cfgGrepContextAfter, 3],
	[cfgAsyncPrintWake, false],
	[cfgCodexResetsExpirySalvage, false],
	[cfgProvidersWebKeyless, true],
	[cfgTaskCapEffortAtParent, false],
];

it.each(KEPT_SETTINGS.map(([setting, value]) => [setting.id, setting, value] as const))(
	"keeps the default of %s",
	(_id, setting, value) => {
		expect(appDefault(setting)).toEqual(value);
	},
);

/** An upstream release can change these defaults again without a merge conflict, and this test shows it. */
it("registers the defaults that the fork keeps", () => {
	const kept = {
		"edit.mode": "hashline",
		"providers.anthropic.cacheKeepalive": false,
		"compaction.idleEnabled": false,
	};
	expect(Object.fromEntries(Object.keys(kept).map(id => [id, lookup(id)?.default]))).toEqual(kept);
});

const STREAM_TIMEOUT_ENV = [
	"PI_STREAM_IDLE_TIMEOUT_MS",
	"PI_OPENAI_STREAM_IDLE_TIMEOUT_MS",
	"PI_STREAM_FIRST_EVENT_TIMEOUT_MS",
] as const;

/** The value `read` returns with the stream timeout variables unset: the built-in default. */
function builtInDefault(read: () => number | undefined): number | undefined {
	const saved = STREAM_TIMEOUT_ENV.map(key => [key, Bun.env[key]] as const);
	for (const key of STREAM_TIMEOUT_ENV) delete Bun.env[key];
	try {
		return read();
	} finally {
		for (const [key, value] of saved) if (value !== undefined) Bun.env[key] = value;
	}
}

it("keeps the 300 s stream idle default", () => {
	expect(builtInDefault(() => getStreamIdleTimeoutMs())).toBe(300_000);
});

it("keeps the 300 s stream first-event default", () => {
	expect(builtInDefault(() => getStreamFirstEventTimeoutMs())).toBe(300_000);
});
