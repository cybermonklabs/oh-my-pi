import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { relativeToDirectory, repositoryPath } from "../../src/utils/git-pathspec";

describe("repositoryPath", () => {
	it("writes a Windows path under the root with `/` separators", () => {
		expect(repositoryPath("C:\\repo", "C:\\repo\\sub\\CHANGELOG.md", path.win32)).toBe("sub/CHANGELOG.md");
	});

	it("keeps a Windows path outside the root relative to it", () => {
		expect(repositoryPath("C:\\repo", "C:\\other\\CHANGELOG.md", path.win32)).toBe("../other/CHANGELOG.md");
	});

	it("writes a POSIX path under the root as it is", () => {
		expect(repositoryPath("/repo", "/repo/sub/CHANGELOG.md", path.posix)).toBe("sub/CHANGELOG.md");
	});
});

describe("relativeToDirectory", () => {
	const files = ["build/out.txt", "sub/gen.txt"];

	it("rewrites the paths relative to a Windows directory inside the root", () => {
		expect(relativeToDirectory("C:\\repo", "C:\\repo\\sub", files, path.win32)).toEqual([
			"../build/out.txt",
			"gen.txt",
		]);
	});

	it("keeps the paths when the Windows directory reaches the root through a junction", () => {
		expect(relativeToDirectory("C:\\repo", "C:\\link\\sub", files, path.win32)).toEqual(files);
	});

	it("keeps the paths at the Windows root", () => {
		expect(relativeToDirectory("C:\\repo", "C:\\repo", files, path.win32)).toEqual(files);
	});
});
