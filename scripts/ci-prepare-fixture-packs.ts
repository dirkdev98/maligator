import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { PackManifest } from "../src/driver/pack.ts";
import type { NativeTestPackPreparation } from "./native-test-pack.ts";

const {
	GITHUB_ENV,
	GITHUB_OUTPUT,
	FIXTURE_CACHE,
	FIXTURE_FILES,
	FIXTURE_PACK_SET,
	FIXTURE_SHARD,
	SANITIZER,
	TARGET,
} = process.env;
if (
	!GITHUB_OUTPUT ||
	!GITHUB_ENV ||
	!FIXTURE_PACK_SET ||
	!FIXTURE_SHARD ||
	!TARGET ||
	!SANITIZER
)
	throw new Error("fixture pack preparation requires the producer selection");

// The JavaScript action receives the cache service credentials. Preparation itself
// runs on the project's Node version from setup-linux.
const lane = SANITIZER === "none" ? "native" : "sanitizer";
const options = ["--lane", lane, "--pack-set", FIXTURE_PACK_SET];
if (FIXTURE_CACHE === "true") options.push("--cache-identities");
if (FIXTURE_PACK_SET !== "base") options.push("--shard", FIXTURE_SHARD);
const files = FIXTURE_FILES ? (JSON.parse(FIXTURE_FILES) as Array<string>) : [];
const output = execFileSync(
	"node",
	["scripts/native-test-pack.ts", ...options, "--", ...files],
	{
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
	},
);
const lines = output.trimEnd().split("\n");
const { packJson, packs, prepared } = JSON.parse(lines.pop()!) as Omit<
	NativeTestPackPreparation,
	"planned"
>;
for (const line of lines) process.stdout.write(`${line}\n`);
for (const pack of packs) {
	const manifest = JSON.parse(readFileSync(pack, "utf8")) as PackManifest;
	if (manifest.target !== TARGET || (manifest.sanitizer ?? "none") !== SANITIZER)
		throw new Error(`${pack} does not provide a ${TARGET} ${SANITIZER} fixture pack`);
}
const packDirs = packs.map((pack) => path.dirname(pack));
const identity = (pack: string | undefined) =>
	pack ? path.basename(path.dirname(pack)) : "";
process.stdout.write(
	`::notice title=Fixture runtime packs::${JSON.stringify({
		packs: prepared.map(({ pack, source }) => ({ identity: identity(pack), source })),
		base: identity(packJson),
	})}\n`,
);
appendFileSync(
	GITHUB_OUTPUT,
	`pack-json=${packJson ?? ""}\npack-dirs<<PACK_DIRS\n${packDirs.join("\n")}\nPACK_DIRS\n`,
);
appendFileSync(GITHUB_ENV, `MALIGATOR_DRIVER_PACK=${packJson ?? ""}\n`);
