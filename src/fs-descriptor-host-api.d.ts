// Generated from src/platform/catalog.ts; edit the catalog and regenerate.
/**
 * Descriptor operations for incremental I/O on the blocking-work pool.
 */
declare module "maligator:internal/fs-descriptor" {
	/**
	 * An opaque, GC-owned file descriptor.
	 */
	export type Descriptor = { readonly __descriptor: unique symbol };

	/**
	 * Open a descriptor for reading, writing, or appending.
	 */
	export const openDescriptor: (
		path: string,
		access: 0 | 1 | 2,
		createDirectories: boolean,
		mode: number | undefined,
	) => Promise<Descriptor>;
	/**
	 * Read up to length bytes from offset in one call, as chunks of chunkLength bytes
	 * that each own their buffer. A length of at most 16 chunks is accepted, and EOF
	 * gives no chunks.
	 */
	export const readChunks: (
		path: string,
		descriptor: Descriptor,
		offset: number,
		chunkLength: number,
		length: number,
	) => Promise<Array<Uint8Array<ArrayBuffer>>>;
	/**
	 * Write the chunks in order and in full at the descriptor's current write position,
	 * and fulfill with each chunk's byte length.
	 */
	export const writeChunks: (
		path: string,
		descriptor: Descriptor,
		chunks: ReadonlyArray<string | ArrayBufferView | ArrayBuffer>,
	) => Promise<Array<number>>;
	/**
	 * Sync an open descriptor to disk.
	 */
	export const flushDescriptor: (path: string, descriptor: Descriptor) => Promise<void>;
	/**
	 * Close an open descriptor.
	 */
	export const closeDescriptor: (path: string, descriptor: Descriptor) => Promise<void>;
}
