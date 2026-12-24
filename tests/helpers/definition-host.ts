import type { DefinitionHost } from "../../src/definition-program.ts";

/**
 * A host for definitions that are one literal object. It has no runtime pack, so a
 * definition that would compile a program fails the test instead.
 */
export function literalDefinitionHost(projectRoot: string): DefinitionHost {
	return {
		projectRoot,
		// Without MALIGATOR_RUNTIME_PACK, so no pack is found for a program.
		environment: {},
		report: () => {},
		runtimePack: () =>
			Promise.reject(new Error("a literal definition must not compile a program")),
	};
}
