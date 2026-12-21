/**
 * The compiler identity of the Maligator sources a program is compiled from, which the
 * driver writes when it compiles them; see `checkoutCompilerIdentity`.
 */
declare module "maligator:compiler-identity" {
	export const compilerIdentity: string;
}
