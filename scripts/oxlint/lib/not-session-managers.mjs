// The types of other files that omp/leaf-move-census and omp/instance-change-file-moves read as no session manager,
// each with why. Not a rule: the plugin loads only `rules/<name>.mjs`.
//
// A rule that keys a call of `branch`, `fork` or `newSession` on its receiver reports a receiver whose type it cannot
// read (lib/receivers.mjs `unresolved`): the type, of another file, may be a session manager or a part of one. A
// type listed here is read as no session manager instead. Add a type only when it is not a session manager and
// names none (not `Pick<SessionManager, …>`, not an alias of one); a member read off a name declared with it counts
// too, since names are read file-wide.
export const NOT_SESSION_MANAGERS = {
	AgentSession:
		"the session (session/agent-session.ts): its own `branch`, `fork` and `newSession` move the leaf and the file " +
		"inside the members the census reads",
	RpcSkillCommandSession:
		"a `Pick` of AgentSession's skill members with SkillRediscoverySource (modes/rpc/rpc-skill-invocation.ts); " +
		"rpc-mode.ts reads another `session` of the same name",
	ExtensionCommandContextActions:
		"an extension command's actions (extensibility/extensions/types.ts), which call AgentSession's members",
	HindsightClientApi:
		"the Hindsight memory client (hindsight/client.ts), which declares no `branch`, `fork` or `newSession`; " +
		"command-controller.ts's Tern socket `client` has the same name",
	PreparedSeanceSession: "a seance's prepared session (task/seance.ts): its `fork` is a record of the source file",
	Args: "the CLI's parsed arguments (cli/args.ts): `fork` is a flag",
	InputOrigin:
		'a string union (`"outside" | "inside"`, session/agent-session-types.ts); agent-session.ts reads a ' +
		"journal origin's `branch` off another `origin` of the same name",
	SessionRow: "an autoresearch session row (autoresearch/storage.ts): `branch` is a git branch name",
	ExperimentState: "an autoresearch experiment's state (autoresearch/state.ts): `branch` is a git branch name",
	GithubInput: "the GitHub tool's input (tools/gh-types.ts): `branch` is a git branch name",
	GhActionsRunApi: "a GitHub Actions run (tools/gh-types.ts): `branch` is a git branch name",
	GhApiSearchIssueItem: "a GitHub search result (tools/gh-types.ts): `fork` says whether its repository is a fork",
	githubSchema: "the GitHub tool's schema (`typeof githubSchema.infer`, tools/gh.ts): `branch` is a git branch name",
	AgentSessionHandle:
		"the registry's handle on a session (session/agent-session-handle.ts): its `branch`, `fork` and " +
		"`newSession` are the session's own",
	GhApiSearchCodeItem:
		"a GitHub code search result (tools/gh-types.ts); gh-search.ts reads `fork` off another `item` of the same name",
	GhRunSnapshot: "a GitHub Actions run snapshot (packages/tui/src/tools/github.ts): `branch` is a git branch name",
	StoredSessionInfo:
		"acp-agent.ts's name for session-listing.ts's SessionInfo, a stored session's listing; acp-agent.ts calls " +
		"`fork` on another `session` of the same name, an AgentSession",
	GhApiSearchCommitItem:
		"a GitHub commit search result (tools/gh-types.ts); gh-search.ts reads `fork` off another `item` of the same " +
		"name",
	GhApiSearchRepoItem:
		"a GitHub repository search result (tools/gh-types.ts): `fork` says whether the repository is a fork",
};
