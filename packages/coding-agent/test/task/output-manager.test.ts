import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { AgentOutputManager, PINNED_HUD_TOGGLE_ID } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

// Contract: subagent output ids are the requested name, cleaned to `A-Za-z0-9_-`,
// then used as is the first time and suffixed (`-2`, `-3`, …) only when the same
// name recurs. A parent prefix nests ids under it. On resume the manager scans
// existing output and child-session files so it never reuses a name that would
// clobber prior state.

describe("AgentOutputManager", () => {
	it("uses the requested name verbatim and suffixes only on repeat", async () => {
		const mgr = new AgentOutputManager(() => null);

		expect(await mgr.allocate("Anna")).toBe("Anna");
		expect(await mgr.allocate("Anna")).toBe("Anna-2");
		expect(await mgr.allocate("Anna")).toBe("Anna-3");
		// A distinct name is untouched — no prefix, no suffix.
		expect(await mgr.allocate("Bob")).toBe("Bob");
	});

	it("hands each allocation to one spawn, and to no id it never allocated", async () => {
		const mgr = new AgentOutputManager(() => null);
		const allocated = await mgr.allocate("Anna");

		// The first spawn under an allocated id is the one it was allocated for; a second is not.
		expect(mgr.claimAllocation(allocated)).toBe(true);
		expect(mgr.claimAllocation(allocated)).toBe(false);
		// An id this manager never handed out: a caller's own name, a reserved one, another manager's.
		expect(mgr.claimAllocation("Anna-2")).toBe(false);
		expect(mgr.claimAllocation("NamedByItsCaller")).toBe(false);
		await mgr.reserve(["Reserved"]);
		expect(mgr.claimAllocation("Reserved")).toBe(false);
	});

	it("nests ids under a parent prefix and still suffixes repeats", async () => {
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });

		expect(await mgr.allocate("Bob")).toBe("Anna.Bob");
		expect(await mgr.allocate("Bob")).toBe("Anna.Bob-2");
		expect(await mgr.allocate("Carol")).toBe("Anna.Carol");
	});

	it("scans existing output files so a resume never clobbers prior outputs", async () => {
		using tmp = TempDir.createSync("@omp-output-manager-");
		const dir = tmp.path();
		await Bun.write(path.join(dir, "Anna.md"), "prior");
		await Bun.write(path.join(dir, "Anna-2.md"), "prior");
		await Bun.write(path.join(dir, "Bob.jsonl"), "persisted child session");
		// Unrelated tool artifacts (numeric `.log` ids) must not be mistaken for names.
		await Bun.write(path.join(dir, "7.bash.log"), "noise");

		const mgr = new AgentOutputManager(() => dir);

		expect(await mgr.allocate("Anna")).toBe("Anna-3");
		// A child JSONL without a result markdown still reserves its worker id.
		expect(await mgr.allocate("Bob")).toBe("Bob-2");
	});

	it("awaits one disk scan before concurrent allocations", async () => {
		using tmp = TempDir.createSync("@omp-output-manager-");
		const dir = tmp.path();
		await Bun.write(path.join(dir, "Anna.jsonl"), "persisted child session");
		const mgr = new AgentOutputManager(() => dir);

		expect(await Promise.all([mgr.allocate("Anna"), mgr.allocate("Anna")])).toEqual(["Anna-2", "Anna-3"]);
	});

	it("only counts files within its own prefix scope on resume", async () => {
		using tmp = TempDir.createSync("@omp-output-manager-");
		const dir = tmp.path();
		await Bun.write(path.join(dir, "Anna.Bob.md"), "child");
		await Bun.write(path.join(dir, "Anna.Bob.Carol.md"), "grandchild");
		// A different parent's child must be ignored by Anna's manager.
		await Bun.write(path.join(dir, "Other.Bob.md"), "elsewhere");

		const mgr = new AgentOutputManager(() => dir, { parentPrefix: "Anna" });

		expect(await mgr.allocate("Bob")).toBe("Anna.Bob-2");
		expect(await mgr.allocate("Dave")).toBe("Anna.Dave");
	});

	it("matches its parent prefix on disk without regard to letter case", async () => {
		// `anna.Bob.jsonl` and `Anna.Bob.jsonl` name one transcript on a case-insensitive volume.
		using tmp = TempDir.createSync("@omp-output-manager-");
		await Bun.write(path.join(tmp.path(), "anna.Bob.jsonl"), "child");
		await Bun.write(path.join(tmp.path(), "Other.Carol.md"), "other parent's child");
		const mgr = new AgentOutputManager(() => tmp.path(), { parentPrefix: "Anna" });
		expect(await mgr.allocate("bob")).toBe("Anna.bob-2");
		expect(await mgr.allocate("Carol")).toBe("Anna.Carol");
	});

	it("scans the folder that holds its parent's child transcripts when nested", async () => {
		// Anna's children write `<root>/Anna/Anna.<id>.jsonl`; scanning `<root>` would reuse `bob` and clobber its transcript.
		using tmp = TempDir.createSync("@omp-output-manager-");
		await Bun.write(path.join(tmp.path(), "Anna", "Anna.bob.jsonl"), "child");
		const options = { parentPrefix: "Anna", getSessionFile: () => path.join(tmp.path(), "Anna.jsonl") };
		const mgr = new AgentOutputManager(() => tmp.path(), options);
		expect(await mgr.allocate("bob")).toBe("Anna.bob-2");
		expect(await mgr.allocate("Carol")).toBe("Anna.Carol");
	});

	it("matches its parent prefix in reserved ids without regard to letter case", async () => {
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		await mgr.reserve(["ANNA.Dave", "Other.Eve"]);
		expect(await mgr.allocate("dave")).toBe("Anna.dave-2");
		expect(await mgr.allocate("Eve")).toBe("Anna.Eve");
	});

	it("reserves lifecycle-known ids that no longer have files on disk", async () => {
		const mgr = new AgentOutputManager(() => null);
		await mgr.reserve(["Gone", "Other"]);

		expect(await mgr.allocate("Gone")).toBe("Gone-2");
		expect(await mgr.allocate("Fresh")).toBe("Fresh");
	});

	it("reserves the advisor transcript stem so a task can't clobber __advisor.jsonl", async () => {
		const mgr = new AgentOutputManager(() => null);
		// A subagent allocated `__advisor` would write `__advisor.jsonl`, colliding with
		// the advisor transcript in the same artifacts dir; the stem is pre-reserved.
		expect(await mgr.allocate("__advisor")).toBe("__advisor-2");
		// Unrelated names sharing the prefix are unaffected.
		expect(await mgr.allocate("__advisor-notes")).toBe("__advisor-notes");
	});

	it("reserves the pinned-HUD toggle sentinel so a task can't collide with it", async () => {
		const mgr = new AgentOutputManager(() => null);
		// A subagent allocated the sentinel id would be indistinguishable from
		// the jump-list expander row in click routing; no allocated id equals it.
		expect(await mgr.allocate(PINNED_HUD_TOGGLE_ID)).not.toBe(PINNED_HUD_TOGGLE_ID);
		// Unrelated names that begin like a reserved name are unaffected.
		expect(await mgr.allocate("omp-other")).toBe("omp-other");
	});

	it("reserves each fixed entry name of the session folder, in any letter case", async () => {
		// Each name is an entry the session folder keeps; an id writes `<id>.jsonl` and takes `<id>/` as its
		// own folder. Any letter case, because a case-insensitive volume folds it.
		const names = ["local", "Local", "LOCAL", "btw-history", "annotation-drafts", "url-search", "URL-Search"];
		const ids = await Promise.all(names.map(name => new AgentOutputManager(() => null).allocate(name)));
		expect(ids).toEqual(names.map(name => `${name}-2`));
		// Names that only share a prefix keep their names.
		const mgr = new AgentOutputManager(() => null);
		expect(await mgr.allocate("localhost")).toBe("localhost");
		expect(await mgr.allocate("local-notes")).toBe("local-notes");
		expect(await mgr.allocate("url-search-cache")).toBe("url-search-cache");
	});

	it("cleans a requested name before it tests it against the reserved names", async () => {
		// Uncleaned, `./local` dodges the `local` reservation yet names the session's `local/` folder.
		expect(await new AgentOutputManager(() => null).allocate("./local")).toBe("local-2");
		expect(await new AgentOutputManager(() => null).allocate("../x")).toBe("x");
	});

	it("keeps a fixed session-folder name under a parent prefix", async () => {
		// `Anna.local` names no entry of the session folder, so bumping it would rename the child for nothing.
		const mgr = new AgentOutputManager(() => null, { parentPrefix: "Anna" });
		expect(await mgr.allocate("local")).toBe("Anna.local");
		expect(await mgr.allocate("url-search")).toBe("Anna.url-search");
	});

	it("keeps ids unique without regard to letter case, in the case each was asked for", async () => {
		// Two ids that differ only in letter case name one transcript on a case-insensitive volume.
		const mgr = new AgentOutputManager(() => null);
		expect([await mgr.allocate("Anna"), await mgr.allocate("anna"), await mgr.allocate("ANNA")]).toEqual([
			"Anna",
			"anna-2",
			"ANNA-3",
		]);
		await mgr.reserve(["Gone"]);
		expect(await mgr.allocate("gone")).toBe("gone-2");
		using tmp = TempDir.createSync("@omp-output-manager-");
		await Bun.write(path.join(tmp.path(), "Bob.jsonl"), "persisted child session");
		expect(await new AgentOutputManager(() => tmp.path()).allocate("bob")).toBe("bob-2");
	});
});
