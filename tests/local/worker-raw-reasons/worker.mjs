import { workerData } from "maligator:workers";
import { reasons } from "./reasons.mjs";

Promise.reject(reasons[workerData]());
