# The `omp` oxlint plugin

The repository's own oxlint rules. AGENTS.md bans tests that read an implementation file and assert on its
text; a structural invariant of the source (which files call an API, what a call must pass) is a lint rule
here instead. `oxlint .` runs these rules with the others, so `bun run lint:tools` and `bun run check:tools`
(and CI's `check:ts`) fail on a violation, and editors with the oxc extension show it.

| Path | What |
|---|---|
| `omp-plugin.mjs` | The plugin `.oxlintrc.json` loads (`jsPlugins`). Every `rules/<name>.mjs` is the rule `omp/<name>`; no list names it. |
| `rules/<name>.mjs` | One rule per file. |
| `repo-path.mjs` | `repoPath(context)`: the linted file's path from the repository root, for rules that key on it. |
| `module-graph.mjs` | `moduleGraph(root)`: the repository file an import specifier loads (the workspace packages' `exports` maps, relative paths, index files, `.ts` for `.js`), and the declaration a name reaches through re-exports, for rules that decide by what an import reaches rather than by its text. |
| `fixtures/<name>/<tree>/` | Each rule's fixture trees. `oxlint .` ignores them (`ignorePatterns`). |
| `packages/coding-agent/test/oxlint/<name>.test.ts` | Each rule's test; the helper is `packages/coding-agent/test/oxlint/oxlint.ts`. |

## The rules

Each file's header says what the rule holds, which forms it reads and what it cannot see. In name order:

| Rule | Holds | Reads |
|---|---|---|
| `omp/agent-selection-writes` | The agent's route, effort and context (`.agent.setModel/replaceMessages/setThinkingLevel/installPrepared`, `.installPrepared`, assignments to `.state.model/messages/thinkingLevel`) are written only by the selection commit, or by a holder its table lists with a count and a reason. | `packages/coding-agent/src`, except `src/session/selection/` |
| `omp/model-route-census` | Every route-hook agent (a plain route hook or the session's own) and every `AgentBeforeModelCall` writer and reader is in the census, and the session keeps its return to the requested model. | `packages/*/src` |
| `omp/provider-send` | Every model request leaves through a send module, and coding-agent's through its send point (`session/provider-send.ts`), whose send functions each take a ticket; a no-conversation ticket names its use in `NO_CONVERSATION_REQUESTS`, and every value export of pi-ai and pi-agent-core is classified as a send or a non-send. | `packages/*/src` (in pi-ai's own files, only the classification of its exports) |
| `omp/selection-commit-sync` | The selection commit is one synchronous step (no `await`, async function, promise callback, timer or microtask), and no `SelectionWriters` reference it is handed is returned or stored. | `packages/coding-agent/src/session/selection/commit.ts` |
| `omp/selection-effort-in-commit` | An effort chosen with a model goes into that selection: no effort setter after a selection's await earlier in the same function (closed blocks included) or in a selection's `.then/.catch/.finally` callback. Its table of exceptions is empty. | `packages/coding-agent/src` |
| `omp/sql-store-error` | Every error authored with a `SqlSessionStorage:` message is a `StoreError`, so the SQL session store keeps its message. | `packages/*/src` |

## Write a rule

Add `rules/<name>.mjs`. Its default export is an ESLint-shaped rule:

```js
// rules/no-planted-call.mjs: the rule omp/no-planted-call
export default {
	meta: { type: "problem", docs: { description: "what the rule holds, and why" } },
	create(context) {
		return {
			CallExpression(node) {
				if (node.callee.type === "Identifier" && node.callee.name === "plantedCall") {
					context.report({ node, message: "say what is wrong here and what to do instead" });
				}
			},
		};
	},
};
```

- Rules are plain ESM JavaScript with `node:` imports only. oxlint runs a plugin in the runtime that starts
  its launcher: node where CI has node on `PATH`, bun's node shim under a `bun run` without one. TypeScript
  rule files would need a node with type stripping.
- The tree is ESTree with the TypeScript-ESTree node types. Visitor keys are node types; `<Type>:exit` runs
  on leaving a node, and `Program:exit` once a file is read (a rule that counts sites reports there).
- A rule whose verdict depends on the file takes its path from `repoPath(context)`
  (`import { repoPath } from "../repo-path.mjs"`), never from `context.filename` directly, so its test can
  lint a fixture tree that mirrors the repository's paths.
- A rule with options declares `meta.schema` (and `meta.defaultOptions` for defaults); `context.options`
  holds them.
- A message says which invariant broke and what to do: the person reading it has only the message.

## Test it

A rule's test runs real oxlint (the repository's `node_modules/oxlint`) on fixture trees: a tree with planted
violations, where it expects each finding by file and line, and a clean tree, where it expects none.

- `fixtures/<name>/bad/` and `fixtures/<name>/good/` mirror the repository's paths
  (`fixtures/<name>/bad/packages/agent/src/agent.ts`): the helper names the tree's root in the config's
  `settings.omp.root`, which `repoPath` reads. Fixture files are `.ts`; keep them formatted
  (`check:tools` runs `oxfmt --check` over `scripts/**/*.ts`) and give each planted violation a line of
  its own.
- `packages/coding-agent/test/oxlint/<name>.test.ts`:

  ```ts
  import { describe, expect, it } from "bun:test";
  import { lintFixture } from "./oxlint";

  describe("omp/no-planted-call", () => {
  	it("reports each planted violation", async () => {
  		const findings = await lintFixture("no-planted-call", "bad");
  		expect(findings.map(({ file, line }) => ({ file, line }))).toEqual([{ file: "packages/a/src/a.ts", line: 3 }]);
  	});

  	it("reports nothing on the clean tree", async () => {
  		expect(await lintFixture("no-planted-call", "good")).toEqual([]);
  	});
  });
  ```

  `lintFixture(rule, tree, options?)` enables `omp/<rule>` alone. It throws when oxlint fails to load the
  plugin, refuses the config, or lints fewer files than the tree holds, so an empty result means every file
  was linted and nothing reported. `runOxlint` takes any rules, plugin and root.
- Run it from `packages/coding-agent`: `bun test test/oxlint/<name>.test.ts`. CI runs it with the package's
  other tests.
- Show the test can fail: weaken the rule so it misses a planted violation and watch the test go red.

## Enable it

In `.oxlintrc.json`, at `error`:

- A rule for every linted file: `"omp/<name>": "error"` in the top-level `rules`.
- A rule for some files: the same line in the `rules` of the `overrides` entry whose `files` are its scope;
  add an entry only for a scope no entry has. oxlint resolves `files` from the repository root.

Keep each `rules` map in name order, so branches that add rules at the same time touch different lines.
A finding prints as `omp(<name>)`. A rule the config enables that the plugin lacks stops oxlint.
