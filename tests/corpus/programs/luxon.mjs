import { DateTime } from "luxon";
const d = DateTime.fromISO("2026-03-29T00:30:00", { zone: "Europe/Amsterdam" });
console.log(
	d.plus({ hours: 3 }).toISO(),
	d.setLocale("nl").toLocaleString(DateTime.DATE_FULL),
);
