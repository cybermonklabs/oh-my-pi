import { expect, it } from "bun:test";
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
