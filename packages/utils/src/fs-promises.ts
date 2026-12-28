/* oxlint-disable eslint/no-restricted-imports -- this boundary owns filesystem requests */
import promises from "node:fs/promises";
import { runHostOperation } from "./host-work";

export * from "node:fs/promises";

// The default object reaches CommonJS and node:fs's promises alias. The named ESM bindings
// below also use it, since replacing a property cannot update Node's existing ESM bindings.
for (const [name, original] of Object.entries(promises)) {
	if (typeof original !== "function" || name === "watch") continue;
	Object.defineProperty(promises, name, {
		...Object.getOwnPropertyDescriptor(promises, name),
		value: new Proxy(original, {
			apply(target, receiver, args) {
				return runHostOperation(`fs.promises.${name}`, () => Reflect.apply(target, receiver, args));
			},
		}),
	});
}

export default promises;
export const {
	access,
	appendFile,
	chmod,
	chown,
	copyFile,
	cp,
	glob,
	lchmod,
	lchown,
	link,
	lstat,
	lutimes,
	mkdir,
	mkdtemp,
	mkdtempDisposable,
	open,
	opendir,
	readFile,
	readdir,
	readlink,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
	statfs,
	symlink,
	truncate,
	unlink,
	utimes,
	writeFile,
} = promises;
