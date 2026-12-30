// prelude.js is source text for the eval kernel: prelude-definition.ts imports it only as text
// (`with { type: "text" }`). Bun 1.5's checker types that import as a string by itself; Bun 1.4's
// checker looks for a declaration of the module instead, and this one gives it the same string.
declare const source: string;
export default source;
