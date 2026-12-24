/** A write that found no space, which the user makes and a build can't. */
export class DiskFullError extends Error {
	override readonly name = "DiskFullError";
	/** A file or directory on the disk, unless the failed write didn't say. */
	readonly place: string | undefined;

	constructor(place: string | undefined, cause?: unknown) {
		super(
			`${place === undefined ? "a disk" : `the disk that holds ${place}`} is full; free some space and try again`,
			{ cause },
		);
		this.place = place;
	}
}

/** `error`, or what to tell the user when it is a write under `place` without space. */
export function diskFullOr(error: unknown, place?: string): unknown {
	if (error instanceof DiskFullError) return error;
	const { code, path } = (error ?? {}) as NodeJS.ErrnoException;
	return code === "ENOSPC" || code === "EDQUOT"
		? new DiskFullError(place ?? path, error)
		: error;
}
