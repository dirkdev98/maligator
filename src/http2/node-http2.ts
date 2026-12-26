import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { STATUS_CODES } from "node:http";
import * as net from "node:net";
import { Duplex, Readable, Stream } from "node:stream";
import * as tls from "node:tls";
import {
	close as closeHandle,
	open as openHandle,
	output as takeOutput,
	query,
	receive,
	settings as handleSettings,
	submit,
} from "maligator:internal/http2";
import { extraConstants } from "./node-http2-constants.generated.ts";

// `node:http2` over the runtime's sans-IO HTTP/2 session. The session frames,
// parses, compresses headers and keeps flow-control windows; this module owns
// the socket, the stream objects and the Node API on top. The binding speaks
// in length-prefixed byte records, so header lists are encoded and decoded here.

const OP_REQUEST = 1;
const OP_HEADERS = 2;
const OP_PUSH = 3;
const OP_DATA = 4;
const OP_RESET = 5;
const OP_SETTINGS = 6;
const OP_PING = 7;
const OP_GOAWAY = 8;
const OP_CONSUME = 9;
const OP_WINDOW = 10;

const QUERY_SEND_WINDOW = 1;
const QUERY_CONNECTION_SEND_WINDOW = 2;
const QUERY_CONNECTION_RECEIVE_WINDOW = 3;
const QUERY_CAN_OPEN = 4;
const QUERY_OUTPUT_PENDING = 6;
const QUERY_LAST_PEER_STREAM = 7;
const QUERY_FAILED = 11;

const EVENT_HEADERS = 1;
const EVENT_DATA = 2;
const EVENT_STREAM_RESET = 3;
const EVENT_STREAM_ERROR = 4;
const EVENT_STREAM_CLOSED = 5;
const EVENT_SETTINGS = 6;
const EVENT_SETTINGS_ACK = 7;
const EVENT_PING = 8;
const EVENT_PING_ACK = 9;
const EVENT_GOAWAY = 10;
const EVENT_WINDOW = 11;
const EVENT_PUSH_PROMISE = 12;
const EVENT_CONNECTION_ERROR = 13;
// DATA whose payload is the u32 offset and u32 length of the DATA in the received chunk.
const EVENT_RECEIVED_DATA = 0x80;

// DATA framed before the session hands its output to the socket: a socket turn's worth.
const FLUSH_BYTES = 64 * 1024;

const NO_ERROR = 0;
const INTERNAL_ERROR = 2;
const REFUSED_STREAM = 7;
const CANCEL = 8;

const FLAG_END_STREAM = 1;
const FLAG_END_HEADERS = 4;

const SESSION_SERVER = 0;
const SESSION_CLIENT = 1;

const ERROR_NAMES = [
	"NO_ERROR",
	"PROTOCOL_ERROR",
	"INTERNAL_ERROR",
	"FLOW_CONTROL_ERROR",
	"SETTINGS_TIMEOUT",
	"STREAM_CLOSED",
	"FRAME_SIZE_ERROR",
	"REFUSED_STREAM",
	"CANCEL",
	"COMPRESSION_ERROR",
	"CONNECT_ERROR",
	"ENHANCE_YOUR_CALM",
	"INADEQUATE_SECURITY",
	"HTTP_1_1_REQUIRED",
];

const HEADER_NAMES = [
	":status",
	":method",
	":authority",
	":scheme",
	":path",
	":protocol",
	"accept-encoding",
	"accept-language",
	"accept-ranges",
	"accept",
	"access-control-allow-credentials",
	"access-control-allow-headers",
	"access-control-allow-methods",
	"access-control-allow-origin",
	"access-control-expose-headers",
	"access-control-request-headers",
	"access-control-request-method",
	"age",
	"authorization",
	"cache-control",
	"connection",
	"content-disposition",
	"content-encoding",
	"content-length",
	"content-type",
	"cookie",
	"date",
	"etag",
	"forwarded",
	"host",
	"if-modified-since",
	"if-none-match",
	"if-range",
	"last-modified",
	"link",
	"location",
	"range",
	"referer",
	"server",
	"set-cookie",
	"strict-transport-security",
	"transfer-encoding",
	"te",
	"upgrade-insecure-requests",
	"upgrade",
	"user-agent",
	"vary",
	"x-content-type-options",
	"x-frame-options",
	"keep-alive",
	"proxy-connection",
	"x-xss-protection",
	"alt-svc",
	"content-security-policy",
	"early-data",
	"expect-ct",
	"origin",
	"purpose",
	"timing-allow-origin",
	"x-forwarded-for",
	"priority",
	"accept-charset",
	"access-control-max-age",
	"allow",
	"content-language",
	"content-location",
	"content-md5",
	"content-range",
	"dnt",
	"expect",
	"expires",
	"from",
	"if-match",
	"if-unmodified-since",
	"max-forwards",
	"prefer",
	"proxy-authenticate",
	"proxy-authorization",
	"refresh",
	"retry-after",
	"trailer",
	"tk",
	"via",
	"warning",
	"www-authenticate",
	"http2-settings",
];

const METHOD_NAMES = [
	"ACL",
	"BASELINE-CONTROL",
	"BIND",
	"CHECKIN",
	"CHECKOUT",
	"CONNECT",
	"COPY",
	"DELETE",
	"GET",
	"HEAD",
	"LABEL",
	"LINK",
	"LOCK",
	"MERGE",
	"MKACTIVITY",
	"MKCALENDAR",
	"MKCOL",
	"MKREDIRECTREF",
	"MKWORKSPACE",
	"MOVE",
	"OPTIONS",
	"ORDERPATCH",
	"PATCH",
	"POST",
	"PRI",
	"PROPFIND",
	"PROPPATCH",
	"PUT",
	"REBIND",
	"REPORT",
	"SEARCH",
	"TRACE",
	"UNBIND",
	"UNCHECKOUT",
	"UNLINK",
	"UNLOCK",
	"UPDATE",
	"UPDATEREDIRECTREF",
	"VERSION-CONTROL",
];

const STATUS_NAMES: ReadonlyArray<readonly [number, string]> = [
	[100, "CONTINUE"],
	[101, "SWITCHING_PROTOCOLS"],
	[102, "PROCESSING"],
	[103, "EARLY_HINTS"],
	[200, "OK"],
	[201, "CREATED"],
	[202, "ACCEPTED"],
	[203, "NON_AUTHORITATIVE_INFORMATION"],
	[204, "NO_CONTENT"],
	[205, "RESET_CONTENT"],
	[206, "PARTIAL_CONTENT"],
	[207, "MULTI_STATUS"],
	[208, "ALREADY_REPORTED"],
	[226, "IM_USED"],
	[300, "MULTIPLE_CHOICES"],
	[301, "MOVED_PERMANENTLY"],
	[302, "FOUND"],
	[303, "SEE_OTHER"],
	[304, "NOT_MODIFIED"],
	[305, "USE_PROXY"],
	[307, "TEMPORARY_REDIRECT"],
	[308, "PERMANENT_REDIRECT"],
	[400, "BAD_REQUEST"],
	[401, "UNAUTHORIZED"],
	[402, "PAYMENT_REQUIRED"],
	[403, "FORBIDDEN"],
	[404, "NOT_FOUND"],
	[405, "METHOD_NOT_ALLOWED"],
	[406, "NOT_ACCEPTABLE"],
	[407, "PROXY_AUTHENTICATION_REQUIRED"],
	[408, "REQUEST_TIMEOUT"],
	[409, "CONFLICT"],
	[410, "GONE"],
	[411, "LENGTH_REQUIRED"],
	[412, "PRECONDITION_FAILED"],
	[413, "PAYLOAD_TOO_LARGE"],
	[414, "URI_TOO_LONG"],
	[415, "UNSUPPORTED_MEDIA_TYPE"],
	[416, "RANGE_NOT_SATISFIABLE"],
	[417, "EXPECTATION_FAILED"],
	[418, "TEAPOT"],
	[421, "MISDIRECTED_REQUEST"],
	[422, "UNPROCESSABLE_ENTITY"],
	[423, "LOCKED"],
	[424, "FAILED_DEPENDENCY"],
	[425, "TOO_EARLY"],
	[426, "UPGRADE_REQUIRED"],
	[428, "PRECONDITION_REQUIRED"],
	[429, "TOO_MANY_REQUESTS"],
	[431, "REQUEST_HEADER_FIELDS_TOO_LARGE"],
	[451, "UNAVAILABLE_FOR_LEGAL_REASONS"],
	[500, "INTERNAL_SERVER_ERROR"],
	[501, "NOT_IMPLEMENTED"],
	[502, "BAD_GATEWAY"],
	[503, "SERVICE_UNAVAILABLE"],
	[504, "GATEWAY_TIMEOUT"],
	[505, "HTTP_VERSION_NOT_SUPPORTED"],
	[506, "VARIANT_ALSO_NEGOTIATES"],
	[507, "INSUFFICIENT_STORAGE"],
	[508, "LOOP_DETECTED"],
	[509, "BANDWIDTH_LIMIT_EXCEEDED"],
	[510, "NOT_EXTENDED"],
	[511, "NETWORK_AUTHENTICATION_REQUIRED"],
];

function buildConstants(): Record<string, number | string> {
	const table: Record<string, number | string> = {
		NGHTTP2_ERR_FRAME_SIZE_ERROR: -522,
		NGHTTP2_SESSION_SERVER: SESSION_SERVER,
		NGHTTP2_SESSION_CLIENT: SESSION_CLIENT,
		NGHTTP2_STREAM_STATE_IDLE: 1,
		NGHTTP2_STREAM_STATE_OPEN: 2,
		NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
		NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4,
		NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
		NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6,
		NGHTTP2_STREAM_STATE_CLOSED: 7,
		NGHTTP2_FLAG_NONE: 0,
		NGHTTP2_FLAG_END_STREAM: FLAG_END_STREAM,
		NGHTTP2_FLAG_END_HEADERS: FLAG_END_HEADERS,
		NGHTTP2_FLAG_ACK: 1,
		NGHTTP2_FLAG_PADDED: 8,
		NGHTTP2_FLAG_PRIORITY: 32,
		DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096,
		DEFAULT_SETTINGS_ENABLE_PUSH: 1,
		DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 0xffffffff,
		DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535,
		DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384,
		DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
		DEFAULT_SETTINGS_ENABLE_CONNECT_PROTOCOL: 0,
		MAX_MAX_FRAME_SIZE: 16777215,
		MIN_MAX_FRAME_SIZE: 16384,
		MAX_INITIAL_WINDOW_SIZE: 0x7fffffff,
		NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1,
		NGHTTP2_SETTINGS_ENABLE_PUSH: 2,
		NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3,
		NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4,
		NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5,
		NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6,
		NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8,
		PADDING_STRATEGY_NONE: 0,
		PADDING_STRATEGY_ALIGNED: 1,
		PADDING_STRATEGY_MAX: 2,
		PADDING_STRATEGY_CALLBACK: 1,
	};
	ERROR_NAMES.forEach((name, code) => (table[`NGHTTP2_${name}`] = code));
	table.NGHTTP2_DEFAULT_WEIGHT = 16;
	for (const name of HEADER_NAMES)
		table[`HTTP2_HEADER_${name.replace(/^:/, "").toUpperCase().replaceAll("-", "_")}`] =
			name;
	for (const name of METHOD_NAMES)
		table[`HTTP2_METHOD_${name.replaceAll("-", "_")}`] = name;
	for (const [code, name] of STATUS_NAMES) table[`HTTP_STATUS_${name}`] = code;
	return Object.assign(table, extraConstants);
}

export const constants = buildConstants();

/** Marks header names in an outgoing header object that must never be indexed. */
export const sensitiveHeaders: unique symbol = Symbol("sensitiveHeaders");

type CodedError = Error & { code: string };

function codedError(
	code: string,
	message: string,
	Base: ErrorConstructor = Error,
): CodedError {
	const error = new Base(message) as CodedError;
	error.code = code;
	return error;
}

function invalidArgType(name: string, expected: string, value: unknown): CodedError {
	const received =
		value === null
			? "null"
			: typeof value === "object"
				? "an instance of Object"
				: typeof value;
	return codedError(
		"ERR_INVALID_ARG_TYPE",
		`The "${name}" argument must be ${expected}. Received ${received}`,
		TypeError,
	);
}

function errorName(code: number): string {
	const name = ERROR_NAMES[code];
	return name === undefined ? String(code) : `NGHTTP2_${name}`;
}

function streamError(code: number): CodedError {
	return codedError(
		"ERR_HTTP2_STREAM_ERROR",
		`Stream closed with error code ${errorName(code)}`,
	);
}

function sessionError(code: number): CodedError {
	return codedError("ERR_HTTP2_SESSION_ERROR", `Session closed with error code ${code}`);
}

function invalidSession(): CodedError {
	return codedError("ERR_HTTP2_INVALID_SESSION", "The session has been destroyed");
}

function invalidStream(): CodedError {
	return codedError("ERR_HTTP2_INVALID_STREAM", "The stream has been destroyed");
}

class AbortError extends Error {
	code = "ABORT_ERR";
	constructor(message = "The operation was aborted", options?: { cause?: unknown }) {
		super(message, options);
		this.name = "AbortError";
	}
}

function isAbortError(error: unknown): boolean {
	return error instanceof Error && error.name === "AbortError";
}

export interface Settings {
	headerTableSize?: number;
	enablePush?: boolean;
	initialWindowSize?: number;
	maxFrameSize?: number;
	maxConcurrentStreams?: number;
	maxHeaderListSize?: number;
	maxHeaderSize?: number;
	enableConnectProtocol?: boolean;
}

type SettingName = Exclude<keyof Settings, "maxHeaderSize">;

// Identifier, then the accepted range; a boolean setting has no range.
const SETTING_SPECS: ReadonlyArray<readonly [SettingName, number, number, number]> = [
	["headerTableSize", 1, 0, 0xffffffff],
	["enablePush", 2, -1, -1],
	["maxConcurrentStreams", 3, 0, 0xffffffff],
	["initialWindowSize", 4, 0, 0x7fffffff],
	["maxFrameSize", 5, 16384, 16777215],
	["maxHeaderListSize", 6, 0, 0xffffffff],
	["enableConnectProtocol", 8, -1, -1],
];

/** Validated `[identifier, value]` pairs of a settings object, in identifier order. */
function settingEntries(settings: Settings): Array<[number, number]> {
	if (settings === null || typeof settings !== "object")
		throw invalidArgType("settings", "of type object", settings);
	const values: Record<string, number | boolean | undefined> = { ...settings };
	if (settings.maxHeaderSize !== undefined)
		values.maxHeaderListSize = settings.maxHeaderSize;
	const entries: Array<[number, number]> = [];
	for (const [name, id, min, max] of SETTING_SPECS) {
		const value = values[name];
		if (value === undefined) continue;
		if (min < 0) {
			if (typeof value !== "boolean")
				throw codedError(
					"ERR_HTTP2_INVALID_SETTING_VALUE",
					`Invalid value for setting "${name}": ${String(value)}`,
					TypeError,
				);
			entries.push([id, value ? 1 : 0]);
		} else {
			if (typeof value !== "number" || !(value >= min && value <= max))
				throw codedError(
					"ERR_HTTP2_INVALID_SETTING_VALUE",
					`Invalid value for setting "${name}": ${String(value)}`,
					RangeError,
				);
			entries.push([id, value]);
		}
	}
	return entries;
}

function packSettings(entries: ReadonlyArray<readonly [number, number]>): Buffer {
	const packed = Buffer.alloc(entries.length * 6);
	entries.forEach(([id, value], index) => {
		packed.writeUInt16BE(id, index * 6);
		packed.writeUInt32BE(value, index * 6 + 2);
	});
	return packed;
}

export function getDefaultSettings(): Settings {
	return {
		headerTableSize: 4096,
		enablePush: true,
		initialWindowSize: 65535,
		maxFrameSize: 16384,
		maxConcurrentStreams: 0xffffffff,
		maxHeaderSize: 65535,
		maxHeaderListSize: 65535,
		enableConnectProtocol: false,
	};
}

export function getPackedSettings(settings?: Settings): Buffer {
	return packSettings(settingEntries(settings === undefined ? {} : settings));
}

export function getUnpackedSettings(
	buffer: ArrayBufferView,
	options: { validate?: boolean } = {},
): Settings {
	if (!ArrayBuffer.isView(buffer))
		throw invalidArgType("buf", "an instance of Buffer, TypedArray, or DataView", buffer);
	if (buffer.byteLength % 6 !== 0)
		throw codedError(
			"ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH",
			"Packed settings length must be a multiple of six",
			RangeError,
		);
	const bytes = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	// Node returns only the settings the buffer carries, so the result is built
	// from entries rather than a literal with every field.
	const entries: Array<[keyof Settings, number | boolean]> = [];
	for (let offset = 0; offset < bytes.length; offset += 6) {
		const value = bytes.readUInt32BE(offset + 2);
		switch (bytes.readUInt16BE(offset)) {
			case 1:
				entries.push(["headerTableSize", value]);
				break;
			case 2:
				entries.push(["enablePush", value !== 0]);
				break;
			case 3:
				entries.push(["maxConcurrentStreams", value]);
				break;
			case 4:
				entries.push(["initialWindowSize", value]);
				break;
			case 5:
				entries.push(["maxFrameSize", value]);
				break;
			case 6:
				entries.push(["maxHeaderSize", value], ["maxHeaderListSize", value]);
				break;
			case 8:
				entries.push(["enableConnectProtocol", value !== 0]);
				break;
		}
	}
	const settings = Object.fromEntries(entries) as Settings;
	if (options?.validate === true) {
		if (settings.enablePush !== undefined && (bytes.length === 0 || settings.enablePush))
			for (let offset = 0; offset < bytes.length; offset += 6)
				if (bytes.readUInt16BE(offset) === 2 && bytes.readUInt32BE(offset + 2) > 1)
					throw codedError(
						"ERR_HTTP2_INVALID_SETTING_VALUE",
						`Invalid value for setting "enablePush": ${bytes.readUInt32BE(offset + 2)}`,
						RangeError,
					);
		settingEntries(settings);
	}
	return settings;
}

/** A session's settings as Node reports them: every field, in Node's order. */
function unpackHandleSettings(handle: number, remote: boolean): Settings {
	const packed = handleSettings(handle, remote);
	if (packed === undefined) return {};
	const values = getUnpackedSettings(packed);
	return {
		headerTableSize: values.headerTableSize,
		enablePush: values.enablePush,
		initialWindowSize: values.initialWindowSize,
		maxFrameSize: values.maxFrameSize,
		maxConcurrentStreams: values.maxConcurrentStreams,
		maxHeaderListSize: values.maxHeaderListSize,
		maxHeaderSize: values.maxHeaderListSize,
		enableConnectProtocol: values.enableConnectProtocol,
	};
}

type OutgoingHeaders = Record<
	string,
	string | number | ReadonlyArray<string | number> | undefined
>;
export type IncomingHeaders = Record<string, string | Array<string> | number | undefined>;

const CONNECTION_HEADERS = new Set([
	"connection",
	"upgrade",
	"http2-settings",
	"te",
	"transfer-encoding",
	"keep-alive",
	"proxy-connection",
]);

const SINGLE_VALUE_HEADERS = new Set([
	":status",
	":method",
	":authority",
	":scheme",
	":path",
	":protocol",
	"access-control-allow-credentials",
	"access-control-max-age",
	"access-control-request-method",
	"age",
	"authorization",
	"content-encoding",
	"content-language",
	"content-length",
	"content-location",
	"content-md5",
	"content-range",
	"content-type",
	"date",
	"dnt",
	"etag",
	"expires",
	"from",
	"host",
	"if-match",
	"if-modified-since",
	"if-none-match",
	"if-range",
	"if-unmodified-since",
	"last-modified",
	"location",
	"max-forwards",
	"proxy-authorization",
	"range",
	"referer",
	"retry-after",
	"tk",
	"upgrade-insecure-requests",
	"user-agent",
	"x-content-type-options",
]);

const REQUEST_PSEUDO_HEADERS = new Set([
	":method",
	":scheme",
	":authority",
	":path",
	":protocol",
]);
const RESPONSE_PSEUDO_HEADERS = new Set([":status"]);
const NO_PSEUDO_HEADERS = new Set<string>();

/**
 * Encodes a Node header object as the binding's header list record: u32 count,
 * then per field u8 never-indexed, u32 name length, name, u32 value length and
 * value, little-endian. Pseudo-headers go first, as RFC 9113 requires. Header
 * strings travel as latin1, like Node's HTTP/2 bindings.
 */
function encodeHeaders(headers: OutgoingHeaders, pseudo: ReadonlySet<string>): Buffer {
	const neverIndex = new Set<string>();
	const marked = (headers as Record<symbol, unknown>)[sensitiveHeaders];
	if (Array.isArray(marked))
		for (const name of marked) neverIndex.add(String(name).toLowerCase());
	const leading: Array<string> = [];
	const fields: Array<string> = [];
	for (const key of Object.keys(headers)) {
		const value = headers[key];
		if (value === undefined) continue;
		const name = key.toLowerCase();
		if (name.length === 0)
			throw codedError(
				"ERR_INVALID_HTTP_TOKEN",
				'Header name must be a valid HTTP token [""]',
				TypeError,
			);
		const isPseudo = name.charCodeAt(0) === 58;
		if (isPseudo && !pseudo.has(name))
			throw codedError(
				"ERR_HTTP2_INVALID_PSEUDOHEADER",
				`"${name}" is an invalid pseudoheader or is used incorrectly`,
				TypeError,
			);
		if (CONNECTION_HEADERS.has(name) && !(name === "te" && value === "trailers"))
			throw codedError(
				"ERR_HTTP2_INVALID_CONNECTION_HEADERS",
				`HTTP/1 Connection specific headers are forbidden: "${name}"`,
				TypeError,
			);
		const target = isPseudo ? leading : fields;
		if (Array.isArray(value)) {
			if (value.length > 1 && SINGLE_VALUE_HEADERS.has(name))
				throw codedError(
					"ERR_HTTP2_HEADER_SINGLE_VALUE",
					`Header field "${name}" must only have a single value`,
					TypeError,
				);
			for (const item of value) target.push(name, String(item));
		} else {
			target.push(name, String(value));
		}
	}
	const all = leading.concat(fields);
	let length = 4;
	for (let i = 0; i < all.length; i += 2)
		length += 9 + all[i]!.length + all[i + 1]!.length;
	const record = Buffer.allocUnsafe(length);
	record.writeUInt32LE(all.length / 2, 0);
	let offset = 4;
	for (let i = 0; i < all.length; i += 2) {
		const name = all[i]!;
		const value = all[i + 1]!;
		record[offset] =
			neverIndex.has(name) ||
			name === "authorization" ||
			name === "proxy-authorization" ||
			(name === "cookie" && value.length < 20)
				? 1
				: 0;
		record.writeUInt32LE(name.length, offset + 1);
		record.write(name, offset + 5, "latin1");
		offset += 5 + name.length;
		record.writeUInt32LE(value.length, offset);
		record.write(value, offset + 4, "latin1");
		offset += 4 + value.length;
	}
	return record;
}

interface ReceivedHeaders {
	headers: IncomingHeaders;
	raw: Array<string>;
}

function decodeHeaders(events: Buffer, start: number): ReceivedHeaders {
	const count = events.readUInt32LE(start);
	const raw: Array<string> = [];
	const sensitive: Array<string> = [];
	let offset = start + 4;
	for (let i = 0; i < count; i++) {
		const neverIndexed = events[offset] !== 0;
		const nameLength = events.readUInt32LE(offset + 1);
		const name = events.toString("latin1", offset + 5, offset + 5 + nameLength);
		offset += 5 + nameLength;
		const valueLength = events.readUInt32LE(offset);
		const value = events.toString("latin1", offset + 4, offset + 4 + valueLength);
		offset += 4 + valueLength;
		raw.push(name, value);
		if (neverIndexed) sensitive.push(name);
	}
	const headers: IncomingHeaders = Object.create(null) as IncomingHeaders;
	for (let i = 0; i < raw.length; i += 2) {
		const name = raw[i]!;
		const value = raw[i + 1]!;
		const existing = headers[name];
		if (existing === undefined) {
			headers[name] =
				name === ":status" ? Number(value) | 0 : name === "set-cookie" ? [value] : value;
		} else if (!SINGLE_VALUE_HEADERS.has(name)) {
			if (name === "cookie") headers[name] = `${String(existing)}; ${value}`;
			else if (Array.isArray(existing)) existing.push(value);
			else headers[name] = `${String(existing)}, ${value}`;
		}
	}
	(headers as Record<symbol, unknown>)[sensitiveHeaders] = sensitive;
	return { headers, raw };
}

function copyHeaders(headers: unknown, name = "headers"): OutgoingHeaders {
	if (headers === undefined || headers === null)
		return Object.create(null) as OutgoingHeaders;
	if (typeof headers !== "object") throw invalidArgType(name, "of type object", headers);
	return Object.assign(Object.create(null) as OutgoingHeaders, headers);
}

let cachedDate = "";
let cachedDateSecond = -1;

function utcDate(): string {
	const now = Date.now();
	const second = Math.floor(now / 1000);
	if (second !== cachedDateSecond) {
		cachedDateSecond = second;
		cachedDate = new Date(now).toUTCString();
	}
	return cachedDate;
}

type IdleTimer = ReturnType<typeof setTimeout>;

/**
 * How long a gracefully closed session waits for its peer to end the connection: well
 * past any round trip, short enough that a program waiting on the socket still exits.
 */
const LINGER_MS = 2000;

/** An idle timer that `touch` restarts; `fire` runs once the target stays idle. */
class Idle {
	private timer: IdleTimer | undefined = undefined;
	private milliseconds = 0;
	private readonly fire: () => void;

	constructor(fire: () => void) {
		this.fire = fire;
	}

	set(milliseconds: number): void {
		this.milliseconds = milliseconds;
		this.clear();
		this.touch();
	}

	touch(): void {
		if (this.milliseconds <= 0) return;
		if (this.timer !== undefined) {
			this.timer.refresh();
			return;
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.fire();
		}, this.milliseconds);
		this.timer.unref();
	}

	clear(): void {
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
	}
}

function validateTimeout(milliseconds: unknown): number {
	if (typeof milliseconds !== "number" || !(milliseconds >= 0))
		throw invalidArgType("msecs", "of type number", milliseconds);
	return milliseconds;
}

type PingCallback = (error: Error | null, duration: number, payload: Buffer) => void;
type SettingsCallback = (
	error: Error | null,
	settings: Settings,
	duration: number,
) => void;

interface SessionOptions {
	settings?: Settings;
	maxOutstandingPings?: number;
	maxHeaderListPairs?: number;
	maxSettings?: number;
	maxSessionInvalidFrames?: number;
	maxSessionRejectedStreams?: number;
	maxSessionMemory?: number;
	streamResetBurst?: number;
	streamResetRate?: number;
	[option: string]: unknown;
}

/**
 * The session's limits in the order `open` takes them, with Node's defaults. Node stores
 * each option in a Uint32Array, so values convert the same way here.
 */
function sessionLimits(server: boolean, options: SessionOptions): Uint32Array {
	const option = (value: unknown, fallback: number) =>
		typeof value === "number" ? value : fallback;
	const atLeastOne = (value: unknown, fallback: number) =>
		typeof value === "number" ? Math.max(1, value) : fallback;
	// Node limits resets only when both options are given.
	const resetLimit =
		typeof options.streamResetBurst === "number" &&
		typeof options.streamResetRate === "number";
	return Uint32Array.of(
		// Room for the pseudo-headers: four in a request, `:status` in a response.
		Math.max(option(options.maxHeaderListPairs, 128) >>> 0, server ? 4 : 1),
		atLeastOne(options.maxSettings, 32),
		option(options.maxSessionInvalidFrames, 1000),
		option(options.maxSessionRejectedStreams, 100),
		atLeastOne(options.maxSessionMemory, 10),
		resetLimit ? atLeastOne(options.streamResetBurst, 1000) : 1000,
		resetLimit ? atLeastOne(options.streamResetRate, 33) : 33,
	);
}

const kCore = Symbol("kCore");

/** The connection-level state behind an `Http2Session`. */
class SessionCore {
	readonly owner: Http2Session;
	readonly server: boolean;
	readonly socket: net.Socket;
	handle: number;
	readonly streams = new Map<number, StreamCore>();
	/** Streams with queued DATA or a pending end, served in arrival order. */
	readonly sending = new Set<StreamCore>();
	/** Client requests that wait for the connection or for stream capacity. */
	waiting: Array<StreamCore> = [];
	/** Streams reset by `close()`; each closes once its RST_STREAM is written. */
	readonly resetting = new Set<StreamCore>();
	connecting: boolean;
	closed = false;
	destroyed = false;
	goawayCode = NO_ERROR;
	destroyCode = NO_ERROR;
	goawaySent = false;
	private scheduled = false;
	private writeScheduled = false;
	private congested = false;
	private unflushed = 0;
	private pingSequence = 0;
	readonly pings: Array<{ payload: Buffer; started: number; callback: PingCallback }> =
		[];
	readonly settingsAcks: Array<{
		started: number;
		callback: SettingsCallback | undefined;
	}> = [];
	localSettings: Settings;
	remoteSettings: Settings = {};
	readonly idle: Idle;
	readonly maxOutstandingPings: number;

	constructor(
		owner: Http2Session,
		server: boolean,
		socket: net.Socket,
		options: SessionOptions,
		connecting: boolean,
	) {
		this.owner = owner;
		this.server = server;
		this.socket = socket;
		// As Node's session does: with Nagle's algorithm, a WINDOW_UPDATE or the tail of a
		// DATA burst would wait for the peer to acknowledge earlier output.
		if (typeof socket.setNoDelay === "function") socket.setNoDelay(true);
		const local: Settings = { ...getDefaultSettings(), ...options.settings };
		// As in Node, a header list limit is advertised only when the user sets one;
		// the host enforces its own default without stating it.
		if (options.settings?.maxHeaderSize === undefined) {
			delete local.maxHeaderSize;
			if (options.settings?.maxHeaderListSize === undefined)
				delete local.maxHeaderListSize;
		}
		if (server) delete local.enablePush;
		this.handle = openHandle(
			server,
			packSettings(settingEntries(local)),
			65535,
			sessionLimits(server, options),
			socket,
		);
		this.localSettings = unpackHandleSettings(this.handle, false);
		this.remoteSettings = unpackHandleSettings(this.handle, true);
		this.settingsAcks.push({ started: performance.now(), callback: undefined });
		this.maxOutstandingPings =
			typeof options.maxOutstandingPings === "number" ? options.maxOutstandingPings : 10;
		this.connecting = connecting;
		this.idle = new Idle(() => {
			if (!this.destroyed) this.owner.emit("timeout");
		});
		socket.on("data", (chunk: Buffer) => this.receive(chunk));
		socket.on("drain", () => {
			this.congested = false;
			this.service();
		});
		socket.on("error", (error: Error) => this.destroy(error));
		socket.on("close", () => this.destroy());
	}

	connected(): void {
		if (this.destroyed) return;
		this.connecting = false;
		this.owner.emit("connect", this.owner, this.socket);
		this.service();
	}

	receive(chunk: Buffer): void {
		if (this.handle === 0) return;
		this.idle.touch();
		const events = receive(this.handle, chunk);
		if (events !== undefined) this.dispatch(events, chunk);
		this.service();
	}

	/** Opens waiting requests, frames queued DATA and schedules the output's write. */
	service(): void {
		if (this.handle === 0 || this.connecting) return;
		this.openWaiting();
		for (const stream of this.sending) {
			if (this.congested) break;
			stream.send();
		}
		if (this.writeScheduled) return;
		this.writeScheduled = true;
		setImmediate(() => {
			this.writeScheduled = false;
			this.write();
		});
	}

	/**
	 * Writes the output once the turn's callbacks, ticks and microtasks have run, as
	 * Node's session sends from an immediate. The frames of one turn then share a send,
	 * such as the tail of a write that flow control split and the head of the next write
	 * its 'drain' let in, instead of costing one each.
	 */
	private write(): void {
		if (this.handle === 0 || this.connecting) return;
		this.flush();
		// Node destroys a stream reset by close() only once the session reports it closed.
		for (const stream of this.resetting) {
			this.resetting.delete(stream);
			stream.onClosed(stream.rstCode);
		}
		// Submissions queue events too, such as a stream closing once both ends finish.
		const events = receive(this.handle, undefined);
		if (events !== undefined) {
			this.dispatch(events);
			this.flush();
		}
		this.maybeDestroy();
	}

	schedule(): void {
		if (this.scheduled || this.handle === 0) return;
		this.scheduled = true;
		queueMicrotask(() => {
			this.scheduled = false;
			this.service();
		});
	}

	/**
	 * Hands session output to the socket until it is congested. The rest waits in the
	 * session, which bounds what a peer that never reads can make it queue, and goes
	 * out on 'drain'; `final` writes everything before the session closes.
	 */
	flush(final = false): void {
		// Output after the socket's writable side ended, as when the peer ends the
		// connection first, has nowhere to go: the write would destroy the socket with
		// ERR_STREAM_WRITE_AFTER_END before its close reaches the session.
		if (this.handle === 0 || this.connecting || !this.socket.writable) return;
		this.unflushed = 0;
		while (final || !this.congested) {
			const bytes = takeOutput(this.handle);
			if (bytes === undefined) return;
			this.idle.touch();
			if (!this.socket.write(bytes)) this.congested = true;
		}
	}

	get isCongested(): boolean {
		return this.congested;
	}

	/** Flushes once a socket turn's worth of DATA waits; `write` sends the rest. */
	framed(bytes: number): void {
		this.unflushed += bytes;
		if (this.unflushed >= FLUSH_BYTES) this.flush();
	}

	/**
	 * The session hit a connection error that dispatch has yet to reach. Events queued
	 * before it describe a live connection, as nghttp2 delivers them to Node, so what
	 * handlers submit in reply is discarded instead of refused.
	 */
	get failing(): boolean {
		return this.query(QUERY_FAILED) === 1;
	}

	query(what: number, stream = 0): number {
		return this.handle === 0 ? -1 : query(this.handle, what, stream);
	}

	submit(op: number, stream: number, flags: number, payload?: Uint8Array): number {
		return this.handle === 0 ? -1 : submit(this.handle, op, stream, flags, payload);
	}

	openWaiting(): void {
		while (this.waiting.length > 0 && this.query(QUERY_CAN_OPEN) === 1) {
			const stream = this.waiting.shift()!;
			if (stream.owner.destroyed || stream.closed) continue;
			stream.open();
		}
	}

	/** Delivers event records; DATA may be a view of `received`, the chunk that produced them. */
	private dispatch(events: Buffer, received?: Buffer): void {
		let offset = 0;
		while (offset < events.length) {
			const kind = events[offset]!;
			const id = events.readUInt32LE(offset + 1);
			const extra = events.readUInt32LE(offset + 5);
			const end = events[offset + 9] !== 0;
			const length = events.readUInt32LE(offset + 10);
			const start = offset + 14;
			offset = start + length;
			switch (kind) {
				case EVENT_HEADERS:
					this.onHeaders(id, decodeHeaders(events, start), end);
					break;
				case EVENT_DATA:
					this.onData(id, events.subarray(start, start + length), end);
					break;
				case EVENT_RECEIVED_DATA: {
					const at = events.readUInt32LE(start);
					const size = events.readUInt32LE(start + 4);
					this.onData(id, received!.subarray(at, at + size), end);
					break;
				}
				case EVENT_STREAM_RESET:
				case EVENT_STREAM_ERROR:
					this.streams.get(id)?.onClosed(extra);
					break;
				case EVENT_STREAM_CLOSED:
					this.streams.get(id)?.onClosed(NO_ERROR);
					break;
				case EVENT_SETTINGS:
					this.remoteSettings = unpackHandleSettings(this.handle, true);
					this.owner.emit("remoteSettings", this.remoteSettings);
					break;
				case EVENT_SETTINGS_ACK: {
					const pending = this.settingsAcks.shift();
					this.localSettings = unpackHandleSettings(this.handle, false);
					this.owner.emit("localSettings", this.localSettings);
					pending?.callback?.(
						null,
						this.localSettings,
						performance.now() - pending.started,
					);
					break;
				}
				case EVENT_PING:
					this.owner.emit("ping", Buffer.copyBytesFrom(events, start, length));
					break;
				case EVENT_PING_ACK:
					this.onPingAck(Buffer.copyBytesFrom(events, start, length));
					break;
				case EVENT_GOAWAY:
					this.onGoaway(extra, id, Buffer.copyBytesFrom(events, start, length));
					break;
				case EVENT_WINDOW:
					break;
				case EVENT_PUSH_PROMISE:
					this.onPushPromise(id, extra, decodeHeaders(events, start));
					break;
				case EVENT_CONNECTION_ERROR: {
					const message = events.toString("latin1", start, start + length);
					// The session words this failure as Node does, which gives it its own code.
					const code =
						message === "Too many invalid HTTP/2 frames"
							? "ERR_HTTP2_TOO_MANY_INVALID_FRAMES"
							: "ERR_HTTP2_ERROR";
					this.destroy(codedError(code, message), extra);
					return;
				}
			}
			if (this.handle === 0) return;
		}
	}

	private onData(id: number, bytes: Buffer, end: boolean): void {
		const stream = this.streams.get(id);
		if (stream === undefined) this.submit(OP_CONSUME, id, bytes.length);
		else stream.onData(bytes, end);
	}

	private onHeaders(id: number, received: ReceivedHeaders, end: boolean): void {
		const flags = FLAG_END_HEADERS | (end ? FLAG_END_STREAM : 0);
		let stream = this.streams.get(id);
		if (stream === undefined) {
			if (!this.server || (id & 1) === 0) return;
			const created = new ServerHttp2Stream(
				this.owner as ServerHttp2Session,
				id,
				received.headers,
			);
			stream = created[kCore];
			this.streams.set(id, stream);
			if (end) stream.onRemoteEnd();
			this.owner.emit("stream", created, received.headers, flags, received.raw);
			return;
		}
		stream.onHeaders(received, flags, end);
	}

	private onPushPromise(
		parent: number,
		promised: number,
		received: ReceivedHeaders,
	): void {
		const pushed = new ClientHttp2Stream(this.owner as ClientHttp2Session, true);
		const core = pushed[kCore];
		core.attach(promised);
		core.headersSent = true;
		core.localEnded = true;
		pushed.end();
		if (
			this.streams.get(parent) === undefined ||
			this.owner.listenerCount("stream") === 0
		) {
			pushed.close(CANCEL);
			return;
		}
		this.owner.emit("stream", pushed, received.headers, FLAG_END_HEADERS, received.raw);
	}

	private onPingAck(payload: Buffer): void {
		let index = this.pings.findIndex((ping) => ping.payload.equals(payload));
		if (index < 0) index = 0;
		const [ping] = this.pings.splice(index, 1);
		ping?.callback(null, performance.now() - ping.started, payload);
	}

	private onGoaway(code: number, lastStreamId: number, debug: Buffer): void {
		this.goawayCode = code;
		this.owner.emit("goaway", code, lastStreamId, debug);
		// Streams this side opened above the last one the peer processed were never
		// seen by it, so they fail as refused and can be retried elsewhere.
		const local = this.server ? 0 : 1;
		for (const [id, stream] of this.streams)
			if ((id & 1) === local && id > lastStreamId) stream.onClosed(REFUSED_STREAM);
		const waiting = this.waiting;
		this.waiting = [];
		for (const stream of waiting)
			stream.owner.destroy(
				codedError(
					"ERR_HTTP2_GOAWAY_SESSION",
					"New streams cannot be created after receiving a GOAWAY",
				),
			);
		if (code === NO_ERROR) this.close();
		else this.destroy(sessionError(code), NO_ERROR);
	}

	ping(payload: ArrayBufferView | undefined, callback: PingCallback): boolean {
		if (this.destroyed) throw invalidSession();
		if (this.pings.length >= this.maxOutstandingPings) return false;
		let bytes: Buffer;
		if (payload === undefined) {
			bytes = Buffer.alloc(8);
			bytes.writeUInt32BE(++this.pingSequence, 4);
		} else {
			bytes = Buffer.from(
				Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
			);
		}
		if (this.submit(OP_PING, 0, 0, bytes) < 0) return false;
		this.pings.push({ payload: bytes, started: performance.now(), callback });
		this.schedule();
		return true;
	}

	settings(settings: Settings, callback: SettingsCallback | undefined): void {
		if (this.destroyed) throw invalidSession();
		const entries = settingEntries(settings);
		if (this.server) {
			const push = entries.findIndex(([id]) => id === 2);
			if (push >= 0) entries.splice(push, 1);
		}
		if (this.submit(OP_SETTINGS, 0, 0, packSettings(entries)) < 0 && !this.failing)
			throw codedError(
				"ERR_HTTP2_INVALID_SETTING_VALUE",
				"Invalid HTTP/2 settings",
				RangeError,
			);
		this.settingsAcks.push({ started: performance.now(), callback });
		this.schedule();
	}

	goaway(code: number, debug?: Uint8Array): void {
		if (this.submit(OP_GOAWAY, 0, code, debug) < 0) return;
		this.goawaySent = true;
		this.schedule();
	}

	close(): void {
		if (this.closed || this.destroyed) return;
		this.closed = true;
		if (!this.goawaySent) this.goaway(NO_ERROR);
		this.maybeDestroy();
	}

	maybeDestroy(): void {
		if (
			this.closed &&
			!this.destroyed &&
			this.streams.size === 0 &&
			this.waiting.length === 0
		)
			this.destroy();
	}

	destroy(error?: Error, code?: number): void {
		if (this.destroyed) return;
		const graceful = this.closed && error === undefined;
		this.destroyed = true;
		this.closed = true;
		this.destroyCode = code ?? (error === undefined ? NO_ERROR : INTERNAL_ERROR);
		const waiting = this.waiting;
		this.waiting = [];
		const cancel =
			waiting.length === 0
				? undefined
				: codedError(
						"ERR_HTTP2_STREAM_CANCEL",
						error === undefined
							? "The pending stream has been canceled"
							: `The pending stream has been canceled (caused by: ${error.message})`,
					);
		for (const stream of waiting) stream.owner.destroy(cancel);
		for (const stream of [...this.streams.values()]) stream.owner.destroy(error);
		for (const ping of this.pings.splice(0))
			ping.callback(
				codedError("ERR_HTTP2_PING_CANCEL", "HTTP2 ping cancelled"),
				0,
				ping.payload,
			);
		this.idle.clear();
		if (this.handle !== 0) {
			if (!this.connecting && !this.socket.destroyed) {
				if (!this.goawaySent) this.submit(OP_GOAWAY, 0, this.destroyCode);
				this.flush(true);
			}
			closeHandle(this.handle);
			this.handle = 0;
		}
		const socket = this.socket;
		if (!socket.destroyed) {
			if (error !== undefined || this.connecting) socket.destroy();
			else if (graceful) {
				// As in Node, a closed session ends its side and reads until the peer ends
				// too. Closing with the peer's late frames unread makes the kernel reset the
				// connection, which can discard output the peer has not read yet. Unlike
				// Node, which waits for as long as it takes, a peer that never ends, such as
				// a server that only sent GOAWAY, holds the socket for LINGER_MS at most.
				socket.resume();
				socket.end(() => setTimeout(() => socket.destroy(), LINGER_MS).unref());
			} else socket.end(() => socket.destroy());
		}
		process.nextTick(() => {
			if (error !== undefined) this.owner.emit("error", error);
			this.owner.emit("close");
		});
	}
}

/** Base class of client and server sessions. */
class Http2Session extends EventEmitter {
	[kCore]: SessionCore;

	constructor(
		server: boolean,
		socket: net.Socket,
		options: SessionOptions,
		connecting: boolean,
	) {
		super();
		this[kCore] = new SessionCore(this, server, socket, options, connecting);
	}

	get alpnProtocol(): string | undefined {
		const socket = this[kCore].socket as tls.TLSSocket;
		return this.encrypted ? socket.alpnProtocol || undefined : "h2c";
	}

	get closed(): boolean {
		return this[kCore].closed;
	}

	get connecting(): boolean {
		return this[kCore].connecting;
	}

	get destroyed(): boolean {
		return this[kCore].destroyed;
	}

	get encrypted(): boolean {
		return this[kCore].socket instanceof tls.TLSSocket;
	}

	get localSettings(): Settings {
		return { ...this[kCore].localSettings };
	}

	get remoteSettings(): Settings {
		return { ...this[kCore].remoteSettings };
	}

	get pendingSettingsAck(): boolean {
		return this[kCore].settingsAcks.length > 0;
	}

	get socket(): net.Socket {
		return this[kCore].socket;
	}

	get type(): number {
		return this[kCore].server ? SESSION_SERVER : SESSION_CLIENT;
	}

	/** The connection's own origin; received ORIGIN frames are not parsed. */
	get originSet(): Array<string> | undefined {
		const core = this[kCore];
		if (core.destroyed || core.connecting || !this.encrypted) return undefined;
		const socket = core.socket as tls.TLSSocket & { servername?: string | false | null };
		let host = socket.servername;
		if (typeof host !== "string" || host === "")
			host =
				socket.remoteFamily === "IPv6"
					? `[${socket.remoteAddress}]`
					: (socket.remoteAddress ?? "");
		const port = socket.remotePort === undefined ? "" : `:${socket.remotePort}`;
		return [new URL(`https://${host}${port}`).origin];
	}

	get state(): Record<string, number> {
		const core = this[kCore];
		if (core.destroyed) return {};
		const localWindow = core.query(QUERY_CONNECTION_RECEIVE_WINDOW);
		return {
			effectiveLocalWindowSize: localWindow,
			effectiveRecvDataLength: 0,
			nextStreamID: 0,
			localWindowSize: localWindow,
			lastProcStreamID: core.query(QUERY_LAST_PEER_STREAM),
			remoteWindowSize: core.query(QUERY_CONNECTION_SEND_WINDOW),
			outboundQueueSize: core.query(QUERY_OUTPUT_PENDING),
			deflateDynamicTableSize: 0,
			inflateDynamicTableSize: 0,
		};
	}

	close(callback?: () => void): void {
		if (typeof callback === "function") this.once("close", callback);
		this[kCore].close();
	}

	destroy(error?: Error | number, code?: number): void {
		if (typeof error === "number") {
			code = error;
			error = undefined;
		}
		this[kCore].destroy(error, code);
	}

	goaway(code = NO_ERROR, _lastStreamID?: number, opaqueData?: ArrayBufferView): void {
		const core = this[kCore];
		if (core.destroyed) throw invalidSession();
		const debug =
			opaqueData === undefined
				? undefined
				: Buffer.from(opaqueData.buffer, opaqueData.byteOffset, opaqueData.byteLength);
		core.goaway(code, debug);
	}

	ping(payload?: ArrayBufferView | PingCallback, callback?: PingCallback): boolean {
		if (typeof payload === "function") {
			callback = payload;
			payload = undefined;
		}
		if (payload !== undefined && !ArrayBuffer.isView(payload))
			throw invalidArgType(
				"payload",
				"an instance of Buffer, TypedArray, or DataView",
				payload,
			);
		if (payload !== undefined && payload.byteLength !== 8)
			throw codedError(
				"ERR_HTTP2_PING_LENGTH",
				"HTTP2 ping payload must be 8 bytes",
				RangeError,
			);
		if (typeof callback !== "function")
			throw invalidArgType("callback", "of type function", callback);
		return this[kCore].ping(payload, callback);
	}

	ref(): void {
		this[kCore].socket.ref();
	}

	unref(): void {
		this[kCore].socket.unref();
	}

	setLocalWindowSize(windowSize: number): void {
		if (typeof windowSize !== "number" || !(windowSize >= 0 && windowSize <= 0x7fffffff))
			throw codedError(
				"ERR_OUT_OF_RANGE",
				`The value of "windowSize" is out of range. It must be >= 0 && <= 2147483647. Received ${String(windowSize)}`,
				RangeError,
			);
		const core = this[kCore];
		if (core.destroyed) throw invalidSession();
		core.submit(OP_WINDOW, 0, windowSize);
		core.schedule();
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this[kCore].idle.set(validateTimeout(milliseconds));
		if (typeof callback === "function") this.once("timeout", callback);
		return this;
	}

	settings(settings: Settings, callback?: SettingsCallback): void {
		if (callback !== undefined && typeof callback !== "function")
			throw invalidArgType("callback", "of type function", callback);
		this[kCore].settings(settings, callback);
	}
}

export interface ClientSessionRequestOptions {
	endStream?: boolean;
	exclusive?: boolean;
	parent?: number;
	weight?: number;
	waitForTrailers?: boolean;
	signal?: AbortSignal;
}

class ClientHttp2Session extends Http2Session {
	readonly authority: string;
	readonly scheme: string;

	constructor(
		socket: net.Socket,
		options: SessionOptions,
		scheme: string,
		authority: string,
		connecting: boolean,
	) {
		super(false, socket, options, connecting);
		this.authority = authority;
		this.scheme = scheme;
		Object.defineProperty(this, "authority", { enumerable: false });
		Object.defineProperty(this, "scheme", { enumerable: false });
	}

	request(
		headers?: OutgoingHeaders,
		options?: ClientSessionRequestOptions,
	): ClientHttp2Stream {
		const core = this[kCore];
		if (core.destroyed) throw invalidSession();
		if (core.closed)
			throw codedError(
				"ERR_HTTP2_GOAWAY_SESSION",
				"New streams cannot be created after receiving a GOAWAY",
			);
		const fields = copyHeaders(headers);
		const settings = { ...options };
		if (fields[":method"] === undefined) fields[":method"] = "GET";
		const method = String(fields[":method"]);
		if (method !== "CONNECT" || fields[":protocol"] !== undefined) {
			if (fields[":authority"] === undefined && fields.host === undefined)
				fields[":authority"] = this.authority;
			if (fields[":scheme"] === undefined) fields[":scheme"] = this.scheme;
			if (fields[":path"] === undefined) fields[":path"] = "/";
		} else {
			if (fields[":authority"] === undefined)
				throw codedError(
					"ERR_HTTP2_CONNECT_AUTHORITY",
					":authority header is required for CONNECT requests",
					TypeError,
				);
			if (fields[":scheme"] !== undefined)
				throw codedError(
					"ERR_HTTP2_CONNECT_SCHEME",
					"The :scheme header is forbidden for CONNECT requests",
					TypeError,
				);
			if (fields[":path"] !== undefined)
				throw codedError(
					"ERR_HTTP2_CONNECT_PATH",
					"The :path header is forbidden for CONNECT requests",
					TypeError,
				);
		}
		const list = encodeHeaders(fields, REQUEST_PSEUDO_HEADERS);
		if (settings.endStream === undefined)
			settings.endStream = method === "GET" || method === "HEAD" || method === "DELETE";
		const stream = new ClientHttp2Stream(this, false);
		const streamCore = stream[kCore];
		streamCore.requestList = list;
		streamCore.sentHeaders = fields;
		streamCore.waitForTrailers = settings.waitForTrailers === true;
		if (settings.endStream) stream.end();
		const signal = settings.signal;
		if (signal !== undefined) {
			if (signal === null || typeof signal !== "object" || !("aborted" in signal))
				throw invalidArgType("options.signal", "an instance of AbortSignal", signal);
			const abort = () =>
				stream.destroy(new AbortError(undefined, { cause: signal.reason }));
			if (signal.aborted) {
				process.nextTick(abort);
			} else {
				signal.addEventListener("abort", abort, { once: true });
				stream.once("close", () => signal.removeEventListener("abort", abort));
			}
		}
		// Like Node, a connected session submits the headers now, so the stream has its id.
		if (!core.connecting && core.waiting.length === 0 && core.query(QUERY_CAN_OPEN) === 1)
			streamCore.open();
		else core.waiting.push(streamCore);
		core.schedule();
		return stream;
	}
}

class ServerHttp2Session extends Http2Session {
	readonly server: Http2Server | Http2SecureServer | undefined;

	constructor(
		socket: net.Socket,
		options: SessionOptions,
		server?: Http2Server | Http2SecureServer,
	) {
		super(true, socket, options, false);
		this.server = server;
		Object.defineProperty(this, "server", { enumerable: false });
	}

	/** ALTSVC frames are advisory and a peer may ignore them, so none is sent. */
	altsvc(alt: string, originOrStream: unknown): void {
		if (typeof alt !== "string") throw invalidArgType("alt", "of type string", alt);
		if (this.destroyed) throw invalidSession();
		void originOrStream;
	}

	/** ORIGIN frames are advisory and a peer may ignore them, so none is sent. */
	origin(...origins: Array<unknown>): void {
		if (this.destroyed) throw invalidSession();
		void origins;
	}
}

interface QueuedWrite {
	chunk: Buffer;
	offset: number;
	callback: (error?: Error | null) => void;
}

/** The per-stream state behind an `Http2Stream`. */
class StreamCore {
	id: number | undefined = undefined;
	readonly queue: Array<QueuedWrite> = [];
	queuedBytes = 0;
	/** The `_final` callback, once the writable side ends. */
	ending: ((error?: Error | null) => void) | undefined = undefined;
	localEnded = false;
	remoteEnded = false;
	closed = false;
	/** Closed with NO_ERROR while ending: queued DATA still goes out before the reset. */
	draining = false;
	aborted = false;
	rstCode = NO_ERROR;
	headersSent = false;
	responded = false;
	headRequest = false;
	waitForTrailers = false;
	wantTrailers = false;
	trailersSent = false;
	didRead = false;
	/** Receive credit held back until the reader drains its buffer. */
	credit = 0;
	requestList: Buffer | undefined = undefined;
	sentHeaders: OutgoingHeaders | undefined = undefined;
	sentInfoHeaders: Array<OutgoingHeaders> = [];
	sentTrailers: OutgoingHeaders | undefined = undefined;
	readonly idle: Idle;
	readonly owner: Http2Stream;
	readonly session: SessionCore;
	readonly pushed: boolean;

	constructor(owner: Http2Stream, session: SessionCore, pushed: boolean) {
		this.owner = owner;
		this.session = session;
		this.pushed = pushed;
		this.idle = new Idle(() => {
			if (!owner.destroyed) owner.emit("timeout");
		});
	}

	/** Submits a waiting client request now that the session can open a stream. */
	open(): void {
		const end =
			this.owner.writableEnded && this.queue.length === 0 && !this.waitForTrailers;
		const id = this.session.submit(OP_REQUEST, 0, end ? 1 : 0, this.requestList);
		this.requestList = undefined;
		if (id < 0) {
			this.owner.destroy(
				codedError(
					"ERR_HTTP2_OUT_OF_STREAMS",
					"No stream ID is available because maximum stream ID has been reached",
				),
			);
			return;
		}
		this.attach(id);
		this.headersSent = true;
		if (end) this.endedLocally();
		process.nextTick(() => {
			if (!this.owner.destroyed) this.owner.emit("ready");
		});
	}

	attach(id: number): void {
		this.id = id;
		this.session.streams.set(id, this);
		if (this.queue.length > 0 || this.ending !== undefined)
			this.session.sending.add(this);
	}

	endedLocally(): void {
		this.localEnded = true;
		const ending = this.ending;
		this.ending = undefined;
		ending?.();
	}

	write(chunk: Buffer, callback: (error?: Error | null) => void): void {
		this.queue.push({ chunk, offset: 0, callback });
		this.queuedBytes += chunk.length;
		this.idle.touch();
		if (this.id !== undefined) {
			this.session.sending.add(this);
			this.session.schedule();
		}
	}

	final(callback: (error?: Error | null) => void): void {
		if (this.localEnded || (this.closed && !this.draining)) {
			callback();
			return;
		}
		this.ending = callback;
		if (this.id !== undefined) {
			this.session.sending.add(this);
			this.session.schedule();
		}
	}

	/** Frames as much queued DATA as flow control and the socket allow. */
	send(): void {
		const session = this.session;
		const id = this.id;
		if (id === undefined) return;
		while (this.queue.length > 0) {
			if (session.isCongested) return;
			const entry = this.queue[0]!;
			const length = entry.chunk.length;
			const sent = session.submit(
				OP_DATA,
				id,
				Math.min(entry.offset, length),
				entry.chunk,
			);
			if (sent < 0) {
				this.dropQueue();
				break;
			}
			entry.offset += sent;
			this.queuedBytes -= sent;
			if (entry.offset >= length) {
				this.queue.shift();
				entry.callback();
			} else if (sent === 0) {
				return;
			}
			session.framed(sent);
		}
		if (this.ending !== undefined) this.finishWritable();
		if (this.queue.length === 0 && this.ending === undefined)
			session.sending.delete(this);
	}

	private finishWritable(): void {
		const ending = this.ending!;
		this.ending = undefined;
		if (this.waitForTrailers) {
			this.wantTrailers = true;
			this.owner.emit("wantTrailers");
			ending();
			return;
		}
		if (!this.localEnded && (!this.closed || this.draining) && this.id !== undefined)
			this.session.submit(OP_DATA, this.id, -1);
		this.localEnded = true;
		ending();
	}

	/** Completes queued writes whose stream can no longer send. */
	dropQueue(): void {
		for (const entry of this.queue.splice(0)) entry.callback();
		this.queuedBytes = 0;
		this.session.sending.delete(this);
	}

	sendTrailers(headers: OutgoingHeaders): void {
		const list = encodeHeaders(headers, NO_PSEUDO_HEADERS);
		this.trailersSent = true;
		this.sentTrailers = headers;
		this.wantTrailers = false;
		if (this.id === undefined || this.closed) return;
		// Node sends an empty DATA frame instead of an empty trailer block, which some
		// clients mishandle.
		if (Object.keys(headers).length === 0) this.session.submit(OP_DATA, this.id, -1);
		else this.session.submit(OP_HEADERS, this.id, 1, list);
		this.localEnded = true;
		this.session.schedule();
	}

	onHeaders(received: ReceivedHeaders, flags: number, end: boolean): void {
		this.idle.touch();
		const owner = this.owner;
		if (this.session.server || this.responded) {
			owner.emit("trailers", received.headers, flags, received.raw);
		} else {
			const status = received.headers[":status"];
			if (!end && typeof status === "number" && status >= 100 && status < 200) {
				owner.emit("headers", received.headers, flags, received.raw);
			} else {
				this.responded = true;
				owner.emit(
					this.pushed ? "push" : "response",
					received.headers,
					flags,
					received.raw,
				);
			}
		}
		if (end) this.onRemoteEnd();
	}

	onData(bytes: Buffer, end: boolean): void {
		const owner = this.owner;
		if (owner.destroyed || this.remoteEnded) {
			this.session.submit(OP_CONSUME, this.id!, bytes.length);
		} else if (bytes.length > 0) {
			this.idle.touch();
			if (owner.push(bytes)) this.session.submit(OP_CONSUME, this.id!, bytes.length);
			else this.credit += bytes.length;
		}
		if (end) this.onRemoteEnd();
	}

	returnCredit(): void {
		this.didRead = true;
		if (this.credit === 0 || this.id === undefined) return;
		this.session.submit(OP_CONSUME, this.id, this.credit);
		this.credit = 0;
		this.session.schedule();
	}

	onRemoteEnd(): void {
		if (this.remoteEnded) return;
		this.remoteEnded = true;
		this.owner.push(null);
	}

	/** Sends RST_STREAM; the stream closes once the session wrote it. */
	reset(code: number): void {
		this.draining = false;
		if (this.id !== undefined) this.session.submit(OP_RESET, this.id, code);
		this.session.resetting.add(this);
		this.session.schedule();
	}

	/** Marks the stream closed with `code`; the writable side ends with it. */
	markClosed(code: number, endWritable: boolean): void {
		this.closed = true;
		this.rstCode = code;
		this.idle.clear();
		if (!this.owner.writableEnded) {
			if (!this.aborted) {
				this.aborted = true;
				this.owner.emit("aborted");
			}
			if (endWritable) this.owner.end();
		}
	}

	detach(): void {
		if (this.id !== undefined) {
			if (this.credit > 0) this.session.submit(OP_CONSUME, this.id, this.credit);
			this.credit = 0;
			if (this.session.streams.get(this.id) === this)
				this.session.streams.delete(this.id);
		}
		const waiting = this.session.waiting.indexOf(this);
		if (waiting >= 0) this.session.waiting.splice(waiting, 1);
		this.session.sending.delete(this);
	}

	/** The session finished the stream, normally or by a reset with `code`. */
	onClosed(code: number): void {
		const owner = this.owner;
		if (owner.destroyed) return;
		if (!this.closed) this.markClosed(code, true);
		this.dropQueue();
		this.detach();
		this.session.schedule();
		if (!owner.readable || code !== NO_ERROR) {
			owner.destroy();
			return;
		}
		// Destroy once the reader consumed everything; a server drops a body nobody reads.
		owner.once("end", () => owner.destroy());
		this.onRemoteEnd();
		if (this.session.server && !this.didRead && owner.readableFlowing === null)
			owner.resume();
		else owner.read(0);
	}
}

/** A bidirectional HTTP/2 stream: the readable side is the peer's body. */
class Http2Stream extends Duplex {
	[kCore]: StreamCore;

	constructor(session: Http2Session, pushed: boolean) {
		super({ allowHalfOpen: true, autoDestroy: false });
		this[kCore] = new StreamCore(this, session[kCore], pushed);
	}

	get aborted(): boolean {
		return this[kCore].aborted;
	}

	get bufferSize(): number {
		return this[kCore].queuedBytes + this.writableLength;
	}

	get endAfterHeaders(): boolean {
		return this[kCore].remoteEnded && !this[kCore].didRead && this.readableLength === 0;
	}

	get id(): number | undefined {
		return this[kCore].id;
	}

	get pending(): boolean {
		return this[kCore].id === undefined;
	}

	get rstCode(): number {
		return this[kCore].rstCode;
	}

	get sentHeaders(): OutgoingHeaders | undefined {
		return this[kCore].sentHeaders;
	}

	get sentInfoHeaders(): Array<OutgoingHeaders> {
		return this[kCore].sentInfoHeaders;
	}

	get sentTrailers(): OutgoingHeaders | undefined {
		return this[kCore].sentTrailers;
	}

	get session(): Http2Session | undefined {
		return this.destroyed ? undefined : this[kCore].session.owner;
	}

	get state(): Record<string, number> {
		const core = this[kCore];
		if (core.id === undefined || this.destroyed) return {};
		return {
			localWindowSize: core.session.query(QUERY_SEND_WINDOW, core.id),
			state: core.closed
				? 7
				: core.localEnded
					? core.remoteEnded
						? 7
						: 5
					: core.remoteEnded
						? 6
						: 2,
			localClose: core.localEnded ? 1 : 0,
			remoteClose: core.remoteEnded ? 1 : 0,
			sumDependencyWeight: 0,
			weight: 16,
		};
	}

	close(code = NO_ERROR, callback?: () => void): void {
		if (typeof code !== "number" || !(code >= 0 && code <= 0xffffffff))
			throw codedError(
				"ERR_OUT_OF_RANGE",
				`The value of "code" is out of range. It must be >= 0 && <= 4294967295. Received ${String(code)}`,
				RangeError,
			);
		if (callback !== undefined && typeof callback !== "function")
			throw invalidArgType("callback", "of type function", callback);
		if (typeof callback === "function") this.once("close", callback);
		const core = this[kCore];
		if (core.closed || this.destroyed) return;
		const ending = this.writableEnded;
		core.markClosed(code, true);
		// Like Node, a stream that is already ending finishes its writes before a
		// NO_ERROR reset.
		if (ending && !this.writableFinished && code === NO_ERROR) {
			core.draining = true;
			this.once("finish", () => core.reset(code));
		} else {
			core.reset(code);
		}
	}

	priority(): void {}

	sendTrailers(headers: OutgoingHeaders): void {
		const core = this[kCore];
		if (this.destroyed || core.closed) throw invalidStream();
		if (core.trailersSent)
			throw codedError(
				"ERR_HTTP2_TRAILERS_ALREADY_SENT",
				"Trailing headers have already been sent",
			);
		if (!core.wantTrailers)
			throw codedError(
				"ERR_HTTP2_TRAILERS_NOT_READY",
				"Trailing headers cannot be sent until after the wantTrailers event is emitted",
			);
		core.sendTrailers(copyHeaders(headers));
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this[kCore].idle.set(validateTimeout(milliseconds));
		if (typeof callback === "function") this.once("timeout", callback);
		return this;
	}

	override _read(): void {
		this[kCore].returnCredit();
	}

	override _write(
		chunk: Buffer,
		_encoding: BufferEncoding,
		callback: (error?: Error | null) => void,
	): void {
		const core = this[kCore];
		if (core.closed && !core.draining) {
			callback();
			return;
		}
		this.beforeWrite();
		core.write(chunk, callback);
	}

	override _final(callback: (error?: Error | null) => void): void {
		const core = this[kCore];
		if (!core.closed && !core.headersSent) this.beforeEnd();
		core.final(callback);
	}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		const core = this[kCore];
		const session = core.session;
		const sessionCode = session.goawayCode || session.destroyCode;
		let code = core.closed ? core.rstCode : sessionCode;
		const failed = error !== null && error !== undefined;
		if (failed) code = sessionCode || (isAbortError(error) ? CANCEL : INTERNAL_ERROR);
		if (!core.closed) {
			core.markClosed(code, false);
			if (core.id !== undefined && !session.destroyed) {
				session.submit(OP_RESET, core.id, code);
				session.schedule();
			}
		}
		this.push(null);
		core.dropQueue();
		core.detach();
		session.maybeDestroy();
		if (!failed && code !== NO_ERROR && code !== CANCEL) error = streamError(code);
		callback(error);
	}

	/** Server streams send the default response head before their first DATA. */
	protected beforeWrite(): void {}

	protected beforeEnd(): void {}
}

// Node's `closed` reports whether the HTTP/2 stream closed, before the Duplex is
// destroyed. Duplex declares it as a field, which a class accessor cannot override.
Object.defineProperty(Http2Stream.prototype, "closed", {
	configurable: true,
	get(this: Http2Stream): boolean {
		return this[kCore].closed;
	},
});

class ClientHttp2Stream extends Http2Stream {
	constructor(session: ClientHttp2Session, pushed: boolean) {
		super(session, pushed);
		this.on("headers", (headers: IncomingHeaders) => {
			if (headers[":status"] === 100) this.emit("continue");
		});
	}
}

export interface ServerStreamResponseOptions {
	endStream?: boolean;
	waitForTrailers?: boolean;
	sendDate?: boolean;
}

export interface ServerStreamFileResponseOptions extends ServerStreamResponseOptions {
	statCheck?: (
		stats: fs.Stats,
		headers: OutgoingHeaders,
		options: { offset: number; length: number },
	) => unknown;
	onError?: (error: Error) => void;
	offset?: number;
	length?: number;
}

class ServerHttp2Stream extends Http2Stream {
	private readonly requestHeaders: IncomingHeaders;

	constructor(
		session: ServerHttp2Session,
		id: number | undefined,
		requestHeaders: IncomingHeaders,
		pushed = false,
	) {
		super(session, pushed);
		this.requestHeaders = requestHeaders;
		Object.defineProperty(this, "requestHeaders", { enumerable: false });
		const core = this[kCore];
		core.headRequest = requestHeaders[":method"] === "HEAD";
		if (id !== undefined) core.attach(id);
	}

	get headersSent(): boolean {
		return this[kCore].headersSent;
	}

	get headRequest(): boolean {
		return this[kCore].headRequest;
	}

	get pushAllowed(): boolean {
		const core = this[kCore];
		return (
			!this.destroyed && !core.pushed && core.session.remoteSettings.enablePush !== false
		);
	}

	additionalHeaders(headers: OutgoingHeaders): void {
		const core = this[kCore];
		if (this.destroyed || core.closed) throw invalidStream();
		if (core.headersSent)
			throw codedError(
				"ERR_HTTP2_HEADERS_AFTER_RESPOND",
				"Cannot specify additional headers after response initiated",
			);
		const fields = copyHeaders(headers);
		const status = Number(fields[":status"]);
		if (!(status >= 100 && status < 200))
			throw codedError(
				"ERR_HTTP2_INVALID_INFO_STATUS",
				`Invalid informational status code: ${String(fields[":status"])}`,
				RangeError,
			);
		if (status === 101)
			throw codedError(
				"ERR_HTTP2_STATUS_101",
				"HTTP status code 101 (Switching Protocols) is forbidden in HTTP/2",
			);
		core.session.submit(
			OP_HEADERS,
			core.id!,
			0,
			encodeHeaders(fields, RESPONSE_PSEUDO_HEADERS),
		);
		core.sentInfoHeaders.push(fields);
		core.session.schedule();
	}

	respond(headers?: OutgoingHeaders, options?: ServerStreamResponseOptions): void {
		const core = this[kCore];
		if (this.destroyed || core.closed) throw invalidStream();
		if (core.headersSent)
			throw codedError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
		const fields = copyHeaders(headers);
		const settings = { ...options };
		if (fields[":status"] === undefined) fields[":status"] = 200;
		const status = Number(fields[":status"]) | 0;
		fields[":status"] = status;
		if (status === 101)
			throw codedError(
				"ERR_HTTP2_STATUS_101",
				"HTTP status code 101 (Switching Protocols) is forbidden in HTTP/2",
			);
		if (status < 200 || status > 599)
			throw codedError(
				"ERR_HTTP2_STATUS_INVALID",
				`Invalid status code: ${status}`,
				RangeError,
			);
		if (
			settings.sendDate !== false &&
			fields.date === undefined &&
			fields.Date === undefined
		)
			fields.date = utcDate();
		let endStream = settings.endStream === true;
		if (status === 204 || status === 205 || status === 304 || core.headRequest)
			endStream = true;
		if (
			!endStream &&
			this.writableEnded &&
			core.queue.length === 0 &&
			this.writableLength === 0
		)
			endStream = true;
		core.waitForTrailers = settings.waitForTrailers === true;
		const list = encodeHeaders(fields, RESPONSE_PSEUDO_HEADERS);
		const finishInHeaders = endStream && !core.waitForTrailers;
		if (
			core.session.submit(OP_HEADERS, core.id!, finishInHeaders ? 1 : 0, list) < 0 &&
			!core.session.failing
		)
			throw invalidStream();
		core.headersSent = true;
		core.sentHeaders = fields;
		if (finishInHeaders) core.endedLocally();
		if (endStream) {
			core.dropQueue();
			if (!this.writableEnded) this.end();
		}
		core.session.schedule();
	}

	respondWithFD(
		fd: number | fs.promises.FileHandle,
		headers?: OutgoingHeaders,
		options?: ServerStreamFileResponseOptions,
	): void {
		const descriptor = typeof fd === "number" ? fd : fd.fd;
		if (!Number.isInteger(descriptor) || descriptor < 0)
			throw invalidArgType("fd", "of type number", fd);
		this.checkCanRespond();
		this.respondWithDescriptor(descriptor, copyHeaders(headers), { ...options }, false);
	}

	respondWithFile(
		path: string | URL | Buffer,
		headers?: OutgoingHeaders,
		options?: ServerStreamFileResponseOptions,
	): void {
		this.checkCanRespond();
		const fields = copyHeaders(headers);
		const settings = { ...options };
		fs.open(path, "r", (error, fd) => {
			if (error !== null) {
				this.fileFailed(error, settings);
				return;
			}
			this.respondWithDescriptor(fd, fields, settings, true);
		});
	}

	pushStream(
		headers: OutgoingHeaders,
		options?: Record<string, unknown> | PushCallback,
		callback?: PushCallback,
	): void {
		if (typeof options === "function") {
			callback = options;
			options = undefined;
		}
		if (typeof callback !== "function")
			throw invalidArgType("callback", "of type function", callback);
		const core = this[kCore];
		if (this.destroyed || core.closed) throw invalidStream();
		if (core.pushed)
			throw codedError(
				"ERR_HTTP2_NESTED_PUSH",
				"A push stream cannot initiate another push stream.",
			);
		if (core.session.remoteSettings.enablePush === false)
			throw codedError(
				"ERR_HTTP2_PUSH_DISABLED",
				"HTTP/2 client has disabled push streams",
			);
		const fields = copyHeaders(headers);
		if (fields[":method"] === undefined) fields[":method"] = "GET";
		if (fields[":authority"] === undefined)
			fields[":authority"] =
				this.requestHeaders[":authority"] ?? this.requestHeaders.host;
		if (fields[":scheme"] === undefined)
			fields[":scheme"] = this.requestHeaders[":scheme"] ?? "https";
		if (fields[":path"] === undefined) fields[":path"] = "/";
		const list = encodeHeaders(fields, REQUEST_PSEUDO_HEADERS);
		const promised = core.session.submit(OP_PUSH, core.id!, 0, list);
		const done = callback;
		if (promised < 0) {
			process.nextTick(() =>
				done(
					codedError(
						"ERR_HTTP2_OUT_OF_STREAMS",
						"No stream ID is available because maximum stream ID has been reached",
					),
				),
			);
			return;
		}
		const session = core.session.owner as ServerHttp2Session;
		const pushed = new ServerHttp2Stream(
			session,
			promised,
			fields as IncomingHeaders,
			true,
		);
		pushed[kCore].onRemoteEnd();
		core.session.schedule();
		process.nextTick(() => done(null, pushed, fields, 0));
	}

	protected override beforeWrite(): void {
		if (!this[kCore].headersSent) this.respond();
	}

	protected override beforeEnd(): void {
		this.respond(undefined, { endStream: this[kCore].queue.length === 0 });
	}

	private checkCanRespond(): void {
		const core = this[kCore];
		if (this.destroyed || core.closed) throw invalidStream();
		if (core.headersSent)
			throw codedError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
	}

	private fileFailed(error: Error, options: ServerStreamFileResponseOptions): void {
		if (typeof options.onError === "function") options.onError(error);
		else this.destroy(error);
	}

	private respondWithDescriptor(
		fd: number,
		headers: OutgoingHeaders,
		options: ServerStreamFileResponseOptions,
		owned: boolean,
	): void {
		const release = () => {
			if (owned) fs.close(fd, () => {});
		};
		fs.fstat(fd, (error, stats) => {
			if (error !== null || this.destroyed || this[kCore].closed) {
				release();
				if (error !== null) this.fileFailed(error, options);
				return;
			}
			if (!stats.isFile()) {
				release();
				this.fileFailed(
					stats.isDirectory()
						? codedError("ERR_HTTP2_SEND_FILE", "Directories cannot be sent")
						: codedError(
								"ERR_HTTP2_SEND_FILE_NOSEEK",
								"Offset or length can only be specified for regular files",
							),
					options,
				);
				return;
			}
			const offset = options.offset ?? 0;
			const length = Math.max(
				0,
				Math.min(options.length ?? stats.size - offset, stats.size - offset),
			);
			if (
				typeof options.statCheck === "function" &&
				options.statCheck(stats, headers, { offset, length }) === false
			) {
				release();
				return;
			}
			headers["content-length"] = length;
			this.respond(headers, {
				endStream: length === 0,
				waitForTrailers: options.waitForTrailers,
				sendDate: options.sendDate,
			});
			if (length === 0 || this.writableEnded) {
				release();
				return;
			}
			const file = fs.createReadStream("", {
				fd,
				start: offset,
				end: offset + length - 1,
				autoClose: owned,
			});
			file.on("error", (failure) => this.destroy(failure));
			file.pipe(this);
		});
	}
}

type PushCallback = (
	error: Error | null,
	stream?: ServerHttp2Stream,
	headers?: OutgoingHeaders,
	flags?: number,
) => void;

export interface ConnectOptions extends SessionOptions, tls.ConnectionOptions {
	protocol?: "http:" | "https:";
	createConnection?: (
		authority: Exclude<Authority, string>,
		options: ConnectOptions,
	) => net.Socket;
}

type Authority =
	| string
	| URL
	| {
			protocol?: string;
			hostname?: string;
			host?: string;
			port?: string | number | null;
	  };

export function connect(
	authority: Authority,
	options?: ConnectOptions | ((session: ClientHttp2Session, socket: net.Socket) => void),
	listener?: (session: ClientHttp2Session, socket: net.Socket) => void,
): ClientHttp2Session {
	if (typeof options === "function") {
		listener = options;
		options = undefined;
	}
	const settings: ConnectOptions = { ...options };
	const target = typeof authority === "string" ? new URL(authority) : authority;
	const protocol = target.protocol || settings.protocol || "https:";
	const port =
		target.port !== undefined && target.port !== null && target.port !== ""
			? Number(target.port)
			: protocol === "http:"
				? 80
				: 443;
	let host = target.hostname || target.host || "localhost";
	if (host.startsWith("[")) host = host.slice(1, -1);
	let socket: net.Socket;
	let connecting = true;
	if (typeof settings.createConnection === "function") {
		socket = settings.createConnection(target, settings);
		connecting =
			socket.connecting ||
			(socket as { secureConnecting?: boolean }).secureConnecting === true;
	} else if (protocol === "http:") {
		socket = net.connect({ ...settings, port, host } as net.NetConnectOpts);
	} else if (protocol === "https:") {
		const servername = settings.servername ?? (net.isIP(host) === 0 ? host : undefined);
		socket = tls.connect({ ...settings, port, host, servername, ALPNProtocols: ["h2"] });
	} else {
		throw codedError(
			"ERR_HTTP2_UNSUPPORTED_PROTOCOL",
			`protocol "${protocol}" is unsupported.`,
		);
	}
	const session = new ClientHttp2Session(
		socket,
		settings,
		protocol.slice(0, -1),
		`${settings.servername ?? host}:${port}`,
		connecting,
	);
	if (typeof listener === "function") session.once("connect", listener);
	if (connecting) {
		const encrypted = socket instanceof tls.TLSSocket;
		socket.once(encrypted ? "secureConnect" : "connect", () => {
			const negotiated = encrypted ? (socket as tls.TLSSocket).alpnProtocol : "h2";
			if (negotiated !== false && negotiated !== "h2" && negotiated !== undefined) {
				session.destroy(
					codedError(
						"ERR_HTTP2_ERROR",
						`The server does not speak HTTP/2 (it negotiated ${String(negotiated)})`,
					),
				);
				return;
			}
			session[kCore].connected();
		});
	} else {
		process.nextTick(() => session[kCore].connected());
	}
	return session;
}

export interface ServerOptions extends SessionOptions {
	allowHTTP1?: boolean;
	Http1IncomingMessage?: unknown;
	Http1ServerResponse?: unknown;
	Http2ServerRequest?: typeof Http2ServerRequest;
	Http2ServerResponse?: typeof Http2ServerResponse;
	unknownProtocolTimeout?: number;
}

type RequestListener = (
	request: Http2ServerRequest,
	response: Http2ServerResponse,
) => void;

/** A server checks these as Node's validateUint32 does. */
function validateLimitOption(
	options: ServerOptions,
	name:
		| "maxSessionInvalidFrames"
		| "maxSessionRejectedStreams"
		| "unknownProtocolTimeout",
): void {
	const value: unknown = options[name];
	if (value === undefined) return;
	if (typeof value !== "number") {
		const received =
			typeof value === "string" ? `type string ('${value}')` : `type ${typeof value}`;
		throw codedError(
			"ERR_INVALID_ARG_TYPE",
			`The "options.${name}" property must be of type number. Received ${received}`,
			TypeError,
		);
	}
	const expected = !Number.isInteger(value)
		? "an integer"
		: value < 0 || value > 0xffffffff
			? ">= 0 && <= 4294967295"
			: undefined;
	if (expected !== undefined)
		throw codedError(
			"ERR_OUT_OF_RANGE",
			`The value of "options.${name}" is out of range. It must be ${expected}. Received ${value}`,
			RangeError,
		);
}

/** Session bookkeeping shared by the cleartext and the TLS server. */
class ServerState {
	readonly sessions = new Set<ServerHttp2Session>();
	readonly http1 = new Set<Http1Connection>();
	readonly server: Http2Server | Http2SecureServer;
	readonly options: ServerOptions;
	timeout = 0;
	settings: Settings | undefined;

	constructor(server: Http2Server | Http2SecureServer, options: ServerOptions) {
		validateLimitOption(options, "maxSessionInvalidFrames");
		validateLimitOption(options, "maxSessionRejectedStreams");
		validateLimitOption(options, "unknownProtocolTimeout");
		this.server = server;
		this.options = options;
		this.settings = options.settings;
	}

	accept(socket: net.Socket): ServerHttp2Session {
		const server = this.server;
		const session = new ServerHttp2Session(
			socket,
			{ ...this.options, settings: this.settings },
			server,
		);
		this.sessions.add(session);
		session.on("close", () => this.sessions.delete(session));
		session.on("error", (error: Error) => {
			server.emit("sessionError", error, session);
		});
		session.on(
			"stream",
			(
				stream: ServerHttp2Stream,
				headers: IncomingHeaders,
				flags: number,
				raw: Array<string>,
			) => {
				server.emit("stream", stream, headers, flags, raw);
				if (
					server.listenerCount("request") > 0 ||
					server.listenerCount("checkContinue") > 0
				)
					this.dispatchRequest(stream, headers, raw);
			},
		);
		session.on("timeout", () => {
			if (!server.emit("timeout", session)) session.destroy();
		});
		if (this.timeout > 0) session.setTimeout(this.timeout);
		server.emit("session", session);
		session[kCore].connected();
		return session;
	}

	private dispatchRequest(
		stream: ServerHttp2Stream,
		headers: IncomingHeaders,
		raw: Array<string>,
	): void {
		const server = this.server;
		const Request = this.options.Http2ServerRequest ?? Http2ServerRequest;
		const Response = this.options.Http2ServerResponse ?? Http2ServerResponse;
		const request = new Request(stream, headers, undefined, raw);
		const response = new Response(stream);
		response.req = request;
		if (String(headers.expect ?? "").toLowerCase() === "100-continue") {
			if (server.listenerCount("checkContinue") > 0) {
				server.emit("checkContinue", request, response);
				return;
			}
			response.writeContinue();
		}
		server.emit("request", request, response);
	}

	close(): void {
		for (const session of this.sessions) session.close();
		for (const connection of this.http1) {
			connection.closing = true;
			if (connection.idle) connection.socket.end();
		}
	}
}

const kServer = Symbol("kServer");

class Http2Server extends net.Server {
	[kServer]: ServerState;

	constructor(options?: ServerOptions | RequestListener, handler?: RequestListener) {
		if (typeof options === "function") {
			handler = options;
			options = undefined;
		}
		const settings: ServerOptions = { ...options };
		super(settings as net.ServerOpts);
		this[kServer] = new ServerState(this, settings);
		this.on("connection", (socket: net.Socket) => this[kServer].accept(socket));
		if (typeof handler === "function") this.on("request", handler);
	}

	get timeout(): number {
		return this[kServer].timeout;
	}

	set timeout(milliseconds: number) {
		this[kServer].timeout = milliseconds;
	}

	override close(callback?: (error?: Error) => void): this {
		this[kServer].close();
		return super.close(callback);
	}

	setTimeout(milliseconds = 0, callback?: () => void): this {
		this[kServer].timeout = validateTimeout(milliseconds);
		if (typeof callback === "function") this.on("timeout", callback);
		return this;
	}

	updateSettings(settings: Settings): void {
		settingEntries(settings);
		const state = this[kServer];
		state.settings = { ...state.settings, ...settings };
	}
}

class Http2SecureServer extends tls.Server {
	[kServer]: ServerState;

	constructor(options?: ServerOptions & tls.TlsOptions, handler?: RequestListener) {
		const settings: ServerOptions & tls.TlsOptions = { ...options };
		const protocols = ["h2"];
		if (settings.allowHTTP1 === true) protocols.push("http/1.1");
		super({ ...settings, ALPNProtocols: protocols });
		this[kServer] = new ServerState(this, settings);
		this.on("secureConnection", (socket: tls.TLSSocket) =>
			this.onSecureConnection(socket),
		);
		if (typeof handler === "function") this.on("request", handler);
	}

	get timeout(): number {
		return this[kServer].timeout;
	}

	set timeout(milliseconds: number) {
		this[kServer].timeout = milliseconds;
	}

	override close(callback?: (error?: Error) => void): this {
		this[kServer].close();
		return super.close(callback);
	}

	setTimeout(milliseconds = 0, callback?: () => void): this {
		this[kServer].timeout = validateTimeout(milliseconds);
		if (typeof callback === "function") this.on("timeout", callback);
		return this;
	}

	updateSettings(settings: Settings): void {
		settingEntries(settings);
		const state = this[kServer];
		state.settings = { ...state.settings, ...settings };
	}

	private onSecureConnection(socket: tls.TLSSocket): void {
		const state = this[kServer];
		if (socket.alpnProtocol === "h2") {
			state.accept(socket);
			return;
		}
		if (state.options.allowHTTP1 === true) {
			state.http1.add(new Http1Connection(socket, this));
			return;
		}
		if (this.emit("unknownProtocol", socket)) return;
		const timer = setTimeout(
			() => socket.destroy(),
			state.options.unknownProtocolTimeout ?? 10_000,
		);
		timer.unref();
		socket.once("close", () => clearTimeout(timer));
		socket.end(
			"HTTP/1.0 403 Forbidden\r\n" +
				"Content-Type: text/plain\r\n\r\n" +
				"Missing ALPN Protocol, expected `h2` to be available.\n" +
				"If this is a HTTP request: The server was not configured with the `allowHTTP1` option or a listener for the `unknownProtocol` event.\n",
		);
	}
}

export function createServer(
	options?: ServerOptions | RequestListener,
	handler?: RequestListener,
): Http2Server {
	return new Http2Server(options, handler);
}

export function createSecureServer(
	options?: (ServerOptions & tls.TlsOptions) | RequestListener,
	handler?: RequestListener,
): Http2SecureServer {
	if (typeof options === "function") return new Http2SecureServer(undefined, options);
	return new Http2SecureServer(options, handler);
}

/** Runs the server side of HTTP/2 on a socket that is already connected. */
export function performServerHandshake(
	socket: net.Socket,
	options: ServerOptions = {},
): ServerHttp2Session {
	if (!(socket instanceof net.Socket))
		throw invalidArgType("socket", "an instance of net.Socket", socket);
	const session = new ServerHttp2Session(socket, { ...options });
	process.nextTick(() => session[kCore].connected());
	return session;
}

const kStream = Symbol("kStream");

/** The `request` event's request: the stream's body and request head, as in `node:http`. */
export class Http2ServerRequest extends Readable {
	[kStream]: ServerHttp2Stream;
	readonly headers: IncomingHeaders;
	readonly rawHeaders: Array<string>;
	trailers: IncomingHeaders = Object.create(null) as IncomingHeaders;
	rawTrailers: Array<string> = [];
	aborted = false;
	complete = false;

	constructor(
		stream: ServerHttp2Stream,
		headers: IncomingHeaders,
		options?: Record<string, unknown>,
		rawHeaders?: Array<string>,
	) {
		super({ autoDestroy: false, ...options });
		this[kStream] = stream;
		this.headers = headers;
		this.rawHeaders = rawHeaders ?? [];
		stream.on("data", (chunk: Buffer) => {
			if (!this.push(chunk)) stream.pause();
		});
		stream.on("end", () => {
			this.complete = true;
			this.push(null);
		});
		stream.on(
			"trailers",
			(trailers: IncomingHeaders, _flags: number, raw: Array<string>) => {
				this.trailers = trailers;
				this.rawTrailers = raw;
			},
		);
		stream.on("aborted", () => {
			if (this.complete) return;
			this.aborted = true;
			this.emit("aborted");
		});
		stream.on("error", () => {});
		stream.on("close", () => {
			this.complete = true;
			if (!this.readableEnded) this.push(null);
			this.emit("close");
		});
		stream.pause();
	}

	get stream(): ServerHttp2Stream {
		return this[kStream];
	}

	get method(): string {
		return String(this.headers[":method"]);
	}

	set method(method: string) {
		this.headers[":method"] = method;
	}

	get url(): string {
		return String(this.headers[":path"]);
	}

	set url(url: string) {
		this.headers[":path"] = url;
	}

	get authority(): string | undefined {
		const authority = this.headers[":authority"] ?? this.headers.host;
		return authority === undefined ? undefined : String(authority);
	}

	get scheme(): string | undefined {
		const scheme = this.headers[":scheme"];
		return scheme === undefined ? undefined : String(scheme);
	}

	get httpVersion(): string {
		return "2.0";
	}

	get httpVersionMajor(): number {
		return 2;
	}

	get httpVersionMinor(): number {
		return 0;
	}

	get socket(): net.Socket {
		return this[kStream][kCore].session.socket;
	}

	get connection(): net.Socket {
		return this.socket;
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this[kStream].setTimeout(milliseconds, callback);
		return this;
	}

	override _read(): void {
		this[kStream].resume();
	}
}

type ResponseHeaderValue = string | number | ReadonlyArray<string>;

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const INVALID_FIELD_VALUE = /[^\t\x20-\x7e\x80-\xff]/;

function validateHeaderName(name: string): string {
	if (typeof name !== "string" || !HTTP_TOKEN.test(name))
		throw codedError(
			"ERR_INVALID_HTTP_TOKEN",
			`Header name must be a valid HTTP token ["${String(name)}"]`,
			TypeError,
		);
	return name.toLowerCase();
}

function validateHeaderValue(
	name: string,
	value: ResponseHeaderValue,
): ResponseHeaderValue {
	if (value === undefined)
		throw codedError(
			"ERR_HTTP_INVALID_HEADER_VALUE",
			`Invalid value "undefined" for header "${name}"`,
			TypeError,
		);
	for (const item of Array.isArray(value) ? value : [value])
		if (INVALID_FIELD_VALUE.test(String(item)))
			throw codedError(
				"ERR_INVALID_CHAR",
				`Invalid character in header content ["${name}"]`,
				TypeError,
			);
	return value;
}

/** Header bookkeeping shared by the HTTP/2 and HTTP/1 compatibility responses. */
class CompatResponse extends Stream {
	statusCode = 200;
	sendDate = true;
	writableEnded = false;
	protected readonly headerMap = new Map<string, ResponseHeaderValue>();
	protected trailerMap: OutgoingHeaders | undefined = undefined;

	constructor(options?: Record<string, unknown>) {
		super(options);
		Object.defineProperty(this, "headerMap", { enumerable: false });
		Object.defineProperty(this, "trailerMap", { enumerable: false });
	}

	get headersSent(): boolean {
		return false;
	}

	get finished(): boolean {
		return this.writableEnded;
	}

	setHeader(name: string, value: ResponseHeaderValue): this {
		if (this.headersSent) throw this.headersSentError();
		this.headerMap.set(validateHeaderName(name), validateHeaderValue(name, value));
		return this;
	}

	appendHeader(name: string, value: ResponseHeaderValue): this {
		const key = validateHeaderName(name);
		const existing = this.headerMap.get(key);
		if (existing === undefined) return this.setHeader(name, value);
		const values = ([] as Array<string>).concat(
			Array.isArray(existing) ? existing.map(String) : [String(existing)],
			Array.isArray(value) ? value.map(String) : [String(value)],
		);
		return this.setHeader(name, values);
	}

	getHeader(name: string): ResponseHeaderValue | undefined {
		return this.headerMap.get(validateHeaderName(name));
	}

	getHeaderNames(): Array<string> {
		return [...this.headerMap.keys()];
	}

	getHeaders(): OutgoingHeaders {
		const headers = Object.create(null) as OutgoingHeaders;
		for (const [name, value] of this.headerMap) headers[name] = value;
		return headers;
	}

	hasHeader(name: string): boolean {
		return this.headerMap.has(validateHeaderName(name));
	}

	removeHeader(name: string): void {
		if (this.headersSent) throw this.headersSentError();
		this.headerMap.delete(validateHeaderName(name));
	}

	addTrailers(headers: OutgoingHeaders): void {
		this.trailerMap = { ...this.trailerMap, ...headers };
	}

	/** Applies `writeHead`'s headers: an object, a flat name/value list, or pairs. */
	protected assignHeaders(headers: OutgoingHeaders | Array<unknown> | undefined): void {
		if (Array.isArray(headers)) {
			if (headers.length > 0 && Array.isArray(headers[0])) {
				for (const pair of headers as Array<[string, ResponseHeaderValue]>)
					this.appendHeader(pair[0], pair[1]);
			} else {
				for (let i = 0; i + 1 < headers.length; i += 2)
					this.appendHeader(String(headers[i]), headers[i + 1] as ResponseHeaderValue);
			}
		} else if (headers !== undefined && headers !== null) {
			for (const name of Object.keys(headers))
				this.setHeader(name, headers[name] as ResponseHeaderValue);
		}
	}

	protected headersSentError(): Error {
		return codedError("ERR_HTTP2_HEADERS_SENT", "Response has already been initiated.");
	}
}

/** The `request` event's response, with the `node:http` header and write API. */
export class Http2ServerResponse extends CompatResponse {
	[kStream]: ServerHttp2Stream;
	req: Http2ServerRequest | undefined = undefined;

	constructor(stream: ServerHttp2Stream, options?: Record<string, unknown>) {
		super(options);
		this[kStream] = stream;
		stream.on("wantTrailers", () => stream.sendTrailers(this.trailerMap ?? {}));
		stream.on("drain", () => this.emit("drain"));
		stream.on("finish", () => {
			this.emit("finish");
			// RFC 9113 section 8.1 lets a server that answered in full stop the rest of
			// the request with NO_ERROR, instead of leaving the client blocked on
			// flow control for a body nobody reads.
			if (this.req !== undefined && !this.req.complete && !stream.destroyed)
				stream.close(NO_ERROR);
		});
		stream.on("error", () => {});
		stream.on("close", () => this.emit("close"));
	}

	get stream(): ServerHttp2Stream {
		return this[kStream];
	}

	get socket(): net.Socket {
		return this[kStream][kCore].session.socket;
	}

	get connection(): net.Socket {
		return this.socket;
	}

	override get headersSent(): boolean {
		return this[kStream].headersSent;
	}

	get writableFinished(): boolean {
		return this[kStream].writableFinished;
	}

	get writable(): boolean {
		return !this.writableEnded && !this[kStream].destroyed;
	}

	get statusMessage(): string {
		return "";
	}

	set statusMessage(_message: string) {}

	writeHead(
		statusCode: number,
		statusMessage?: string | OutgoingHeaders | Array<unknown>,
		headers?: OutgoingHeaders | Array<unknown>,
	): this {
		if (typeof statusMessage !== "string") headers = statusMessage;
		if (this.headersSent) return this;
		this.assignHeaders(headers);
		this.statusCode = statusCode;
		this.respond();
		return this;
	}

	flushHeaders(): void {
		if (!this.headersSent && !this[kStream].destroyed) this.respond();
	}

	write(
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean {
		if (typeof encoding === "function") {
			callback = encoding;
			encoding = undefined;
		}
		const stream = this[kStream];
		if (this.writableEnded || stream.destroyed) {
			const error = codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
			if (typeof callback === "function") process.nextTick(callback, error);
			return false;
		}
		if (!this.headersSent) this.respond();
		return encoding === undefined
			? stream.write(chunk, callback)
			: stream.write(chunk, encoding, callback);
	}

	end(
		chunk?: string | Uint8Array | (() => void),
		encoding?: BufferEncoding | (() => void),
		callback?: () => void,
	): this {
		if (typeof chunk === "function") {
			callback = chunk;
			chunk = undefined;
		} else if (typeof encoding === "function") {
			callback = encoding;
			encoding = undefined;
		}
		const stream = this[kStream];
		if (this.writableEnded || stream.destroyed) {
			if (typeof callback === "function") process.nextTick(callback);
			return this;
		}
		if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
		this.writableEnded = true;
		if (!this.headersSent) this.respond(true);
		if (typeof callback === "function") stream.once("finish", callback);
		stream.end();
		return this;
	}

	createPushResponse(
		headers: OutgoingHeaders,
		callback: (error: Error | null, response?: Http2ServerResponse) => void,
	): void {
		if (typeof callback !== "function")
			throw invalidArgType("callback", "of type function", callback);
		this[kStream].pushStream(headers, {}, (error, stream) => {
			if (error !== null || stream === undefined) callback(error ?? invalidStream());
			else callback(null, new Http2ServerResponse(stream));
		});
	}

	writeContinue(): void {
		const stream = this[kStream];
		if (this.headersSent || stream.destroyed) return;
		stream.additionalHeaders({ ":status": 100 });
	}

	writeEarlyHints(hints: Record<string, string | Array<string>>): void {
		const stream = this[kStream];
		if (this.headersSent || stream.destroyed) return;
		stream.additionalHeaders({ ...hints, ":status": 103 });
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this[kStream].setTimeout(milliseconds, callback);
		return this;
	}

	private respond(ending = false): void {
		const headers = this.getHeaders();
		headers[":status"] = this.statusCode;
		const stream = this[kStream];
		if (stream.destroyed || stream[kCore].closed) return;
		stream.respond(headers, {
			endStream: ending && this.trailerMap === undefined && stream.writableLength === 0,
			waitForTrailers: true,
			sendDate: this.sendDate,
		});
	}
}

// Request heads past this size are refused, matching node:http's default maxHeaderSize.
const HTTP1_MAX_HEAD = 16384;
const HTTP1_REQUEST_LINE = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+) ([^\s]+) HTTP\/1\.([01])$/;
const HTTP1_FIELD = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*(.*?)[ \t]*$/;
const HTTP1_CHUNK_SIZE = /^([0-9a-fA-F]{1,12})[ \t]*(?:;.*)?$/;
const CRLF = Buffer.from("\r\n");

// Duplicates of these request fields are dropped, as node:http does.
const HTTP1_SINGLETON_HEADERS = new Set([
	"age",
	"authorization",
	"content-length",
	"content-type",
	"etag",
	"expires",
	"from",
	"host",
	"if-modified-since",
	"if-unmodified-since",
	"last-modified",
	"location",
	"max-forwards",
	"proxy-authorization",
	"referer",
	"retry-after",
	"server",
	"user-agent",
]);

function http1Headers(raw: ReadonlyArray<string>): IncomingHeaders {
	const headers: IncomingHeaders = Object.create(null) as IncomingHeaders;
	for (let i = 0; i < raw.length; i += 2) {
		const name = raw[i]!.toLowerCase();
		const value = raw[i + 1]!;
		const existing = headers[name];
		if (existing === undefined) headers[name] = name === "set-cookie" ? [value] : value;
		else if (Array.isArray(existing)) existing.push(value);
		else if (!HTTP1_SINGLETON_HEADERS.has(name))
			headers[name] = `${String(existing)}${name === "cookie" ? "; " : ", "}${value}`;
	}
	return headers;
}

function http1Values(raw: ReadonlyArray<string>, name: string): Array<string> {
	const values: Array<string> = [];
	for (let i = 0; i < raw.length; i += 2)
		if (raw[i]!.toLowerCase() === name)
			for (const item of raw[i + 1]!.split(","))
				if (item.trim() !== "") values.push(item.trim());
	return values;
}

type Http1State =
	| "head"
	| "body"
	| "chunk-size"
	| "chunk-data"
	| "chunk-end"
	| "trailers"
	| "idle"
	| "closed";

/**
 * HTTP/1.1 for a TLS connection that did not negotiate h2 on a server with
 * `allowHTTP1`. Requests on a connection are answered in order. Framing is
 * parsed strictly (RFC 9112): ambiguous or unsupported framing is refused and
 * closes the connection, since guessing invites request smuggling.
 */
class Http1Connection {
	readonly socket: net.Socket;
	readonly server: Http2SecureServer;
	closing = false;
	private buffer: Buffer = Buffer.alloc(0);
	private state: Http1State = "head";
	private remaining = 0;
	private trailerLines: Array<string> = [];
	private request: Http1ServerRequest | undefined = undefined;
	private response: Http1ServerResponse | undefined = undefined;

	constructor(socket: net.Socket, server: Http2SecureServer) {
		this.socket = socket;
		this.server = server;
		socket.on("data", (chunk: Buffer) => {
			this.buffer =
				this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
			this.parse();
		});
		socket.on("drain", () => this.response?.emit("drain"));
		socket.on("error", () => {});
		socket.on("close", () => this.closed());
	}

	get idle(): boolean {
		return this.request === undefined && this.buffer.length === 0;
	}

	/** Whether the current request's body has been read to its end. */
	get requestComplete(): boolean {
		return this.state === "idle";
	}

	/** The response finished; read the next request or close the connection. */
	responseDone(keepAlive: boolean): void {
		this.request = undefined;
		this.response = undefined;
		if (!keepAlive || this.state !== "idle" || this.closing) {
			this.state = "closed";
			this.socket.end();
			return;
		}
		this.state = "head";
		this.socket.resume();
		this.parse();
	}

	private parse(): void {
		for (;;) {
			switch (this.state) {
				case "head":
					if (!this.parseHead()) return;
					break;
				case "body":
				case "chunk-data": {
					if (this.buffer.length === 0) return;
					const length = Math.min(this.remaining, this.buffer.length);
					const bytes = this.buffer.subarray(0, length);
					this.buffer = this.buffer.subarray(length);
					this.remaining -= length;
					if (
						this.request !== undefined &&
						!this.request.destroyed &&
						!this.request.push(bytes)
					)
						this.socket.pause();
					if (this.remaining === 0) {
						if (this.state === "body") this.bodyComplete();
						else this.state = "chunk-end";
					}
					break;
				}
				case "chunk-size": {
					const line = this.line();
					if (line === undefined) return;
					const size = HTTP1_CHUNK_SIZE.exec(line);
					if (size === null) {
						this.refuse(400, "Bad Request");
						return;
					}
					this.remaining = Number.parseInt(size[1]!, 16);
					this.state = this.remaining === 0 ? "trailers" : "chunk-data";
					break;
				}
				case "chunk-end":
					if (this.buffer.length < 2) return;
					if (this.buffer[0] !== 13 || this.buffer[1] !== 10) {
						this.refuse(400, "Bad Request");
						return;
					}
					this.buffer = this.buffer.subarray(2);
					this.state = "chunk-size";
					break;
				case "trailers": {
					const line = this.line();
					if (line === undefined) return;
					if (line !== "") {
						this.trailerLines.push(line);
						break;
					}
					const raw: Array<string> = [];
					for (const field of this.trailerLines) {
						const match = HTTP1_FIELD.exec(field);
						if (match === null || INVALID_FIELD_VALUE.test(match[2]!)) {
							this.refuse(400, "Bad Request");
							return;
						}
						raw.push(match[1]!, match[2]!);
					}
					this.trailerLines = [];
					this.request?.receiveTrailers(raw);
					this.bodyComplete();
					break;
				}
				case "idle":
				case "closed":
					return;
			}
		}
	}

	/** The next CRLF-terminated line, bounded like a request head. */
	private line(): string | undefined {
		const end = this.buffer.indexOf(CRLF);
		if (end < 0) {
			if (this.buffer.length > HTTP1_MAX_HEAD)
				this.refuse(431, "Request Header Fields Too Large");
			return undefined;
		}
		const line = this.buffer.toString("latin1", 0, end);
		this.buffer = this.buffer.subarray(end + 2);
		return line;
	}

	private parseHead(): boolean {
		// RFC 9112 section 2.2: empty lines before a request line are ignored.
		while (this.buffer.length >= 2 && this.buffer[0] === 13 && this.buffer[1] === 10)
			this.buffer = this.buffer.subarray(2);
		const end = this.buffer.indexOf("\r\n\r\n");
		if (end < 0 || end > HTTP1_MAX_HEAD) {
			if (end > HTTP1_MAX_HEAD || this.buffer.length > HTTP1_MAX_HEAD)
				this.refuse(431, "Request Header Fields Too Large");
			return false;
		}
		const lines = this.buffer.toString("latin1", 0, end).split("\r\n");
		this.buffer = this.buffer.subarray(end + 4);
		const start = HTTP1_REQUEST_LINE.exec(lines[0]!);
		if (start === null) {
			this.refuse(400, "Bad Request");
			return false;
		}
		const raw: Array<string> = [];
		for (let i = 1; i < lines.length; i++) {
			const field = HTTP1_FIELD.exec(lines[i]!);
			if (field === null || INVALID_FIELD_VALUE.test(field[2]!)) {
				this.refuse(400, "Bad Request");
				return false;
			}
			raw.push(field[1]!, field[2]!);
		}
		const minor = Number(start[3]);
		const codings = http1Values(raw, "transfer-encoding").map((coding) =>
			coding.toLowerCase(),
		);
		const lengths = new Set(http1Values(raw, "content-length"));
		let length = 0;
		if (codings.length > 0) {
			// A request with both framings, or chunked anywhere but last, is ambiguous.
			if (lengths.size > 0 || minor === 0 || codings.at(-1) !== "chunked") {
				this.refuse(400, "Bad Request");
				return false;
			}
			if (codings.length > 1) {
				this.refuse(501, "Not Implemented");
				return false;
			}
		} else if (lengths.size > 0) {
			const [value] = lengths;
			if (lengths.size > 1 || !/^\d{1,15}$/.test(value!)) {
				this.refuse(400, "Bad Request");
				return false;
			}
			length = Number(value);
		}
		const headers = http1Headers(raw);
		const tokens = http1Values(raw, "connection").map((token) => token.toLowerCase());
		const keepAlive =
			minor === 1 ? !tokens.includes("close") : tokens.includes("keep-alive");
		const request = new Http1ServerRequest(
			this.socket,
			start[1]!,
			start[2]!,
			minor,
			headers,
			raw,
		);
		const response = new Http1ServerResponse(this, request, keepAlive);
		this.request = request;
		this.response = response;
		if (codings.length > 0) {
			this.state = "chunk-size";
		} else if (length > 0) {
			this.state = "body";
			this.remaining = length;
		} else {
			this.bodyComplete();
		}
		const expect = headers.expect;
		if (
			minor === 1 &&
			typeof expect === "string" &&
			expect.toLowerCase() === "100-continue"
		) {
			if (this.server.listenerCount("checkContinue") > 0) {
				this.server.emit("checkContinue", request, response);
				return true;
			}
			response.writeContinue();
		}
		this.server.emit("request", request, response);
		return true;
	}

	private bodyComplete(): void {
		this.state = "idle";
		this.request?.finish();
	}

	private refuse(status: number, reason: string): void {
		const reading = this.request !== undefined;
		this.state = "closed";
		this.buffer = Buffer.alloc(0);
		if (reading) {
			this.request?.abort();
			this.socket.destroy();
			return;
		}
		this.socket.end(
			`HTTP/1.1 ${status} ${reason}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
		);
	}

	private closed(): void {
		this.state = "closed";
		this.server[kServer].http1.delete(this);
		this.request?.abort();
		this.response?.connectionClosed();
	}
}

/** A request that arrived over HTTP/1.1 on a server with `allowHTTP1`. */
class Http1ServerRequest extends Readable {
	readonly method: string;
	url: string;
	readonly headers: IncomingHeaders;
	readonly rawHeaders: Array<string>;
	readonly httpVersionMinor: number;
	trailers: IncomingHeaders = Object.create(null) as IncomingHeaders;
	rawTrailers: Array<string> = [];
	complete = false;
	aborted = false;
	readonly socket: net.Socket;

	constructor(
		socket: net.Socket,
		method: string,
		url: string,
		minor: number,
		headers: IncomingHeaders,
		raw: Array<string>,
	) {
		super();
		this.socket = socket;
		this.method = method;
		this.url = url;
		this.httpVersionMinor = minor;
		this.headers = headers;
		this.rawHeaders = raw;
	}

	get httpVersion(): string {
		return `1.${this.httpVersionMinor}`;
	}

	get httpVersionMajor(): number {
		return 1;
	}

	get connection(): net.Socket {
		return this.socket;
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this.socket.setTimeout(milliseconds, callback);
		return this;
	}

	override _read(): void {
		this.socket.resume();
	}

	finish(): void {
		this.complete = true;
		this.push(null);
	}

	receiveTrailers(raw: Array<string>): void {
		this.rawTrailers = raw;
		this.trailers = http1Headers(raw);
	}

	abort(): void {
		if (this.complete || this.aborted) return;
		this.aborted = true;
		this.emit("aborted");
		const error = codedError("ECONNRESET", "aborted");
		this.destroy(this.listenerCount("error") > 0 ? error : undefined);
	}
}

/** The response to an HTTP/1.1 request on a server with `allowHTTP1`. */
class Http1ServerResponse extends CompatResponse {
	readonly req: Http1ServerRequest;
	statusMessage = "";
	private readonly connection: Http1Connection;
	private keepAlive: boolean;
	private head: string | undefined = undefined;
	private headSent = false;
	private chunked = false;
	private bodyless = false;
	private done = false;

	constructor(
		connection: Http1Connection,
		request: Http1ServerRequest,
		keepAlive: boolean,
	) {
		super();
		this.connection = connection;
		this.req = request;
		this.keepAlive = keepAlive;
		Object.defineProperty(this, "connection", { enumerable: false });
	}

	override get headersSent(): boolean {
		return this.headSent;
	}

	get socket(): net.Socket {
		return this.connection.socket;
	}

	get writableFinished(): boolean {
		return this.done;
	}

	get writable(): boolean {
		return !this.writableEnded && !this.socket.destroyed;
	}

	writeHead(
		statusCode: number,
		statusMessage?: string | OutgoingHeaders | Array<unknown>,
		headers?: OutgoingHeaders | Array<unknown>,
	): this {
		if (this.headSent)
			throw codedError(
				"ERR_HTTP_HEADERS_SENT",
				"Cannot write headers after they are sent to the client",
			);
		if (typeof statusMessage === "string") this.statusMessage = statusMessage;
		else headers = statusMessage;
		if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 999)
			throw codedError(
				"ERR_HTTP_INVALID_STATUS_CODE",
				`Invalid status code: ${String(statusCode)}`,
				RangeError,
			);
		this.assignHeaders(headers);
		this.statusCode = statusCode;
		this.prepareHead(undefined);
		return this;
	}

	flushHeaders(): void {
		if (!this.headSent) this.prepareHead(undefined);
		this.send(undefined);
	}

	write(
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	): boolean {
		if (typeof encoding === "function") {
			callback = encoding;
			encoding = undefined;
		}
		if (this.writableEnded) {
			const error = codedError("ERR_STREAM_WRITE_AFTER_END", "write after end");
			if (typeof callback === "function") process.nextTick(callback, error);
			return false;
		}
		if (!this.headSent) this.prepareHead(undefined);
		return this.send(toBuffer(chunk, encoding), callback);
	}

	end(
		chunk?: string | Uint8Array | (() => void),
		encoding?: BufferEncoding | (() => void),
		callback?: () => void,
	): this {
		if (typeof chunk === "function") {
			callback = chunk;
			chunk = undefined;
		} else if (typeof encoding === "function") {
			callback = encoding;
			encoding = undefined;
		}
		if (this.writableEnded) {
			if (typeof callback === "function") process.nextTick(callback);
			return this;
		}
		const bytes =
			chunk === undefined || chunk === null
				? undefined
				: toBuffer(chunk, encoding as BufferEncoding | undefined);
		// A response written in one call gets a length instead of chunked framing.
		if (!this.headSent) this.prepareHead(bytes?.length ?? 0);
		if (bytes !== undefined) this.send(bytes);
		this.writableEnded = true;
		let terminator: Buffer | undefined;
		if (this.chunked && !this.bodyless) {
			let trailer = "0\r\n";
			for (const [name, value] of Object.entries(this.trailerMap ?? {}))
				for (const item of Array.isArray(value) ? value : [value])
					trailer += `${name}: ${String(item)}\r\n`;
			terminator = Buffer.from(`${trailer}\r\n`, "latin1");
		}
		this.send(
			terminator,
			() => {
				this.done = true;
				this.emit("finish");
				if (typeof callback === "function") callback();
				this.connection.responseDone(this.keepAlive);
				process.nextTick(() => this.emit("close"));
			},
			true,
		);
		return this;
	}

	writeContinue(): void {
		if (!this.headSent) this.socket.write("HTTP/1.1 100 Continue\r\n\r\n");
	}

	writeEarlyHints(hints: Record<string, string | Array<string>>): void {
		if (this.headSent) return;
		let head = "HTTP/1.1 103 Early Hints\r\n";
		for (const [name, value] of Object.entries(hints)) {
			validateHeaderValue(name, value);
			for (const item of Array.isArray(value) ? value : [value])
				head += `${validateHeaderName(name)}: ${item}\r\n`;
		}
		this.socket.write(`${head}\r\n`);
	}

	setTimeout(milliseconds: number, callback?: () => void): this {
		this.socket.setTimeout(milliseconds, callback);
		return this;
	}

	connectionClosed(): void {
		if (!this.done) this.emit("close");
	}

	protected override headersSentError(): Error {
		return codedError(
			"ERR_HTTP_HEADERS_SENT",
			"Cannot set headers after they are sent to the client",
		);
	}

	/** Builds the head; `length` is the whole body when `end` writes it at once. */
	private prepareHead(length: number | undefined): void {
		const status = this.statusCode;
		this.bodyless =
			this.req.method === "HEAD" ||
			status === 204 ||
			status === 304 ||
			(status >= 100 && status < 200);
		if (!this.connection.requestComplete || this.connection.closing)
			this.keepAlive = false;
		const lines = [
			`HTTP/1.1 ${status} ${this.statusMessage || STATUS_CODES[status] || "unknown"}`,
		];
		if (this.sendDate && !this.headerMap.has("date")) lines.push(`date: ${utcDate()}`);
		const encoding = this.headerMap.get("transfer-encoding");
		if (encoding !== undefined) {
			this.chunked = /(?:^|,)\s*chunked\s*$/i.test(String(encoding));
		} else if (!this.bodyless && !this.headerMap.has("content-length")) {
			if (length !== undefined) lines.push(`content-length: ${length}`);
			else if (this.req.httpVersionMinor === 1) {
				lines.push("transfer-encoding: chunked");
				this.chunked = true;
			} else {
				this.keepAlive = false;
			}
		}
		const connection = this.headerMap.get("connection");
		if (connection === undefined)
			lines.push(`connection: ${this.keepAlive ? "keep-alive" : "close"}`);
		else if (/\bclose\b/i.test(String(connection))) this.keepAlive = false;
		for (const [name, value] of this.headerMap)
			for (const item of Array.isArray(value) ? value : [value])
				lines.push(`${name}: ${String(item)}`);
		this.head = `${lines.join("\r\n")}\r\n\r\n`;
		this.headSent = true;
	}

	/** Writes the pending head with `bytes` framed as body, or raw when `raw` is set. */
	private send(
		bytes: Buffer | undefined,
		callback?: (error?: Error | null) => void,
		raw = false,
	): boolean {
		const parts: Array<Buffer> = [];
		if (this.head !== undefined) {
			parts.push(Buffer.from(this.head, "latin1"));
			this.head = undefined;
		}
		if (bytes !== undefined && bytes.length > 0 && (raw || !this.bodyless)) {
			if (this.chunked && !raw)
				parts.push(Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, CRLF);
			else parts.push(bytes);
		}
		if (parts.length === 0) {
			if (typeof callback === "function") {
				if (this.socket.writableLength === 0) process.nextTick(callback);
				else this.socket.write("", callback);
			}
			return true;
		}
		return this.socket.write(
			parts.length === 1 ? parts[0]! : Buffer.concat(parts),
			callback,
		);
	}
}

function toBuffer(chunk: string | Uint8Array, encoding?: BufferEncoding): Buffer {
	return typeof chunk === "string"
		? Buffer.from(chunk, encoding ?? "utf8")
		: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

const http2 = {
	connect,
	constants,
	createServer,
	createSecureServer,
	getDefaultSettings,
	getPackedSettings,
	getUnpackedSettings,
	performServerHandshake,
	sensitiveHeaders,
	Http2ServerRequest,
	Http2ServerResponse,
};

// As in Node, `require("node:http2")` and the default import are the same object.
// oxlint-disable-next-line import/no-default-export -- `import http2 from "node:http2"` needs a default export.
export { http2 as default };
