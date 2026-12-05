// The embedded compiler can run in a realm without a process object.
export const debugEnabled =
	typeof process !== "undefined" && process.env.MAL_DEBUG === "true";

/**
 * Whether compiles verify their IR between stages. The verifiers turn a compiler bug
 * into a loud failure and never change the output, so product compiles skip them;
 * test runners opt in with `MAL_VERIFY=1`, and debug builds always verify. Read per
 * call so a runner can enable it after this module has loaded.
 */
export function verificationEnabled(): boolean {
	return (
		debugEnabled || (typeof process !== "undefined" && process.env.MAL_VERIFY === "1")
	);
}
