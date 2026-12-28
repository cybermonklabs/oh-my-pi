/**
 * GitHub's answer to a read of a pull request's revision, in whichever form gh is asked:
 * `gh pr view --json baseRefOid,headRefOid`, or `gh api graphql`, which also names the account gh used.
 */
export function prRevisionAnswer(args: readonly string[], base: string, head: string, account = "octocat"): unknown {
	if (args[0] === "pr" && args[1] === "view") return { baseRefOid: base, headRefOid: head };
	if (args[0] === "api" && args[1] === "graphql") {
		return {
			data: { viewer: { login: account }, repository: { pullRequest: { baseRefOid: base, headRefOid: head } } },
		};
	}
	throw new Error(`not a pull request revision read: gh ${args.join(" ")}`);
}
