/** Les étapes enregistrent la transition avant le tour suivant. Un arrêt laisse la phase rejouable. */
export class PhaseRunner {
  private active = new Set<string>();

  has(id: string) { return this.active.has(id); }

  async drive<P extends string, S extends { phase: P }>(
    id: string,
    read: () => Promise<S | undefined>,
    steps: Partial<Record<P, (state: S) => Promise<void>>>,
    failed: (error: unknown) => Promise<void>,
    settled: () => void,
  ) {
    if (this.active.has(id)) return;
    this.active.add(id);
    try {
      for (;;) {
        const state = await read();
        if (!state || !Object.hasOwn(steps, state.phase)) return;
        const step = steps[state.phase];
        if (!step) return;
        await step(state);
      }
    } catch (error) {
      await failed(error);
    } finally {
      this.active.delete(id);
      settled();
    }
  }
}
