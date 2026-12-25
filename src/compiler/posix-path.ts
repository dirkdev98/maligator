/**
 * The path operations module resolution needs, for POSIX paths. The runtime compiler
 * resolves modules with them too, and carries no `node:path`.
 */

/** Resolves `.` and `..` lexically and drops a trailing slash. */
export function joinPath(...parts: ReadonlyArray<string>): string {
	const joined = parts.filter((part) => part !== "").join("/");
	const absolute = joined.startsWith("/");
	const kept: Array<string> = [];
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part !== "..") kept.push(part);
		else if (kept.length > 0 && kept.at(-1) !== "..") kept.pop();
		else if (!absolute) kept.push(part);
	}
	return (absolute ? "/" : "") + kept.join("/") || ".";
}

/** `file` itself when it is absolute, otherwise the path it names from `directory`. */
export function resolvePath(directory: string, file: string): string {
	return file.startsWith("/") ? joinPath(file) : joinPath(directory, file);
}

export function directoryName(file: string): string {
	const slash = file.lastIndexOf("/");
	return slash < 0 ? "." : slash === 0 ? "/" : file.slice(0, slash);
}

export function baseName(file: string): string {
	return file.slice(file.lastIndexOf("/") + 1);
}

/** The file URL of an absolute path, as `pathToFileURL` writes it. */
export function fileUrl(file: string): string {
	const url = new URL("file:///");
	// The pathname setter leaves these alone, though a file name may hold them.
	url.pathname = file.replace(/[%\\\n\r\t]/g, (character) =>
		encodeURIComponent(character),
	);
	return url.href;
}

/** The path a file URL names, or undefined for one that names none. */
export function urlPath(url: string): string | undefined {
	try {
		const { protocol, hostname, pathname } = new URL(url);
		if (protocol !== "file:" || hostname !== "" || /%2f/i.test(pathname))
			return undefined;
		return decodeURIComponent(pathname);
	} catch {
		return undefined;
	}
}
