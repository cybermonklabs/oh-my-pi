/**
 * omp/provider-send (scripts/oxlint/rules/provider-send.mjs): in every package's source but pi-ai's, only the modules
 * the rule's SEND_MODULES names import a send, and coding-agent's go through session/provider-send.ts with a
 * `noConversation("<key>")` ticket its NO_CONVERSATION_REQUESTS entry names. Real oxlint over
 * scripts/oxlint/fixtures/provider-send: each tree holds small pi-ai, pi-agent-core and pi-mnemopi packages (their
 * package.json `exports` copied from the repository's), so the rule resolves each import to its module and
 * declaration as it does in the repository. Each planted site in `bad` is found at its line, and `good`, which holds
 * the allowed forms (the send modules' own imports, type imports, imports of non-sends by package and by relative
 * path, overrides passed by literal, tickets in their census files, a barrel that shadows the root's sends, a
 * package's own use of its send module), is clean.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import { lintFixture, type OxlintFinding } from "./oxlint";

const READER_PLANTS = "packages/coding-agent/src/planted/reader-plants.ts";

describe("omp/provider-send", () => {
	let bad: OxlintFinding[] = [];
	beforeAll(async () => {
		bad = await lintFixture("provider-send", "bad");
	});

	/** The lines the rule reports in `file` of the bad tree. */
	const linesOf = (file: string) =>
		bad.filter(f => f.rule === "omp/provider-send" && f.file === file).map(f => f.line);

	it("finds each send planted in coding-agent by name, by form and beside the send module, and each bad ticket", () => {
		expect({
			// `new Agent(` without a streamFn: no options, options it cannot read, a spread, `streamFn: undefined`;
			// `Agent` taken as a value; a oneshot without its completeImpl; a compaction without beforeDispatch; a
			// class that extends Agent.
			agents: linesOf("packages/coding-agent/src/planted/agents.ts"),
			// Namespace, default, `import = require`, `export *` of a subpath, `export *` of the root that shadows
			// none of its sends, a re-export, `import()` bound whole, destructured, read as a member, `require()`.
			forms: linesOf("packages/coding-agent/src/planted/forms.ts"),
			// Value imports: root, aliased, beside a type specifier, a subpath, two provider modules (one by `.js`),
			// the model-call guard of a direct request, and pi-agent-core's agent loop.
			imports: linesOf("packages/coding-agent/src/planted/imports.ts"),
			// Tickets (through an alias): a key used twice, a key another file owns, a key the census lacks, a key it
			// cannot read, no key, and `noConversation` taken as a value.
			tickets: linesOf("packages/coding-agent/src/planted/tickets.ts"),
			// Beside the send module, in its directory and under a name that starts like it.
			beside: [
				...linesOf("packages/coding-agent/src/session/planted-sender.ts"),
				...linesOf("packages/coding-agent/src/session/provider-send-extra.ts"),
			],
			// A census entry whose file does not exist.
			census: linesOf("packages/coding-agent/src/session/session-request-census.ts"),
		}).toEqual({
			agents: [7, 8, 9, 10, 11, 13, 14, 15, 19],
			forms: [1, 2, 3, 5, 6, 7, 10, 11, 12, 13],
			imports: [2, 3, 4, 5, 6, 7, 8, 9],
			tickets: [6, 7, 8, 9, 10, 14],
			beside: [1, 1],
			census: [1],
		});
	});

	it("finds the reader plants that name a send by its package: aliased, a namespace, a provider, `import()`, an override sender", () => {
		expect({
			newFile: linesOf(READER_PLANTS).filter(line => line !== 5 && line !== 6),
			existingFile: linesOf("packages/coding-agent/src/utils/title-generator.ts"),
			newPackageImport: linesOf("packages/coding-agent/src/zz-provider-package.ts"),
			existingPackageImport: linesOf("packages/coding-agent/src/mnemopi/backend.ts"),
		}).toEqual({ newFile: [1, 2, 3, 8, 20], existingFile: [4], newPackageImport: [1], existingPackageImport: [1] });
	});

	it("finds a pi-ai send imported by a relative path into packages/ai", () => {
		expect({
			plant: linesOf(READER_PLANTS).filter(line => line === 5),
			relative: linesOf("packages/coding-agent/src/zz-provider-relative.ts"),
		}).toEqual({ plant: [5], relative: [1] });
	});

	it("finds an export of another package's module that wraps a send: pi-mnemopi's callConfiguredCompletion", () => {
		expect(linesOf(READER_PLANTS).filter(line => line === 6)).toEqual([6]);
		expect(bad.find(f => f.file === READER_PLANTS && f.line === 6)?.message).toContain(
			"`callConfiguredCompletion` of packages/mnemopi/src/core/local-llm.ts, which imports `completeSimple` of packages/ai/src/stream.ts",
		);
	});

	it("finds a send in pi-mnemopi's and pi-agent-core's own sources outside their send modules", () => {
		expect({
			mnemopi: linesOf("packages/mnemopi/src/zz-provider-package.ts"),
			agent: linesOf("packages/agent/src/planted-loop.ts"),
		}).toEqual({ mnemopi: [1], agent: [2] });
	});

	it("finds a pi-ai export no list classifies, where it is declared and where it is imported", () => {
		expect({
			declared: linesOf("packages/ai/src/unlisted.ts"),
			imported: linesOf("packages/coding-agent/src/planted/unlisted.ts"),
		}).toEqual({ declared: [2], imported: [1] });
		expect(bad.find(f => f.file === "packages/ai/src/unlisted.ts")?.message).toContain(
			"classifies neither as a send nor as a non-send",
		);
	});

	it("reports nothing else in the bad tree: not the send modules, not pi-ai's classified exports", () => {
		expect([...new Set(bad.map(f => `${f.rule} ${f.file}`))].sort()).toEqual(
			[
				"packages/agent/src/planted-loop.ts",
				"packages/ai/src/unlisted.ts",
				"packages/coding-agent/src/mnemopi/backend.ts",
				"packages/coding-agent/src/planted/agents.ts",
				"packages/coding-agent/src/planted/forms.ts",
				"packages/coding-agent/src/planted/imports.ts",
				READER_PLANTS,
				"packages/coding-agent/src/planted/tickets.ts",
				"packages/coding-agent/src/planted/unlisted.ts",
				"packages/coding-agent/src/session/planted-sender.ts",
				"packages/coding-agent/src/session/provider-send-extra.ts",
				"packages/coding-agent/src/session/session-request-census.ts",
				"packages/coding-agent/src/utils/title-generator.ts",
				"packages/coding-agent/src/zz-provider-package.ts",
				"packages/coding-agent/src/zz-provider-relative.ts",
				"packages/mnemopi/src/zz-provider-package.ts",
			]
				.map(file => `omp/provider-send ${file}`)
				.sort(),
		);
		expect(linesOf(READER_PLANTS)).toEqual([1, 2, 3, 5, 6, 8, 20]);
	});

	it("passes the send modules, the allowed forms and tickets that match their census entries", async () => {
		expect(await lintFixture("provider-send", "good")).toEqual([]);
	});
});
