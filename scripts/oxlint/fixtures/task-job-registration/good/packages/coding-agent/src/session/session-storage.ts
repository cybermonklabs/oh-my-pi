// A FinalizationRegistry's registration starts no job: its receiver's type says so.
const writerRegistry = new FinalizationRegistry<number>(fd => closeQuietly(fd));

export class Writer {
	#fd: number;

	constructor(fd: number) {
		this.#fd = fd;
		writerRegistry.register(this, this.#fd, this);
	}
}
