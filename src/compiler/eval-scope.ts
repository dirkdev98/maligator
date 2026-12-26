/** The compiler's static description of the live locations supplied to direct eval. */
export interface EvalScopeLayout {
	readonly strict: boolean;
	readonly context: "script" | "module" | "function" | "with" | "dynamic";
	readonly receiver?: { readonly index: number; readonly slot?: number } | undefined;
	readonly newTarget?: number | undefined;
	readonly classInitializer?: boolean;
	readonly superHome?: number | undefined;
	readonly superCall?:
		| { readonly constructor: number; readonly invoke: number }
		| undefined;
	readonly privateNames?: ReadonlyArray<{
		readonly name: string;
		/** Where the name of a field is, or the brand of objects that have the methods. */
		readonly index: number;
		/** The cells of the functions of a method or accessor. */
		readonly methods?: Partial<
			Readonly<
				Record<
					"method" | "get" | "set",
					{ readonly index: number; readonly slot: number }
				>
			>
		>;
	}>;
	readonly environments: ReadonlyArray<EvalScopeEnvironment>;
	/** The target environment in the list. The global record has no live slot. */
	readonly variableEnvironment?: number | undefined;
}

export interface EvalScopeEnvironment {
	readonly bindings: ReadonlyArray<EvalScopeBinding>;
	/** Indices into the caller's live locations. */
	readonly object?: number;
	readonly variables?: number;
	readonly simpleCatch?: boolean;
}

export interface EvalScopeBinding {
	readonly name: string;
	readonly kind: "mutable" | "immutable" | "function-name";
	readonly location:
		| { readonly kind: "cell" | "module"; readonly index: number; readonly slot: number }
		| { readonly kind: "value"; readonly index: number }
		| { readonly kind: "import"; readonly index: number }
		| { readonly kind: "unsupported" };
}
