import { addDays, format, formatDistance } from "date-fns";
console.log(
	format(addDays(new Date(2026, 0, 31), 1), "yyyy-MM-dd EEEE"),
	formatDistance(0, 1e9),
);
