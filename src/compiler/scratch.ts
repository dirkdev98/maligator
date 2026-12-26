/**
 * Where the analyses of one family take their zeroed typed arrays. A typed array
 * over 64 bytes gets its own off-heap allocation, about 140 ns each, and code
 * generation takes some fifty per family: for a small function that is more than
 * its analyses cost. `Scratch` carves them from one buffer that every family reuses.
 */
export interface Allocator {
	int32(length: number): Int32Array;
	int16(length: number): Int16Array;
	uint8(length: number): Uint8Array;
	float64(length: number): Float64Array;
}

/** Plain typed arrays, each its own allocation, for callers that keep them. */
export const fresh: Allocator = {
	int32: (length) => new Int32Array(length),
	int16: (length) => new Int16Array(length),
	uint8: (length) => new Uint8Array(length),
	float64: (length) => new Float64Array(length),
};

/** The buffer stops growing here; a family needing more takes plain arrays beyond it. */
const MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Arrays valid until the next `reset`: nothing taken from it may outlive the work
 * that took it. The buffer grows at a reset to what the previous work needed.
 *
 * Everything past the bytes in use is zero, so a reset zeroes what the work used
 * in one pass and an array is a bare view. Even a small typed array on V8's heap
 * costs about twice as much as a view, and a fill per view would cost as much again.
 */
export class Scratch implements Allocator {
	#buffer = new ArrayBuffer(64 * 1024);
	#bytes = new Uint8Array(this.#buffer);
	/** The size of the buffer, apart from it since every array asks. */
	#size = this.#buffer.byteLength;
	#used = 0;
	#needed = 0;

	/** Bytes handed out since the last reset, those that did not fit the buffer included. */
	get bytes(): number {
		return this.#needed;
	}

	reset(): void {
		if (this.#needed > this.#size && this.#size < MAX_BUFFER) {
			while (this.#size < this.#needed && this.#size < MAX_BUFFER) this.#size *= 2;
			this.#buffer = new ArrayBuffer(this.#size);
			this.#bytes = new Uint8Array(this.#buffer);
		} else this.#bytes.fill(0, 0, this.#used);
		this.#used = 0;
		this.#needed = 0;
	}

	/** The offset of `bytes` more in the buffer, or -1 for a plain array. */
	#take(bytes: number): number {
		const aligned = (bytes + 7) & ~7;
		this.#needed += aligned;
		if (this.#used + aligned > this.#size) return -1;
		const offset = this.#used;
		this.#used += aligned;
		return offset;
	}

	int32(length: number): Int32Array {
		const offset = this.#take(length * 4);
		return offset < 0
			? new Int32Array(length)
			: new Int32Array(this.#buffer, offset, length);
	}

	int16(length: number): Int16Array {
		const offset = this.#take(length * 2);
		return offset < 0
			? new Int16Array(length)
			: new Int16Array(this.#buffer, offset, length);
	}

	uint8(length: number): Uint8Array {
		const offset = this.#take(length);
		return offset < 0
			? new Uint8Array(length)
			: new Uint8Array(this.#buffer, offset, length);
	}

	float64(length: number): Float64Array {
		const offset = this.#take(length * 8);
		return offset < 0
			? new Float64Array(length)
			: new Float64Array(this.#buffer, offset, length);
	}
}
