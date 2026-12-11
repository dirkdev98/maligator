// Generated from src/platform/catalog.ts; edit the catalog and regenerate.
/**
 * The HTTP/2 framing and HPACK session behind `node:http2`. Header lists and events
 * cross as length-prefixed byte records.
 */
declare module "maligator:internal/http2" {
	/**
	 * Create a session that advertises the packed settings, enforces the limits and
	 * queues its preface. Its DATA events view the received bytes only when node:net
	 * reads `transport` from a connection it owns.
	 */
	export const open: (
		server: boolean,
		settings: Uint8Array,
		connectionWindow: number,
		limits: Uint32Array,
		transport: object,
	) => number;
	/**
	 * Free a session.
	 */
	export const close: (session: number) => void;
	/**
	 * Feed received bytes and return the queued event records.
	 */
	export const receive: (
		session: number,
		bytes: Uint8Array | undefined,
	) => Buffer | undefined;
	/**
	 * Take the bytes waiting for the transport.
	 */
	export const output: (session: number) => Buffer | undefined;
	/**
	 * Queue a frame-producing operation; negative when the session refuses it.
	 */
	export const submit: (
		session: number,
		op: number,
		stream: number,
		flags: number,
		payload: Uint8Array | undefined,
	) => number;
	/**
	 * Read session or stream state.
	 */
	export const query: (session: number, what: number, stream: number) => number;
	/**
	 * The local or remote settings, packed like `getPackedSettings`.
	 */
	export const settings: (session: number, remote: boolean) => Buffer | undefined;
}
