import type { Test262Result } from "./types.ts";
import type { Test262Expectation, Test262Layer } from "./verdict.ts";

/**
 * One row of the ownership table: a failure whose first failing layer and path or
 * features match belongs to `owner`, an SC or EV item of the spec compliance and eval
 * plans, and is closed by `proof`. The table assigns work to the item that owns the
 * shared rule, so it matches areas and layers, never individual tests.
 */
interface Test262OwnerRule {
	readonly owner: string;
	readonly layers?: ReadonlyArray<Test262Layer>;
	readonly verdict?: Test262Result;
	readonly path?: RegExp;
	readonly features?: ReadonlyArray<string>;
	readonly flags?: ReadonlyArray<string>;
	readonly expectedPhase?: Test262Expectation["phase"];
	readonly proof: string;
}

const MODULE_PATH =
	/^test\/language\/(?:module-code|import|export|expressions\/(?:dynamic-import|import\.meta))\//;

const BEHAVIOR_LAYERS: ReadonlyArray<Test262Layer> = [
	"runtime",
	"crash",
	"timeout",
	"emit",
];

/** First match wins. Layer-only rows come first: they name where the rule lives. */
const TEST262_OWNER_RULES: ReadonlyArray<Test262OwnerRule> = [
	{
		// The host lacked what the product links or starts with; no language rule ran.
		owner: "SC01",
		layers: ["link"],
		verdict: "HARNESS_ERROR",
		proof:
			"the unchanged case links and reaches its own verdict once the host provides the missing tool",
	},
	{
		owner: "SC02",
		layers: ["harness"],
		features: ["IsHTMLDDA"],
		proof:
			"$262.IsHTMLDDA is an object whose [[IsHTMLDDA]] slot typeof, == and ToBoolean honour, so the test's own assertions decide",
	},
	{
		owner: "SC02",
		layers: ["harness"],
		proof:
			"harness includes evaluate in order as separate scripts and the case reaches its own start marker on both backends",
	},
	{
		// A negative test that expects resolution fails at parse when a dependency, not the
		// test's own source, is invalid: loading the graph owns that phase.
		owner: "SC04",
		layers: ["parse", "early-error"],
		expectedPhase: "resolution",
		proof:
			"an invalid dependency rejects the importing graph at resolution before any module evaluates",
	},
	{
		owner: "SC03",
		layers: ["parse", "early-error"],
		proof:
			"the frontend accepts or rejects the source for its actual goal with the stipulated phase and error, with a near miss and a holdout",
	},
	{
		owner: "SC04",
		layers: ["resolution"],
		proof:
			"missing and ambiguous bindings fail at resolution before any initializer runs, on both backends",
	},
	{
		owner: "SC04",
		layers: ["verifier", "link"],
		path: MODULE_PATH,
		proof: "every module of the graph links its sibling references on both backends",
	},
	{
		owner: "SC04",
		layers: BEHAVIOR_LAYERS,
		path: MODULE_PATH,
		proof:
			"the module graph links and evaluates in order with the same evaluation log under shuffled completion",
	},
	{
		owner: "EV07",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/built-ins\/ShadowRealm\//,
		proof: "realm wrappers and suspended execution keep their realm on both backends",
	},
	{
		owner: "SC05",
		layers: BEHAVIOR_LAYERS,
		features: ["cross-realm"],
		proof:
			"createRealm yields fresh intrinsics, the foreign Function owns its realm and construction falls back to the newTarget realm's prototype",
	},
	{
		owner: "EV05",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/(?:annexB\/)?(?:language\/eval-code|built-ins\/eval)\//,
		proof:
			"direct and indirect eval declare and resolve bindings like the static compiler for both strictness variants",
	},
	{
		// Function instances' caller and arguments are instance semantics, ahead of the
		// constructor rule that matches the same directory.
		owner: "SC05",
		layers: BEHAVIOR_LAYERS,
		features: ["caller"],
		proof:
			"a sloppy function's caller never exposes a strict function and throws only where the spec requires",
	},
	{
		owner: "EV06",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/built-ins\/(?:Function\/(?!prototype\/)|GeneratorFunction\/|AsyncFunction\/|AsyncGeneratorFunction\/)/,
		proof:
			"each dynamic function constructor parses its parameters and body with the right scope and identity",
	},
	{
		owner: "SC07",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/(?:built-ins\/(?:Promise|AsyncFromSyncIteratorPrototype|AsyncGeneratorPrototype|AsyncIteratorPrototype|GeneratorPrototype|Iterator)\/|language\/(?:statements\/(?:for-of|for-await-of|try|async-function|async-generator|generators|labeled|break|continue|return|throw)|expressions\/(?:async-arrow-function|async-function|async-generator|await|yield|generators))\/)/,
		proof:
			"normal, throw, break, continue and return reach cleanup exactly once with one resumption per boundary",
	},
	{
		owner: "SC07",
		layers: BEHAVIOR_LAYERS,
		flags: ["async"],
		proof:
			"the case settles its completion through $DONE exactly once, distinct from a timeout and a crash",
	},
	{
		owner: "SC06",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/(?:annexB\/)?built-ins\/(?:Array|ArrayBuffer|ArrayIteratorPrototype|Atomics|BigInt|DataView|Date|JSON|Map|MapIteratorPrototype|Math|Number|RegExp|RegExpStringIteratorPrototype|Set|SetIteratorPrototype|SharedArrayBuffer|String|StringIteratorPrototype|TypedArray|TypedArrayConstructors|Uint8Array|WeakMap|WeakSet|decodeURI|decodeURIComponent|encodeURI|encodeURIComponent|escape|unescape|isFinite|isNaN|parseFloat|parseInt)\//,
		proof:
			"the first divergent abstract operation is fixed for every caller, with holes, -0, BigInt and code units distinguished",
	},
	{
		owner: "SC05",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/(?:built-ins\/(?:Proxy|Reflect|Object|Function|Symbol|Boolean|Error|NativeErrors|AggregateError|SuppressedError|FinalizationRegistry|WeakRef|DisposableStack|AsyncDisposableStack)\/|language\/(?:expressions\/(?:class|super|new|new\.target|call|object|property-accessors|optional-chaining|tagged-template)|statements\/class|computed-property-names)\/)/,
		proof:
			"property, receiver, descriptor and constructor paths preserve traps, order and thrown identity on both backends",
	},
	{
		owner: "SC03",
		layers: BEHAVIOR_LAYERS,
		path: /^test\/(?:annexB\/)?language\//,
		proof:
			"bindings, references and assignments resolve in source order with TDZ, read-only and strict rules on both backends",
	},
];

/** The owner of a failing row and its next proof, or `triage` when no rule applies. */
export function test262Owner(row: {
	readonly layer: Test262Layer;
	readonly path: string;
	readonly verdict: Test262Result;
	readonly features?: ReadonlyArray<string>;
	readonly flags?: ReadonlyArray<string>;
	readonly expectedPhase?: Test262Expectation["phase"];
}): { owner: string; nextProof: string } {
	const rule = TEST262_OWNER_RULES.find(
		(candidate) =>
			(candidate.layers === undefined || candidate.layers.includes(row.layer)) &&
			(candidate.verdict === undefined || candidate.verdict === row.verdict) &&
			(candidate.path === undefined || candidate.path.test(row.path)) &&
			(candidate.features === undefined ||
				candidate.features.some((feature) => row.features?.includes(feature))) &&
			(candidate.flags === undefined ||
				candidate.flags.some((flag) => row.flags?.includes(flag))) &&
			(candidate.expectedPhase === undefined ||
				candidate.expectedPhase === row.expectedPhase),
	);
	return rule === undefined
		? {
				owner: "triage",
				nextProof: "assign the shared cause to an SC or EV item before changing code",
			}
		: { owner: rule.owner, nextProof: rule.proof };
}
