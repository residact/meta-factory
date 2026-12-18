export type WorkerProfile = { prompt?: string; tools: string[] };

/** Les spécialisations ajoutent des outils et des instructions au profil de base. */
export function worker(base: WorkerProfile, specialty?: WorkerProfile) {
  return {
    tools: [...new Set([...base.tools, ...(specialty?.tools ?? [])])],
    prompts: [base.prompt, specialty?.prompt].filter((p): p is string => !!p),
  };
}

export class ToolCatalog<T extends { name: string }> {
  private tools = new Map<string, T>();
  private groups = new Map<string, string[]>();

  add(...tools: T[]) {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) throw new Error(`Outil déjà enregistré : ${tool.name}`);
      this.tools.set(tool.name, tool);
    }
    return this;
  }

  group(name: string, tools: string[]) {
    this.groups.set(name, [...tools]);
    return this;
  }

  resolve(names: string[], missing: (name: string) => void = () => {}) {
    const selected = new Set<T>();
    for (const name of names) {
      const group = this.groups.get(name);
      for (const key of group ?? [name]) {
        const tool = this.tools.get(key);
        if (tool) selected.add(tool);
        else if (!group) missing(key);
      }
    }
    return [...selected];
  }
}
