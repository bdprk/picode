/** In-memory ports for tests: no filesystem, no child processes. */

import { emptyMemory, type MemoryState } from "../../core/memory.js";
import type {
  CommandPolicy,
  CommandResult,
  CommandRunner,
  LessonsStore,
  MemoryStore,
  ProjectMapSource,
  SidecarStore,
  SkillSource,
} from "../../runtime/ports.js";
import type { Lesson } from "../../core/lessons.js";
import type { SkillMeta } from "../../core/skills.js";

export class InMemoryLessonsStore implements LessonsStore {
  private lessons: Lesson[] = [];

  async load(): Promise<Lesson[]> {
    return [...this.lessons];
  }

  async save(lessons: Lesson[]): Promise<void> {
    this.lessons = [...lessons];
  }
}

export class InMemoryMemoryStore implements MemoryStore {
  private state: MemoryState = emptyMemory();

  async load(): Promise<MemoryState> {
    return { ...this.state, tasks: [...this.state.tasks], notes: [...this.state.notes] };
  }

  async save(state: MemoryState): Promise<void> {
    this.state = state;
  }
}

export class InMemorySidecarStore implements SidecarStore {
  readonly written: string[] = [];

  async write(content: string): Promise<string> {
    this.written.push(content);
    return `mem://history-${this.written.length}.jsonl`;
  }

  async read(path: string): Promise<string> {
    const index = Number(/history-(\d+)/.exec(path)?.[1] ?? 0);
    return this.written[index - 1] ?? "";
  }
}

export class InMemoryProjectMap implements ProjectMapSource {
  constructor(private readonly text?: string) {}

  async load(): Promise<string | undefined> {
    return this.text;
  }
}

export class InMemorySkillSource implements SkillSource {
  constructor(private readonly metas: readonly SkillMeta[] = []) {}

  async list(): Promise<readonly SkillMeta[]> {
    return this.metas;
  }

  async body(meta: SkillMeta): Promise<string> {
    return `body of ${meta.name}`;
  }
}

export class ScriptedRunner implements CommandRunner {
  readonly commands: string[] = [];

  constructor(
    private readonly decide: (command: string) => Omit<CommandResult, "output"> & { output?: string } = () => ({
      ok: true,
      exitCode: 0,
    }),
    private readonly policy?: CommandPolicy,
  ) {}

  async run(command: string): Promise<CommandResult> {
    this.commands.push(command);
    const verdict = this.policy?.checkCommand(command);
    if (verdict && !verdict.allowed) {
      return { ok: false, exitCode: null, output: `refused: ${verdict.reason ?? "denied"}` };
    }
    const result = this.decide(command);
    return { output: result.output ?? (result.ok ? "ok" : "failed"), ...result };
  }
}