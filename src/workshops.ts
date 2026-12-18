import { type Contract, type Plugin } from "./network.ts";
import { type Job, type Workshop, schedule } from "./scheduler.ts";

export const dispatch: Contract<number, number> = {
  name: "workshops.dispatch/v1",
  input: slots,
  output: slots,
};

function slots(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Quota invalide");
  return value;
}

export function workshops<T extends Job>(list: () => Workshop<T>[]): Plugin {
  return {
    id: "workshops",
    install(node) {
      const mutex = new Mutex();
      node.handle(dispatch, free => mutex.lock(() => schedule(list(), free)));
    },
  };
}

export class Mutex {
  private last = Promise.resolve();
  lock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.last.then(fn, fn);
    this.last = next.then(() => {}, () => {});
    return next;
  }
}

