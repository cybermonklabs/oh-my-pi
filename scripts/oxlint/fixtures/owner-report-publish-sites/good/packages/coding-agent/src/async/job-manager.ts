// The method's definition is no publish site.
export class AsyncJobManager {
	publishCompleted(type: string, label: string, result: Result, options: Options): string {
		return publish(type, label, result, options);
	}
}
