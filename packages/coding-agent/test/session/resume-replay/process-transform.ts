import { ts } from "ts-morph";
import type { ReplaySwitchControl } from "./controls";

/** How rewritten product code reaches the observer the process preload installs. */
const hook = "globalThis[Symbol.for('omp.resume-replay.observer')]";

/**
 * The seams each product module must hold for the observer to record what the check names, by module. A rewrite of
 * such a module that finds one missing throws, so the process fails at that module's load instead of running without
 * the record.
 */
const REQUIRED_SEAMS: Readonly<Record<string, readonly string[]>> = {
	"session/session-manager.ts": ["entry-fence", "admission-guard", "reducer-guard", "tail-rule", "tail-size"],
	"hindsight/client.ts": ["client-fetch"],
	"hindsight/state.ts": ["retain-warning"],
};

/** The seams a control's change needs, by the module it changes. */
const CONTROL_SEAMS: Partial<Record<ReplaySwitchControl, Readonly<Record<string, readonly string[]>>>> = {
	"hindsight-stream-from-zero": {
		"session/session-manager.ts": ["stream-from-zero"],
		"hindsight/memory-transcript.ts": ["append-stream"],
	},
};

interface Insertion {
	start: number;
	end: number;
	text: string;
}

/** The nodes under `root` that `test` takes, in source order. */
function descendants(root: ts.Node | undefined, test: (node: ts.Node) => boolean): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (node: ts.Node): void => {
		if (test(node)) found.push(node);
		ts.forEachChild(node, visit);
	};
	if (root) ts.forEachChild(root, visit);
	return found;
}

/**
 * `source`, the module at `file`, as the replay's child process loads it: its product paths reporting to the observer,
 * and the change the way's control names. A module of Oh My Pi's own sources that lacks one of its seams throws
 * `replay-transform-seam-missing:<module>:<seam>`.
 */
export function transformSource(
	source: string,
	file: string,
	options: { control: ReplaySwitchControl | ""; smoke: boolean },
): string {
	const { control, smoke } = options;
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const edits: Insertion[] = [];
	const seams = new Set<string>();
	// Basenames repeat (src/eval/state.ts beside src/hindsight/state.ts), so a module is named by its directory too.
	const moduleName = file.split("/").slice(-2).join("/");
	const insert = (start: number, text: string): void => {
		edits.push({ start, end: start, text });
	};
	const replace = (node: ts.Node, text: string): void => {
		edits.push({ start: node.getStart(parsed), end: node.end, text });
	};
	const wrap = (node: ts.Node, before: string, after: string): void => {
		insert(node.getStart(parsed), before);
		insert(node.end, after);
	};
	const within = (node: ts.Node, test: (ancestor: ts.Node) => boolean): boolean => {
		for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) if (test(ancestor)) return true;
		return false;
	};
	const inFunction =
		(name: string) =>
		(ancestor: ts.Node): boolean =>
			(ts.isFunctionDeclaration(ancestor) || ts.isMethodDeclaration(ancestor)) &&
			ancestor.name?.getText(parsed) === name;
	const calls = (root: ts.Node | undefined, callee: string): ts.Node[] =>
		descendants(root, node => ts.isCallExpression(node) && node.expression.getText(parsed) === callee);
	// The throws of a reducer read the clock or digest guard refuses, which the observer marks before it records them.
	const guardThrows = new Set<ts.Node>();
	// The visitor of the stored lines a reducer window streams, not that of the second read of a line a record names.
	const streamVisitor = (ancestor: ts.Node): boolean =>
		ts.isCallExpression(ancestor) &&
		ancestor.expression.getText(parsed) === "visitEntriesFromFileStream" &&
		ancestor.arguments[2]?.getText(parsed).includes("storedBytes(first.start") === true;
	// What the way's control changes in the product path: the change its name states, and nothing else.
	const controlled = (node: ts.Node): void => {
		if (
			control === "append-stretch-undescribed" &&
			moduleName === "hindsight/memory-transcript.ts" &&
			ts.isSpreadAssignment(node) &&
			within(node, inFunction("transcriptPlan"))
		) {
			const spread = node.expression.getText(parsed);
			if (spread.startsWith("(items[from]!.line &&") || spread.startsWith("(items[from]!.proof !== undefined"))
				insert(node.expression.getStart(parsed) + 1, "!query.append && ");
		}
		// Only the stream of a plan an append query made is read from byte 0: a recall's stream stays as the head reads it.
		if (
			control === "hindsight-stream-from-zero" &&
			moduleName === "hindsight/memory-transcript.ts" &&
			ts.isPropertyAssignment(node) &&
			node.getText(parsed) === "stream: plan.stream" &&
			within(node, inFunction("memoryTranscriptWindow"))
		) {
			replace(node.initializer, `${hook}.appendStream(plan.stream, query)`);
			seams.add("append-stream");
		}
		if (moduleName !== "session/session-manager.ts") return;
		if (
			control === "walk-window-repeat" &&
			ts.isVariableStatement(node) &&
			node.getText(parsed).startsWith("const read = await visitSessionSuffix(") &&
			within(node, inFunction("readTranscriptTail"))
		)
			insert(
				node.end,
				`\nawait ${hook}.repeatWalkWindow(() => visitSessionSuffix(filePath, storage, size - window, () => undefined));\n`,
			);
		if (control !== "hindsight-stream-from-zero" && control !== "stretch-window-twice") return;
		if (
			control === "hindsight-stream-from-zero" &&
			ts.isMethodDeclaration(node) &&
			node.name.getText(parsed) === "#readStreamLines" &&
			node.body
		) {
			insert(node.body.statements.pos, `\nconst __replayFromZero = ${hook}.fromZero(stream);\n`);
			seams.add("stream-from-zero");
		}
		if (
			!(
				ts.isCallExpression(node) ||
				ts.isPropertyAssignment(node) ||
				ts.isVariableStatement(node) ||
				ts.isBinaryExpression(node) ||
				ts.isVariableDeclaration(node) ||
				ts.isFunctionDeclaration(node)
			) ||
			!within(node, inFunction("#readStreamLines"))
		)
			return;
		const text = node.getText(parsed);
		if (control === "hindsight-stream-from-zero") {
			if (ts.isCallExpression(node) && text === "storedBytes(first.start, cutOffset - first.start, whole)")
				replace(node, `(__replayFromZero ? storedBytes(0, cutOffset, whole) : ${text})`);
			if (ts.isPropertyAssignment(node) && text === "maxBytes: cutOffset - first.start")
				replace(node.initializer, "__replayFromZero ? cutOffset : cutOffset - first.start");
			if (within(node, streamVisitor)) {
				if (ts.isVariableStatement(node) && text === "const line = storedSessionLine(parsed);")
					insert(node.end, "\nif (__replayFromZero && line && line.start < first.start) return;\n");
				if (ts.isBinaryExpression(node) && text === "line.start !== 0")
					replace(node, "line.start !== (__replayFromZero ? first.start : 0)");
				if (ts.isVariableDeclaration(node) && text === "start = first.start + line.start" && node.initializer)
					replace(node.initializer, "__replayFromZero ? line.start : first.start + line.start");
			}
		} else {
			if (ts.isFunctionDeclaration(node) && node.name?.text === "storedBytes")
				insert(node.parameters.end, ", __replayStretch = false");
			if (ts.isCallExpression(node) && text === 'storage.readChunks!(file, at, "stored", size)')
				replace(node, `(__replayStretch ? ${hook}.repeatedWindow(${text}, () => ${text}) : ${text})`);
			if (ts.isCallExpression(node) && text === "storedBytes(first.start, cutOffset - first.start, whole)")
				insert(node.arguments.end, ", true");
		}
	};
	const walk = (node: ts.Node): void => {
		if (control !== "") controlled(node);
		if (ts.isCallExpression(node)) {
			let parent: ts.Node | undefined = node.parent;
			let caught: string | undefined;
			while (parent) {
				if (ts.isCatchClause(parent)) {
					if (parent.variableDeclaration && ts.isIdentifier(parent.variableDeclaration.name))
						caught = parent.variableDeclaration.name.text;
					break;
				}
				if (ts.isFunctionLike(parent)) break;
				parent = parent.parent;
			}
			const callee = node.expression.getText(parsed);
			if (
				caught &&
				/(?:loadHistory|#loadRecallHistory|loadThenRead|#memoryReducerFallback|readReducerBranchFallback)$/.test(
					callee,
				)
			) {
				const first = node.arguments[0]?.getText(parsed);
				const directLoad = callee.endsWith("loadHistory");
				if (!directLoad || first === `${caught}.message`) wrap(node, `${hook}.caused(${caught},()=>`, ")");
			}
			// Each warning Hindsight logs reaches the observer, which posts the ones that say a retain failed.
			if (moduleName === "hindsight/state.ts" && callee === "logger.warn" && node.arguments[0]) {
				wrap(node.arguments[0], `${hook}.hindsightWarning(`, ")");
				seams.add("retain-warning");
			}
		}
		// pi-envoy runs a request's readers again once its branch read's history load has completed: the observer
		// records that run as an operation naming the load, which the comparison's reader pairing reads.
		if (
			moduleName === "src/session-answers-context.ts" &&
			ts.isCallExpression(node) &&
			node.getText(parsed) === "reading.then(() => withAnswersContext(messages, request, older, earlier))"
		) {
			const again = node.arguments[0]!;
			insert(again.getStart(parsed), `()=>${hook}.rerun(reading,`);
			insert(again.end, ")");
		}
		if (
			ts.isExpressionStatement(node) &&
			moduleName === "session/session-manager.ts" &&
			node.expression.getText(parsed) === "SessionManager.#storeAccepted(this.#storage, this)"
		) {
			let method: ts.Node | undefined = node.parent;
			while (method && !ts.isMethodDeclaration(method)) method = method.parent;
			if (method && ts.isMethodDeclaration(method) && method.name.getText(parsed) === "#appendTailChunk") {
				const block = node.parent;
				if (
					ts.isBlock(block) &&
					block.statements.some(statement => statement.getText(parsed).includes("writer.appendSync(chunk)"))
				)
					insert(node.end, `\n${hook}.committed(chunk,durable.confirmedSize-bytes);\n`);
				else insert(node.end, `\n${hook}.committed(chunk,startSize);\n`);
			}
		}
		if (ts.isFunctionDeclaration(node) && node.name?.text === "buildResumeRecordCandidate" && node.body) {
			insert(node.body.statements.pos, `\n${hook}.candidateBegin(source);\n`);
			for (const statement of node.body.statements)
				if (ts.isReturnStatement(statement) && statement.expression?.getText(parsed) === "record") {
					insert(statement.expression.getStart(parsed), `${hook}.candidate(`);
					insert(statement.expression.end, ",source,base)");
				}
		}
		// Each claim a manager takes is a new `#sessionClaim` object: its assignment is the acquisition.
		if (
			moduleName === "session/session-manager.ts" &&
			ts.isExpressionStatement(node) &&
			ts.isBinaryExpression(node.expression) &&
			node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			node.expression.left.getText(parsed) === "this.#sessionClaim" &&
			ts.isObjectLiteralExpression(node.expression.right)
		)
			insert(node.end, `\n${hook}.claim('acquire',this);\n`);
		// A new entry is the object literal that names its `type` and takes its id from the stream: through
		// `#freshEntryFields()` (spread itself, or as `fresh`, of which only `timestamp` is read apart) or an inline
		// `generateId(this.#takenIds())`. Its fixed id replaces the drawn one before the literal is used.
		if (
			moduleName === "session/session-manager.ts" &&
			ts.isObjectLiteralExpression(node) &&
			node.properties.some(
				property => ts.isPropertyAssignment(property) && property.name.getText(parsed) === "type",
			) &&
			node.properties.some(property =>
				ts.isSpreadAssignment(property)
					? ["this.#freshEntryFields()", "fresh"].includes(property.expression.getText(parsed))
					: ts.isPropertyAssignment(property) &&
						property.name.getText(parsed) === "id" &&
						property.initializer.getText(parsed) === "generateId(this.#takenIds())",
			)
		) {
			insert(node.getStart(parsed), `${hook}.entryId(`);
			insert(node.end, ",this.#takenIds())");
		}
		if (
			moduleName === "config/model-registry.ts" &&
			ts.isCallExpression(node) &&
			node.expression.getText(parsed) === "descriptor.createModelManagerOptions" &&
			node.arguments[0]?.getText(parsed) === "preparedConfig"
		) {
			insert(node.getStart(parsed), `${hook}.modelsDevOwner(descriptor.providerId,`);
			insert(node.end, ")");
		}
		if (
			moduleName === "config/model-registry.ts" &&
			ts.isCallExpression(node) &&
			node.expression.getText(parsed) === "this.#discoverWithModelManager" &&
			node.arguments[0]
		) {
			insert(node.getStart(parsed), `${hook}.discovering(${node.arguments[0].getText(parsed)}.providerId,()=>`);
			insert(node.end, ")");
		}
		if (
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "run" &&
			moduleName === "session/sql-session-storage.ts" &&
			node.body
		)
			insert(node.body.statements.pos, `\n${hook}.sqlParameters(query.sql,query.params,values);\n`);
		if (
			ts.isFunctionDeclaration(node) &&
			(node.name?.text === "readSessionHeaderId" ||
				node.name?.text === "readSessionHeads" ||
				node.name?.text === "scanSessionFileOnce") &&
			node.body
		)
			insert(node.body.statements.pos, `\n${hook}.purpose('lookup-header');\n`);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "readSessionHead" && node.body)
			insert(node.body.statements.pos, `\n${hook}.purpose('open-header');\n`);
		if (ts.isFunctionDeclaration(node) && node.name?.text === "readTranscriptTail" && node.body) {
			insert(
				node.body.statements.pos,
				`\n${hook}.purpose('open-walk');\n${control === "prefetch-session-parts" ? `await ${hook}.prefetchSession(storage, filePath);\n` : ""}`,
			);
			// The windows ran out before half the session without holding the cut: R6's rule reads the session whole.
			const last = node.body.statements.at(-1);
			if (
				moduleName === "session/session-manager.ts" &&
				last &&
				ts.isReturnStatement(last) &&
				last.expression?.getText(parsed) === "undefined"
			) {
				insert(last.getStart(parsed), `${hook}.openRefused('tail-rule');\n`);
				seams.add("tail-rule");
			}
		}
		if (ts.isFunctionDeclaration(node) && node.name?.text === "rewriteLegacyExtensionSource" && node.body) {
			for (const statement of node.body.statements)
				if (ts.isReturnStatement(statement) && statement.expression) {
					insert(statement.expression.getStart(parsed), `${hook}.extensionSource(`);
					insert(statement.expression.end, ",importerPath)");
				}
		}
		if (moduleName === "rpc/rpc-mode.ts" && ts.isCaseClause(node)) {
			if (node.expression.getText(parsed) === '"get_state"')
				insert(node.statements.pos, `\n${hook}.emit({kind:'status',name:'get-state',ok:true});\n`);
			if (node.expression.getText(parsed) === '"prompt"') insert(node.statements.pos, `\n${hook}.beginTurn();\n`);
		}
		if (
			moduleName === "rpc/rpc-mode.ts" &&
			ts.isExpressionStatement(node) &&
			node.expression.getText(parsed) === "startupSettled.resolve()"
		)
			insert(node.end, `\n${hook}.emit({kind:'status',name:'startup-complete',ok:true});\n`);
		if (ts.isThrowStatement(node) && node.expression) {
			const guard = guardThrows.has(node);
			insert(node.expression.getStart(parsed), `${hook}.thrown(${guard ? `${hook}.guardRefused(this,` : ""}`);
			insert(node.expression.end, `${guard ? ")" : ""},${JSON.stringify(moduleName)})`);
		}
		if (ts.isClassDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
			const name = node.name.text;
			const position = node.members.pos;
			if (name === "SessionManager")
				insert(
					position,
					`\n__replaySnapshot(reducer) { const records=this.#history?.compactionId; return {history:this.#history??null,claim:this.#sessionClaim??null,confirmed:this.#heldWriterLease()!==undefined,lost:this.#storage.sessionClaimLost?.(this.#sessionId)===true,path:this.#sessionFile??null,state:reducer&&typeof reducer==='object'?captureSessionReducer(reducer,this.#entries,this.#index.branchView(false),Date.now(),this.#header.id,records):undefined}; }\n`,
				);
			if (name === "HindsightSessionState")
				insert(
					position,
					`\n__replayIdle(){return !this.#retainRun&&!this.#pendingRetain&&!this.#heldRetainTimer;}\n__replayScope(){return this.#retainScope();}\n`,
				);
			if (name === "HindsightRetainQueue")
				insert(position, `\n__replayIdle(){return !this.#flushing&&!this.#timer&&this.#pending===0;}\n`);
			if (name === "SessionMaintenance")
				insert(
					position,
					`\n__replaySnapshot(){return {model:this.#model,settings:this.#compactionSettings,window:this.#compactionWindow};}\n`,
				);
			if (name === "SqlSessionStorageBackend") insert(position, `\n__replayClient(){return this.#client;}\n`);
			// Control `prefetch-session-parts`: the backend's own whole read, and the start record a chunked read gives.
			if (name === "SqlSessionStorageBackend" && control === "prefetch-session-parts")
				insert(
					position,
					`\n__replayReadFull(path){return this.#exclusive(()=>this.#readOne("readFull",this.#q.readFull,{path}));}\n__replayStart(path,row){return {size:this.#measured(path,row.byte_len),title:rowTitle(row)};}\n`,
				);
			if (name === "IndexedSessionStorage" && control === "prefetch-session-parts")
				insert(position, `\n__replayBackend(){return this.#backend;}\n`);
			for (const member of node.members) {
				if (!ts.isMethodDeclaration(member) || !member.body || !member.name) continue;
				const method = member.name.getText(parsed);
				if (name === "SessionManager" && method === "#notifyEntryAppended")
					insert(member.body.statements.pos, `\n${hook}.manager(this);\n`);
				if (name === "SessionManager" && method === "#adoptLoadedTranscript")
					insert(member.body.end - 1, `\n${hook}.manager(this);\n`);
				if (name === "SessionManager" && method === "#memoryReducerFallback")
					insert(member.body.statements.pos, `\n${hook}.fallback(cause);\n`);
				if (name === "SessionManager" && method === "#readTranscriptTail")
					insert(member.body.statements.pos, `\n${hook}.purpose('open-walk');\n`);
				// A fence of `getEntry` names the id it was asked for, which the observer places in the export.
				if (name === "SessionManager" && method === "getEntry") {
					const id = member.parameters[0]?.name.getText(parsed);
					for (const call of calls(member.body, "this.#fence")) {
						wrap(call, `${hook}.entryFence(${id},()=>`, ")");
						seams.add("entry-fence");
					}
				}
				// The load `admitHistory` starts is the clock or digest guard's.
				if (name === "SessionManager" && method === "admitHistory")
					for (const call of calls(member.body, "this.loadHistory")) {
						wrap(call, `${hook}.guarded(this,()=>`, ")");
						seams.add("admission-guard");
					}
				// A reducer read the record's rules or clock refuse throws the guard's refusal.
				if (name === "SessionManager" && method === "readReducer")
					for (const guard of descendants(
						member.body,
						node => ts.isIfStatement(node) && node.expression.getText(parsed).includes(".builtAt"),
					))
						for (const thrown of descendants(guard, ts.isThrowStatement)) {
							guardThrows.add(thrown);
							seams.add("reducer-guard");
						}
				// A session under two first windows has no window that starts at or after its half: R6's rule.
				if (name === "SessionManager" && method === "#loadTranscriptTail")
					for (const refusal of descendants(
						member.body,
						node =>
							ts.isIfStatement(node) &&
							ts.isPrefixUnaryExpression(node.expression) &&
							ts.isCallExpression(node.expression.operand) &&
							node.expression.operand.expression.getText(parsed) === "canReadSessionTail",
					)) {
						const statement = refusal as ts.IfStatement;
						const [storage, path] = (statement.expression as ts.PrefixUnaryExpression).operand
							.getText(parsed)
							.replace(/^canReadSessionTail\(|\)$/g, "")
							.split(",")
							.map(argument => argument.trim());
						replace(
							statement.thenStatement,
							`{${hook}.openRefused(canReadSessionTail(${storage}, ${path}, Number.MAX_SAFE_INTEGER) ? 'tail-rule' : 'other');\n${statement.thenStatement.getText(parsed)}}`,
						);
						seams.add("tail-size");
					}
				if (name === "SqlSessionStorageBackend" && method === "#runClaim")
					insert(member.body.statements.pos, `\n${hook}.purpose('lease-header');\n`);
				if (name === "SqlSessionStorageBackend" && method === "#beat")
					insert(member.body.end - 1, `\n${hook}.claim('heartbeat');\n`);
				if (name === "SqlSessionStorageBackend" && method === "readChunks" && control === "prefetch-session-parts")
					insert(
						member.body.statements.pos,
						`\nconst __replayCopy=${hook}.prefetchedChunks(this,path,fromByte,maxBytes);\nif(__replayCopy){yield* __replayCopy;return;}\n`,
					);
				// The request the Hindsight client sends is the client's own.
				if (moduleName === "hindsight/client.ts" && method === "#request")
					for (const call of calls(member.body, "fetch")) {
						wrap(call, `${hook}.hindsightFetch(()=>`, ")");
						seams.add("client-fetch");
					}
				// An in-place title-slot rewrite is no append: it reports its bytes once the file write landed, or once
				// the indexed store's commit settled.
				if (name === "FileSessionStorage" && method === "updateSessionTitle") {
					const write = member.body.statements.find(ts.isTryStatement);
					if (write?.tryBlock.statements.some(statement => statement.getText(parsed).startsWith("const buf =")))
						insert(write.tryBlock.end - 1, `\n${hook}.titleSlot(fpath,buf);\n`);
				}
				if (name === "IndexedSessionStorage" && method === "updateSessionTitle")
					insert(member.body.end - 1, `\n${hook}.titleSlot(path,serializeTitleSlot(title));\n`);
			}
		}
		if (
			file.endsWith("/envoy-client/src/transport.ts") &&
			ts.isFunctionDeclaration(node) &&
			node.name?.text === "newClientInstanceID" &&
			node.body
		) {
			edits.push({
				start: node.body.getStart(parsed),
				end: node.body.end,
				text: `{return ${hook}.clientInstanceId();}`,
			});
			return;
		}
		if (
			moduleName === "extensions/legion.ts" &&
			ts.isIfStatement(node) &&
			node.expression.getText(parsed) === "capabilityClaim !== undefined"
		)
			edits.push({
				start: node.expression.getStart(parsed),
				end: node.expression.end,
				text: `capabilityClaim !== undefined && ${hook}.capabilitiesDisabled()`,
			});
		ts.forEachChild(node, walk);
	};
	walk(parsed);
	if (file.includes("/coding-agent/src/"))
		for (const seam of [
			...(REQUIRED_SEAMS[moduleName] ?? []),
			...((control !== "" && CONTROL_SEAMS[control]?.[moduleName]) || []),
		])
			if (!seams.has(seam)) throw new Error(`replay-transform-seam-missing:${moduleName}:${seam}`);
	const appendices: Record<string, string> = {
		"session/session-history-error.ts": `${hook}.setErrorType(SessionHistoryNotLoadedError);`,
		"session/session-manager.ts": `${hook}.instrumentClass(SessionManager,'SessionManager');${hook}.instrumentOpen(SessionManager);`,
		"session/session-storage.ts": `${hook}.instrumentStorageConstructor(FileSessionStorage);`,
		"session/sql-session-storage.ts": `${hook}.instrumentSql(SqlSessionStorage);${hook}.instrumentBackend(SqlSessionStorageBackend);`,
		"session/agent-session.ts": `${hook}.instrumentAgent(AgentSession);`,
		"hindsight/state.ts": `${hook}.instrumentClass(HindsightSessionState,'HindsightSessionState',['maybeRetainOnAgentEnd','beforeAgentStartPrompt']);`,
		"session/session-maintenance.ts": `${hook}.instrumentClass(SessionMaintenance,'SessionMaintenance',['runAutoCompaction','shake','dropImages']);`,
		"hindsight/bank.ts": `const __replayComputeScope=computeBankScope; computeBankScope=(...args)=>{const result=__replayComputeScope(...args);${hook}.projectScope(result,args[1]);return result;};`,
		"extensions/legion.ts": `setLegionCapabilityHostForTests(()=>${hook}.capabilityHost());`,
		"session/resume-record.ts": `globalThis[Symbol.for('omp.resume-replay.id-filter')](readResumeIdSet);`,
		"session/cold-entry-policy.ts": smoke ? `registerCarryRule('test.memory-window-padding','none');` : "",
	};
	let result = source;
	for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
		result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	return `${result}\n;${appendices[moduleName] ?? ""}\n`;
}
