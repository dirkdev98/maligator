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

/** Why no module that a program can load satisfies an `import source`. */
export const NO_SOURCE_OBJECT = "Source phase imports require a WebAssembly module";

/** Rejects a compilation. No output may be produced for a module that raised it. */
export class CompileError extends Error {
	readonly diagnostics: ReadonlyArray<Diagnostic>;
	/** The directory the diagnostics' files are relative to, once a build settled it. */
	readonly root?: string;

	constructor(diagnostics: ReadonlyArray<Diagnostic>, root?: string) {
		super(diagnostics.map(formatDiagnostic).join("\n"));
		this.name = "CompileError";
		this.diagnostics = diagnostics;
		if (root !== undefined) this.root = root;
	}
}

export function formatDiagnostic(diagnostic: Diagnostic): string {
	return `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.message}`;
}

const FRAME_WIDTH = 120;

/**
 * The diagnostic with its source line and a caret below the reported column. A long
 * line, such as one of a minified package, is cut to a window around the column.
 */
export function formatDiagnosticFrame(diagnostic: Diagnostic, line: string): string {
	const column = Math.min(diagnostic.column - 1, line.length);
	const start = Math.max(0, column - FRAME_WIDTH / 2);
	const end = Math.min(line.length, start + FRAME_WIDTH);
	const prefix = start > 0 ? "..." : "";
	const suffix = end < line.length ? "..." : "";
	// Tabs stay, so the caret lines up at any tab width.
	const indent =
		prefix.replace(/./g, " ") + line.slice(start, column).replace(/[^\t]/g, " ");
	return `${formatDiagnostic(diagnostic)}\n  ${prefix}${line.slice(start, end)}${suffix}\n  ${indent}^`;
}

export function isCompileError(error: unknown): error is CompileError {
	return error instanceof CompileError;
}
