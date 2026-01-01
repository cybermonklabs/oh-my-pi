# The `omp` oxlint plugin

The repository's own oxlint rules. AGENTS.md bans tests that read an implementation file and assert on its
text; a structural invariant of the source (which files call an API, what a call must pass) is a lint rule
here instead. `oxlint .` runs these rules with the others, so `bun run lint:tools` and `bun run check:tools`
(and CI's `check:ts`) fail on a violation, and editors with the oxc extension show it.

| Path                                               | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `omp-plugin.mjs`                                   | The plugin `.oxlintrc.json` loads (`jsPlugins`). Every `rules/<name>.mjs` is the rule `omp/<name>`; no list names it.                                                                                                                                                                                                                                                                                                                                                                                    |
| `rules/<name>.mjs`                                 | One rule per file.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `repo-path.mjs`                                    | `repoPath(context)`: the linted file's path from the repository root, for rules that key on it.                                                                                                                                                                                                                                                                                                                                                                                                          |
| `lib/<name>.mjs`                                   | Helpers the rules share; the plugin loads no rule from here. `receivers.mjs` reads which expressions of a file hold an object of a type (a job row for `task-job-registration`), and which have a type it cannot read; `writer-views.mjs` names the full types, the writer members the views leave out, and the private fields that hold a full type beside its view, for the session-manager, job and bus rules; `key-values.mjs` reads which strings an expression may hold (a computed member's key). |
| `gen-writer-carriers.ts`                           | Generates `lib/writer-carriers.mjs`, the carrier table of `omp/writer-type-casts`, from the types of packages/coding-agent/src (`bun run gen:writer-carriers`). `--check` exits 1 while the table is stale; `packages/coding-agent/test/oxlint/writer-carriers.test.ts` runs it.                                                                                                                                                                                                                         |
| `survey/<name>.mjs`                                | Plugins of their own that a generator runs over the source; they check nothing. `survey/writer-carriers.mjs` reports each interface, type alias and class of a file with the type names it names, for `gen-writer-carriers.ts`.                                                                                                                                                                                                                                                                          |
| `fixtures/<name>/<tree>/`                          | Each rule's fixture trees. `oxlint .` ignores them (`ignorePatterns`).                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `packages/coding-agent/test/oxlint/<name>.test.ts` | Each rule's test; the helper is `packages/coding-agent/test/oxlint/oxlint.ts`.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `module-graph.mjs` | `moduleGraph(root)`: the repository file an import specifier loads (the workspace packages' `exports` maps, relative paths, index files, `.ts` for `.js`), and the declaration a name reaches through re-exports, for rules that decide by what an import reaches rather than by its text. |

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
- oxlint gives a plugin no type information. A rule that keys a call on its receiver's type, not its name,
  reads the type from the file with `lib/receivers.mjs` (`receiverTracker`): `holds` for a receiver whose type
  names the kind anywhere, `unresolved` for one whose type the file cannot show (a rule reports a guarded call on
  it, or lists the type in `others` with why). Its header names what it cannot see. Where `check:types` can hold
  the invariant instead, give the code a type without the member (a view) and let the rule read only syntax: the
  session-manager, job and bus rules read where the full type is held, cast to or made, not which receiver a call
  has.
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
