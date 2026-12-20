/** The code every rejected compile request carries, so scripts can tell it apart. */
export const COMPILER_UNAVAILABLE = "MAL_COMPILER_UNAVAILABLE";

/**
 * Raised by every command, harness and script step that needs to compile JavaScript.
 * This build has no application compiler, so such a request fails here before it reads
 * project sources or writes any output, instead of failing on a missing module.
 */
export class CompilerUnavailableError extends Error {
	readonly code = COMPILER_UNAVAILABLE;
	/** The command or step that asked to compile, such as `maligator build`. */
	readonly request: string;

	constructor(request: string) {
		super(
			`${request} needs the application compiler, which this build of Maligator does not include (${COMPILER_UNAVAILABLE})`,
		);
		Object.defineProperty(this, "name", {
			value: "CompilerUnavailableError",
			configurable: true,
		});
		this.request = request;
	}
}
