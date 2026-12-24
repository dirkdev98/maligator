import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
dayjs.extend(utc);
console.log(dayjs.utc("2026-01-02").add(1, "month").format());
