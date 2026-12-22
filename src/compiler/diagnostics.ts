/** A source-located compiler message. Lines and columns are 1-based. */
export interface Diagnostic {
	readonly file: string;
	readonly line: number;
	readonly column: number;
	readonly message: string;
	/**
	 * The error the language or the host raises before the module evaluates, which a
	 * dynamic import of the module rejects with.
	 */
	readonly earlyError?: EarlyError;
}

export interface EarlyError {
	readonly phase: "parse" | "resolution";
	readonly name: string;
	/** The `code` Node.js gives a failure of its module loader. */
	readonly code?: string;
}

/** Rejects a compilation. No output may be produced for a module that raised it. */
export class CompileError extends Error {
	readonly diagnostics: ReadonlyArray<Diagnostic>;

	constructor(diagnostics: ReadonlyArray<Diagnostic>) {
		super(diagnostics.map(formatDiagnostic).join("\n"));
		this.name = "CompileError";
		this.diagnostics = diagnostics;
	}
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
	return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.message}`;
}

export function isCompileError(error: unknown): error is CompileError {
	return error instanceof CompileError;
}
