import { expect, it } from "bun:test";
import { getStreamFirstEventTimeoutMs, getStreamIdleTimeoutMs } from "@oh-my-pi/pi-ai/utils/idle-iterator";
import "@oh-my-pi/pi-coding-agent/config/all-settings";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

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
