import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import type { ProgramProfileRequest } from "./native-profile.ts";

export interface BuildProductCliOptions {
	outDir: string;
	name?: string;
	target?: string;
	production?: boolean;
	artifactDirectory?: string;
	/** The clang profile of a production build, or instrumentation to record one. */
	pgo?: ProgramProfileRequest;
	onProgress?: (message: string) => void;
}

/** Builds the redistributable CLI, with every resource it needs outside the checkout. */
export interface ProductCliBuilder {
	build(options: BuildProductCliOptions): string;
}

/**
 * Prepares the product CLI build of a checkout: the compiler compiled by itself.
 * Callers prepare before they clear earlier output, so a checkout that cannot build
 * the CLI leaves that output in place.
 */
export function prepareProductCliBuild(_repositoryRoot: string): ProductCliBuilder {
	throw new CompilerUnavailableError("the product CLI build");
}
