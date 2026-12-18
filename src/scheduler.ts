export interface Job {
  id: string;
  priority: number;
  depends: string[];
}

export function byPriority(a: Pick<Job, "id" | "priority">, b: Pick<Job, "id" | "priority">) {
  return a.priority - b.priority || a.id.localeCompare(b.id, "fr", { numeric: true });
}

export interface Workshop<T extends Job> {
  id: string;
  tasks: T[];
  parallel?: number;
  paused?: boolean;
  status(task: T): "ready" | "active" | "done" | "waiting";
  resource(task: T): string;
  validate(task: T): string[];
  reject(task: T, problems: string[]): Promise<void>;
  start(task: T): Promise<void>;
}

/** Un quota local remplace le quota partagé. Les ressources sont locales à la mini-usine. */
export async function schedule<T extends Job>(groups: Workshop<T>[], free: number) {
  const shared: { task: T; start: () => Promise<boolean> }[] = [];
  for (const group of groups) {
    if (group.paused) continue;
    const active = group.tasks.filter(t => group.status(t) === "active");
    const busy = new Set(active.map(t => group.resource(t)));
    const done = new Set(group.tasks.filter(t => group.status(t) === "done").map(t => t.id));
    const own = (group.parallel ?? 0) > 0;
    let available = (group.parallel ?? 0) - active.length;
    const ready = group.tasks.filter(t => group.status(t) === "ready" &&
      !busy.has(group.resource(t)) && t.depends.every(id => done.has(id))).sort(byPriority);
    for (const task of ready) {
      const problems = group.validate(task);
      if (problems.length) {
        await group.reject(task, problems);
        continue;
      }
      const start = async () => {
        const key = group.resource(task);
        if (busy.has(key) || group.paused || group.status(task) !== "ready") return false;
        busy.add(key);
        await group.start(task);
        return true;
      };
      if (!own) shared.push({ task, start });
      else if (available > 0 && await start()) available--;
    }
  }
  for (const item of shared.sort((a, b) => byPriority(a.task, b.task))) {
    if (free <= 0) break;
    if (await item.start()) free--;
  }
  return free;
}

/** Admission des tickets, dans l'ordre des priorités, sous verrou de périmètre. */
export async function scheduleTickets<T extends Job & { files: string[] }>(options: {
  candidates: T[];
  busyFiles: string[];
  free: number;
  validate(task: T): string[];
  reject(task: T, problems: string[]): void | Promise<void>;
  start(task: T): Promise<void>;
}) {
  const busy = [...options.busyFiles];
  let free = options.free;
  for (const task of [...options.candidates].sort(byPriority)) {
    if (free <= 0) break;
    if (task.files.some(f => busy.some(b => f.startsWith(b) || b.startsWith(f)))) continue;
    const problems = options.validate(task);
    if (problems.length) {
      await options.reject(task, problems);
      continue;
    }
    busy.push(...task.files);
    free--;
    await options.start(task);
  }
  return free;
}
