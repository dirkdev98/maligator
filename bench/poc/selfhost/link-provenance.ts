import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { archiveMembers } from "../../../src/runtime-pack/archive.ts";
import { sha256 } from "../../../src/store/store.ts";
import type { TraceDocument } from "../scaling/harness.ts";

type LinkTrace = {
	readonly families: ReadonlyArray<
		Pick<
			TraceDocument["families"][number],
			"kind" | "id" | "object" | "objectSize" | "worker"
		>
	>;
	readonly jobs: ReadonlyArray<
		Pick<
			TraceDocument["jobs"][number],
			"type" | "job" | "module" | "receivedMs" | "participant"
		>
	>;
	readonly launches: ReadonlyArray<
		Pick<TraceDocument["launches"][number], "purpose" | "status" | "argv">
	>;
};

export function linkedObjects(trace: LinkTrace, store: string, pack: string) {
	const runtime = path.dirname(pack);
	const families = Object.groupBy(
		trace.families.filter((family) => family.kind === "native"),
		(family) => family.object,
	);
	const accepted = Object.groupBy(
		trace.jobs.filter(
			(job) =>
				(job.type === "compile" || job.type === "emit") && job.receivedMs !== undefined,
		),
		(job) => job.module,
	);
	const paths = trace.launches
		.filter((launch) => launch.purpose === "link" && launch.status === 0)
		.flatMap(({ argv }) =>
			argv
				.slice(1)
				.filter(
					(file, i) =>
						path.isAbsolute(file) &&
						!["-o", "-order_file", "-syslibroot"].includes(argv[i]!),
				),
		);
	const generatedInputs = paths.filter(
		(file) =>
			!file.startsWith(`${runtime}/`) &&
			(file.startsWith(`${store}/segments/`) ||
				/\/mal-build-[^/]+\/(link-\d+\.a|segments\/[^/]+\/[^/]+)$/.test(file)),
	);
	const attribute = (object: string, archive: string | null, bytes?: Uint8Array) => {
		const matching = families[object] ?? [];
		const family = matching.length === 1 ? matching[0] : undefined;
		const participant = family?.worker;
		const module = family?.id.split("#", 1)[0];
		const jobs =
			module === undefined
				? []
				: (accepted[module] ?? []).filter((job) => job.participant === participant);
		return {
			archive,
			object,
			family: family?.id,
			participant,
			supplier:
				participant === undefined
					? "unattributed"
					: participant === 0
						? "coordinator"
						: "helper",
			job:
				jobs.find((job) => job.type === "emit")?.job ??
				jobs.find((job) => job.type === "compile")?.job,
			objectVerified:
				family !== undefined &&
				bytes !== undefined &&
				sha256(bytes.subarray(0, family.objectSize)) === object,
		};
	};
	const surviving = generatedInputs.filter((file) => existsSync(file));
	const discarded = generatedInputs.filter((file) => !existsSync(file));
	const generated = surviving.flatMap((file) => {
		const members = archiveMembers(readFileSync(file), file);
		if (!members) throw new Error(`Invalid generated linker archive: ${file}`);
		return members.map((member) =>
			attribute(member.name, path.relative(store, file), member.bytes),
		);
	});
	// Persistence off removes its scratch archive at exit. The trace still
	// proves its link input and the worker for each generated family.
	if (discarded.length > 0) {
		const verified = new Set(generated.map(({ object }) => object));
		for (const object of Object.keys(families)) {
			if (!verified.has(object)) generated.push(attribute(object, null));
		}
	}
	const otherInputs = paths
		.filter((file) => !generatedInputs.includes(file))
		.map((file) => ({
			path: file,
			supplier: file.startsWith(`${runtime}/`)
				? "runtime-pack"
				: file.startsWith(`${store}/blobs/`) || /\/mal-build-[^/]+\/blobs\//.test(file)
					? "coordinator-link-metadata"
					: "unattributed",
		}));
	const linked = new Set(generated.map(({ object }) => object));
	const unlinkedFamilies = Object.keys(families).filter((object) => !linked.has(object));
	return { generated, otherInputs, discardedArchives: discarded, unlinkedFamilies };
}
