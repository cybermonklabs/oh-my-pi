/** postgres.js's own manifest. Its `exports` leave it out; Bun resolves it by path, also in a compiled binary. */
declare module "postgres/package.json" {
	const manifest: { readonly version: string };
	export default manifest;
}
