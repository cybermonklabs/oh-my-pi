/**
 * omp/provider-send (scripts/oxlint/rules/provider-send.mjs): in packages/coding-agent/src, only
 * session/provider-send.ts puts a request on a provider's wire, and each `noConversation("<key>")` ticket is the one
 * use its NO_CONVERSATION_REQUESTS entry names. Real oxlint over scripts/oxlint/fixtures/provider-send: each planted
 * site in `bad` is found at its line, and `good`, which holds the allowed forms (the send module's own imports, type
 * imports, modules without an entry point, overrides passed by literal, tickets in their census files, a barrel that
 * shadows the root's entry points), is clean. Files outside packages/coding-agent/src are not read.
 */
import { describe, expect, it } from "bun:test";
import { lintFixture } from "./oxlint";

describe("omp/provider-send", () => {
	it("finds each planted send outside the send module and each ticket its census does not hold", async () => {
		const findings = await lintFixture("provider-send", "bad");

		expect(findings.map(({ rule, file, line }) => `${rule} ${file}:${line}`)).toEqual([
			// `new Agent(` without a streamFn: no options, options it cannot read, a spread, `streamFn: undefined`.
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:7",
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:8",
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:9",
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:10",
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:11",
			// `Agent` taken as a value, so its construction is out of sight.
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:13",
			// A oneshot without its completeImpl; a compaction without beforeDispatch for its own fetches.
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:14",
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:15",
			// A class that extends Agent.
			"omp/provider-send packages/coding-agent/src/planted/agents.ts:19",
			// Forms whose names the rule cannot read: namespace, default, `import = require`, `export *` of a
			// subpath, `export *` of the root that shadows none of its entry points.
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:1",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:2",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:3",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:5",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:6",
			// A re-export of an entry point.
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:7",
			// `import()` bound whole; destructured to an entry point; read as a member; `require()` bound whole.
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:10",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:11",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:12",
			"omp/provider-send packages/coding-agent/src/planted/forms.ts:13",
			// Value imports: root, aliased, beside a type specifier, a subpath, two provider modules (one by `.js`),
			// the model-call guard of a direct request, and pi-agent-core's agent loop.
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:2",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:3",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:4",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:5",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:6",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:7",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:8",
			"omp/provider-send packages/coding-agent/src/planted/imports.ts:9",
			// Tickets (through an alias): a key used twice, a key another file owns, a key the census lacks, a key
			// it cannot read, no key, and `noConversation` taken as a value.
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:6",
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:7",
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:8",
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:9",
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:10",
			"omp/provider-send packages/coding-agent/src/planted/tickets.ts:14",
			// Beside the send module, in its directory and under a name that starts like it.
			"omp/provider-send packages/coding-agent/src/session/planted-sender.ts:1",
			"omp/provider-send packages/coding-agent/src/session/provider-send-extra.ts:1",
			// A census entry whose file does not exist.
			"omp/provider-send packages/coding-agent/src/session/session-request-census.ts:1",
		]);
	});

	it("passes the send module, the allowed forms and tickets that match their census entries", async () => {
		expect(await lintFixture("provider-send", "good")).toEqual([]);
	});
});
