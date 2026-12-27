export function isArrayReader(name: string): boolean {
	return name === "includes" || name === "indexOf" || name === "join";
}

/** These methods can consume a RegExp without exposing it when the primordials are fixed. */
export function isStringRegExpMethod(name: string): boolean {
	return (
		name === "match" ||
		name === "replace" ||
		name === "replaceAll" ||
		name === "search" ||
		name === "split"
	);
}

const NEWER_SCRIPTS =
	/(\\[pP]\{(?:Script|Script_Extensions|sc|scx)=)(?:Beria_Erfe|Berf|Jurchen|Jurc|Proto_Cuneiform|Pcun|Seal|Sidetic|Sidt|Tai_Yo|Tayo|Tolong_Siki|Tols)\}/g;

/** Whether the host can make a RegExp whose syntax the runtime accepts. */
export function validateRegExp(pattern: string, flags: string): boolean {
	try {
		new RegExp(pattern, flags);
		return true;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		// The production parser screens these known scripts against the host grammar with Latin.
		const known = pattern.replace(NEWER_SCRIPTS, "$1Latin}");
		if (known === pattern) throw error;
		try {
			new RegExp(known, flags);
		} catch {
			throw error;
		}
		return false;
	}
}
