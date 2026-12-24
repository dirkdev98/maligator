/** The code every rejected compile request carries, so scripts can tell it apart. */
const COMPILER_UNAVAILABLE = "MAL_COMPILER_UNAVAILABLE";

/**
 * Raised for a product the compiler can't make at all, whatever the settings or the host.
 * It fails before the request reads project sources or writes any output, so a rejected
 * request leaves every destination as it was.
 */
export class CompilerUnavailableError extends Error {
	readonly code = COMPILER_UNAVAILABLE;
	/** What asked to compile, such as `npm run wasm:build`. */
	readonly request: string;

	/** `reason` says what is missing, when the request alone does not make it clear. */
	constructor(request: string, reason?: string) {
		super(
			`${request} is not available in this version${reason === undefined ? "" : `: ${reason}`} (${COMPILER_UNAVAILABLE})`,
		);
		Object.defineProperty(this, "name", {
			value: "CompilerUnavailableError",
			configurable: true,
		});
		this.request = request;
	}
}
