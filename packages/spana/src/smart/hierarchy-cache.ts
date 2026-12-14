import { Effect, Exit } from "effect";
import type { RawDriverService } from "../drivers/raw-driver.js";
import type { DriverError } from "../errors.js";
import type { Element } from "../schemas/element.js";

export interface HierarchyCacheConfig {
  /** Max age in ms before the cached hierarchy is considered stale. Default: 100. Set to 0 to disable. */
  hierarchyCacheTtl?: number;
}

const DEFAULT_CACHE_TTL = 100;

export interface HierarchyCache {
  /** Get the hierarchy, using cache if fresh enough. */
  get(
    driver: Pick<RawDriverService, "dumpHierarchy">,
    parse: (raw: string) => Element,
  ): Effect.Effect<Element, DriverError>;
  /** Invalidate the cache (call after mutation actions like tap, type, scroll). */
  invalidate(): void;
}

export function createHierarchyCache(config?: HierarchyCacheConfig): HierarchyCache {
  const ttl = config?.hierarchyCacheTtl ?? DEFAULT_CACHE_TTL;

  let entry:
    | {
        dump: RawDriverService["dumpHierarchy"];
        parse: (raw: string) => Element;
        read: Effect.Effect<Element, DriverError>;
      }
    | undefined;

  return {
    get(driver, parse) {
      return Effect.gen(function* () {
        const dump = driver.dumpHierarchy;
        if (!(ttl > 0)) return parse(yield* dump);
        if (!entry || entry.dump !== dump || entry.parse !== parse) {
          // Share the in-flight dump as well as its parsed result. A detached read
          // can finish for its existing callers but cannot repopulate the cache.
          const read = yield* Effect.cachedWithTTL(Effect.map(dump, parse), (exit) =>
            Exit.isSuccess(exit) ? ttl : 0,
          );
          entry = { dump, parse, read };
        }
        return yield* entry.read;
      });
    },
    invalidate() {
      entry = undefined;
    },
  };
}
