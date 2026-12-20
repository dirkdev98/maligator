/**
 * What calling or reading a platform export may do, as producers see it. The schema
 * is independent of any compiler's internal effect lattice: a producer maps it onto
 * its own domains and must treat an export without a declaration as
 * `EVERY_PLATFORM_EFFECT`.
 */
export const PLATFORM_EFFECTS_VERSION = 1;

/**
 * Memory and world state an operation can read or write. Domains that can alias
 * share a name, so a write invalidates every reader of its domain.
 */
export const PLATFORM_EFFECT_DOMAINS = [
	"captured-slot",
	"local-slot",
	"activation-this",
	"global-slot",
	"global-property",
	"object-property",
	"array-element",
	"host",
	"io",
] as const;

export type PlatformEffectDomain = (typeof PLATFORM_EFFECT_DOMAINS)[number];

/**
 * Domains stay deduplicated and in `PLATFORM_EFFECT_DOMAINS` order, so equal effects
 * are structurally equal. `callsUserCode` means control may reach code whose effects
 * this record does not account for.
 */
export interface PlatformEffects {
	readonly reads: ReadonlyArray<PlatformEffectDomain>;
	readonly writes: ReadonlyArray<PlatformEffectDomain>;
	readonly mayThrow: boolean;
	readonly maySuspend: boolean;
	readonly mayGc: boolean;
	readonly callsUserCode: boolean;
}

export const NO_PLATFORM_EFFECTS: PlatformEffects = Object.freeze({
	reads: Object.freeze([]),
	writes: Object.freeze([]),
	mayThrow: false,
	maySuspend: false,
	mayGc: false,
	callsUserCode: false,
});

export const EVERY_PLATFORM_EFFECT: PlatformEffects = Object.freeze({
	reads: Object.freeze([...PLATFORM_EFFECT_DOMAINS]),
	writes: Object.freeze([...PLATFORM_EFFECT_DOMAINS]),
	mayThrow: true,
	maySuspend: true,
	mayGc: true,
	callsUserCode: true,
});
