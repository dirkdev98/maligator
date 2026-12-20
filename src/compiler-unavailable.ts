/** The code every rejected compile request carries, so scripts can tell it apart. */
export const COMPILER_UNAVAILABLE = "MAL_COMPILER_UNAVAILABLE";

/**
 * Raised by every command, option, harness and script step that compiles JavaScript
 * in a way the new compiler does not support yet. It fails before the request reads
 * project sources or writes any output, so a rejected request leaves every
 * destination as it was.
 */
export class CompilerUnavailableError extends Error {
	readonly code = COMPILER_UNAVAILABLE;
	/** What asked to compile, such as `maligator test` or `build --artifact`. */
	readonly request: string;

	/** `reason` says what is missing, when the request alone does not make it clear. */
	constructor(request: string, reason?: string) {
		super(
			`${request} is not available with the new compiler yet${reason === undefined ? "" : `: ${reason}`} (${COMPILER_UNAVAILABLE})`,
		);
		Object.defineProperty(this, "name", {
			value: "CompilerUnavailableError",
			configurable: true,
		});
		this.request = request;
	}
}
