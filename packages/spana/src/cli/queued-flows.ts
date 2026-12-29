import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import { createRemoteWorkUnitClaimer } from "../core/worker-pool.js";

function takeFlowsByNames(
  names: string[],
  flowByName: Map<string, FlowDefinition[]>,
): FlowDefinition[] {
  const unit: FlowDefinition[] = [];
  for (const name of names) {
    const next = flowByName.get(name)?.shift();
    if (next) unit.push(next);
  }
  return unit;
}

/**
 * A worker process's claimer on the parent's shared queue (`SPANA_QUEUE_URL`): maps the claimed
 * names back to this process's flows and hands the finished unit back with the next claim, so
 * the parent releases its locks.
 */
export function createQueuedFlowClaimer(queueUrl: string, flows: FlowDefinition[]) {
  const flowByName = new Map<string, FlowDefinition[]>();
  for (const f of flows) {
    const list = flowByName.get(f.name) ?? [];
    list.push(f);
    flowByName.set(f.name, list);
  }
  const remote = createRemoteWorkUnitClaimer(queueUrl);
  const namesOf = new WeakMap<FlowDefinition[], string[]>();
  return {
    claim: async (finished?: FlowDefinition[]): Promise<FlowDefinition[] | null> => {
      let done = finished ? namesOf.get(finished) : undefined;
      while (true) {
        const names = await remote(done);
        if (!names) return null;
        const unit = takeFlowsByNames(names, flowByName);
        if (unit.length > 0) {
          namesOf.set(unit, names);
          return unit;
        }
        // Not one of ours: give it straight back with the next claim.
        done = names;
      }
    },
    release: async (unit: FlowDefinition[]) => {
      const names = namesOf.get(unit);
      if (names) await remote.release(names);
    },
    /** Tell the parent about a failed flow: `--bail` counts the failures of every process. */
    onResult: (result: TestResult) => {
      if (result.status === "failed") remote.reportFailure();
    },
  };
}
