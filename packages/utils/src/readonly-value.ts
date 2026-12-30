type Scalar = string | number | boolean | bigint | symbol | null | undefined;
type DetachedBuiltIn = ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | Date | ArrayBufferLike | ArrayBufferView;

/** Read-only plain data. Built-ins retain their APIs where the owner supplies a detached value. */
export type ReadonlyValue<T> = T extends Scalar | DetachedBuiltIn | ((...args: never[]) => unknown)
	? T
	: T extends object
		? { readonly [K in keyof T]: ReadonlyValue<T[K]> }
		: T;
