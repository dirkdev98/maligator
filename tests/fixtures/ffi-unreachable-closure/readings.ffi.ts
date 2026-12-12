import type { MaligatorLibraryContract } from "../../../src/public-api.d.ts";

// oxlint-disable-next-line import/no-default-export -- library contract fixture
export default {
	headers: ["readings.h"],
	find: [{ includeDirs: ["."], sources: ["readings.c"] }],
	functions: {
		update_station: {
			params: {
				bytes: { array: { length: "capacity", writable: true } },
			},
		},
	},
} satisfies MaligatorLibraryContract;
