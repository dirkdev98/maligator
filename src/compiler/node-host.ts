const assertExports = [
	"Assert",
	"AssertionError",
	"deepEqual",
	"deepStrictEqual",
	"doesNotMatch",
	"doesNotReject",
	"doesNotThrow",
	"equal",
	"fail",
	"ifError",
	"match",
	"notDeepEqual",
	"notDeepStrictEqual",
	"notEqual",
	"notStrictEqual",
	"ok",
	"partialDeepStrictEqual",
	"rejects",
	"strict",
	"strictEqual",
	"throws",
] as const;

/** Complete native modules. Each installer publishes one CommonJS object and ESM bindings over it. */
export const NODE_HOST_MODULES = [
	{ specifier: "node:assert", installer: "node_assert", named: assertExports },
	{
		specifier: "node:assert/strict",
		installer: "node_assert_strict",
		named: assertExports,
	},
	{
		specifier: "node:events",
		installer: "node_events",
		named: [
			"EventEmitter",
			"EventEmitterAsyncResource",
			"addAbortListener",
			"captureRejectionSymbol",
			"captureRejections",
			"defaultMaxListeners",
			"errorMonitor",
			"getEventListeners",
			"getMaxListeners",
			"init",
			"listenerCount",
			"on",
			"once",
			"setMaxListeners",
			"usingDomains",
		],
	},
	{
		specifier: "node:buffer",
		installer: "node_buffer",
		named: [
			"Blob",
			"Buffer",
			"File",
			"INSPECT_MAX_BYTES",
			"atob",
			"btoa",
			"constants",
			"isAscii",
			"isUtf8",
			"kMaxLength",
			"kStringMaxLength",
			"resolveObjectURL",
			"transcode",
		],
		webFetch: true,
	},
	{
		specifier: "node:util",
		installer: "node_util",
		named: [
			"MIMEParams",
			"MIMEType",
			"TextDecoder",
			"TextEncoder",
			"_extend",
			"aborted",
			"callbackify",
			"convertProcessSignalToExitCode",
			"debounce",
			"debug",
			"debuglog",
			"deprecate",
			"diff",
			"format",
			"formatWithOptions",
			"getCallSites",
			"getSystemErrorMap",
			"getSystemErrorMessage",
			"getSystemErrorName",
			"inherits",
			"inspect",
			"isArray",
			"isDeepStrictEqual",
			"isPartialDeepStrictEqual",
			"markPromiseAsHandled",
			"parseArgs",
			"parseEnv",
			"promisify",
			"stripVTControlCharacters",
			"styleText",
			"toUSVString",
			"transferableAbortController",
			"transferableAbortSignal",
			"types",
		],
		intrinsicInstallers: ["map"],
	},
	{
		specifier: "node:http",
		installer: "node_http",
		named: [
			"Agent",
			"ClientRequest",
			"CloseEvent",
			"IncomingMessage",
			"METHODS",
			"MessageEvent",
			"OutgoingMessage",
			"STATUS_CODES",
			"Server",
			"ServerResponse",
			"WebSocket",
			"createServer",
			"get",
			"globalAgent",
			"isValidHeaderName",
			"isValidHeaderValue",
			"maxHeaderSize",
			"request",
			"setMaxIdleHTTPParsers",
			"validateHeaderName",
			"validateHeaderValue",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
		webFetch: true,
		webURL: true,
	},
	{
		specifier: "node:net",
		installer: "node_net",
		named: [
			"BlockList",
			"Server",
			"Socket",
			"connect",
			"createConnection",
			"createServer",
			"getDefaultAutoSelectFamily",
			"getDefaultAutoSelectFamilyAttemptTimeout",
			"isIP",
			"isIPv4",
			"isIPv6",
			"setDefaultAutoSelectFamily",
			"setDefaultAutoSelectFamilyAttemptTimeout",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
	},
	{
		specifier: "node:stream",
		installer: "node_stream",
		named: [
			"Duplex",
			"PassThrough",
			"Readable",
			"Stream",
			"Transform",
			"Writable",
			"addAbortSignal",
			"compose",
			"destroy",
			"duplexPair",
			"finished",
			"getDefaultHighWaterMark",
			"isDestroyed",
			"isDisturbed",
			"isErrored",
			"isReadable",
			"isWritable",
			"pipeline",
			"promises",
			"setDefaultHighWaterMark",
		],
		intrinsicInstallers: ["set"],
		needsHost: true,
		webStreams: true,
	},
] as const satisfies ReadonlyArray<{
	readonly specifier: string;
	readonly installer: string;
	readonly named: ReadonlyArray<string>;
	readonly needsHost?: boolean;
	readonly intrinsicInstallers?: ReadonlyArray<"map" | "set">;
	readonly webFetch?: boolean;
	readonly webStreams?: boolean;
	readonly webURL?: boolean;
}>;

export const NODE_HOST_NAMESPACE = "*";

const bareNames = new Map<string, string>([
	["process", "node:process"],
	...NODE_HOST_MODULES.map(({ specifier }) => [specifier.slice(5), specifier] as const),
]);

export function canonicalHostSpecifier(specifier: string): string {
	return bareNames.get(specifier) ?? specifier;
}

export function sourceBuiltinBlocker(specifier: string): string | undefined {
	switch (specifier) {
		case "node:test":
			return "async functions";
		case "http2":
		case "node:http2":
			return "regular expression literals and delete expressions";
	}
	return undefined;
}
