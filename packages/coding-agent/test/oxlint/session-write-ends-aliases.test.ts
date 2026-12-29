/**
 * The writer census rules over one file's aliases: a plain manager name taken into a local, a destructured
 * property of a manager, and a writer ending taken by a declared or an assigned destructuring. A receiver that is
 * no manager's is counted by none of them.
 */
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runOxlint } from "./oxlint";

const file = "packages/coding-agent/src/review-manager-aliases.ts";
const source = `export function probe(manager, component) {
  const aliased = manager;
  void aliased.fork();
  const { manager: moved } = { manager };
  void moved.newSession();
  moved.seal();
  const { releaseRetainedEntries } = aliased;
  releaseRetainedEntries.call(aliased);
  let release;
  ({ releaseRetainedEntries: release } = aliased);
  release.call(aliased);
  component.seal();
  manager.releaseRetainedEntries();
}
`;
const rules = {
	"omp/session-manager-census": "error",
	"omp/leaf-move-census": "error",
	"omp/instance-change-file-moves": "error",
	"omp/session-write-ends": "error",
};

async function findings() {
	using dir = TempDir.createSync("@wake-r18-aliases-");
	const target = dir.join(file);
	await Bun.write(target, source);
	return (await runOxlint({ root: dir.path(), rules })).map(f => `${f.rule}:${f.line}`);
}

test("writer census recognises plain-manager aliases, object-property aliases and the destructured declaration", async () => {
	const actual = await findings();
	console.log(actual);
	for (const row of [
		"omp/session-manager-census:2", "omp/leaf-move-census:3", "omp/instance-change-file-moves:3",
		"omp/session-manager-census:4", "omp/instance-change-file-moves:5", "omp/session-write-ends:6",
		"omp/session-write-ends:7", "omp/session-write-ends:13",
	]) {
		expect(actual).toContain(row);
	}
	expect(actual.some(row => row.endsWith(":12"))).toBe(false);
});

test("taking the same writer in a destructuring assignment is also counted", async () => {
	const actual = await findings();
	expect(actual).toContain("omp/session-write-ends:7");
	expect(actual).toContain("omp/session-write-ends:10");
});
