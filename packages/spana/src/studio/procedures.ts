import { os } from "@orpc/server";
import type { StudioContext } from "./context.js";

const o = os.$context<StudioContext>();
export const publicProcedure = o;
