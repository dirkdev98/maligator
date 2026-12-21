/** The compiler's static description of the live locations supplied to direct eval. */
export interface EvalScopeLayout {
	readonly strict: boolean;
	readonly context: "script" | "module" | "function" | "with" | "dynamic";
	readonly receiver?: { readonly index: number; readonly slot?: number } | undefined;
	readonly newTarget?: number | undefined;
	readonly classInitializer?: boolean;
	readonly environments: ReadonlyArray<ReadonlyArray<EvalScopeBinding>>;
}

export interface EvalScopeBinding {
	readonly name: string;
	readonly kind: "mutable" | "immutable" | "function-name";
	readonly variable: boolean;
	readonly location:
		| { readonly kind: "cell" | "module"; readonly index: number; readonly slot: number }
		| { readonly kind: "value"; readonly index: number }
		| { readonly kind: "unsupported" };
}
