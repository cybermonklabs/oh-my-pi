import type { AssistantMessage } from "../types";

type ErrorText = Pick<AssistantMessage, "errorMessage" | "errorDisplayMessage">;

/**
 * How omp shows a failure: `errorDisplayMessage` when the provider stored
 * one, else `errorMessage`. Display only: the text can name local paths, so
 * no decision about the error may read it.
 */
export function errorDisplayText(message: ErrorText): string | undefined {
	return message.errorDisplayMessage ?? message.errorMessage;
}

/**
 * Apply one edit, such as an appended provider detail, to a failure's text and
 * to how omp shows it, so the two stay in step.
 */
export function editErrorText(message: ErrorText, edit: (text: string) => string): void {
	message.errorMessage = edit(message.errorMessage ?? "");
	if (message.errorDisplayMessage !== undefined) message.errorDisplayMessage = edit(message.errorDisplayMessage);
}

/**
 * Clear a failure's text and how omp shows it together, so the shown text
 * never outlives the failure on a retried or recovered turn.
 */
export function clearErrorText(message: ErrorText): void {
	message.errorMessage = undefined;
	message.errorDisplayMessage = undefined;
}
