export const FIXTURE_PRIMORDIALS = "mutable";
export const NATIVE_FIXTURE_PACKS = "MALIGATOR_NATIVE_FIXTURE_PACKS";

/** The manifests of the packs that a native test runner prepared, if one did. */
export function preparedFixturePacks(
	environment: NodeJS.ProcessEnv,
): ReadonlyArray<string> | undefined {
	const prepared = environment[NATIVE_FIXTURE_PACKS];
	return prepared === undefined ? undefined : (JSON.parse(prepared) as Array<string>);
}
