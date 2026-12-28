import { bunLoader, type Loader } from "./bun-loader";

export interface CommonJsBodyRequest {
	readonly key: string;
	readonly source: string;
	readonly loader: Loader | null;
	readonly reach: "require" | "import";
	readonly wrapper: readonly [start: string, end: string] | null;
}

export interface CompiledCommonJsBody {
	readonly fn: (...args: unknown[]) => unknown;
	readonly argumentCount: 5 | 6;
	readonly text: number | null;
}

export function compileCommonJsBody(request: CommonJsBodyRequest): CompiledCommonJsBody {
	return bunLoader().compileCommonJS(request);
}
