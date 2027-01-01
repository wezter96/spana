import * as z from "zod";
import { publicProcedure } from "../procedures.js";
import { discoverDevices } from "../../device/discover.js";
import { PLATFORMS, type Platform } from "../../schemas/selector.js";

export const devicesRouter = {
  list: publicProcedure
    .input(
      z
        .object({
          platforms: z.array(z.enum(PLATFORMS)).optional(),
        })
        .optional(),
    )
    .handler(async ({ input }) => {
      const platforms: Platform[] = input?.platforms ?? [...PLATFORMS];
      const devices = discoverDevices(platforms);
      return devices;
    }),
};
