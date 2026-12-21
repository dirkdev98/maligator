/**
 * The compiler identity of the Maligator checkout the importing module belongs to,
 * which the driver writes when it compiles that checkout; see `hashCompilerSources`.
 * Every importer in a program must belong to the same checkout.
 */
declare module "maligator:compiler-identity" {
	export const compilerIdentity: string;
}
