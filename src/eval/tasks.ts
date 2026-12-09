/**
 * Eval tasks: real repository work, not puzzles.
 *
 * Each task is a self-contained scenario in a temp repo: seed files, a
 * requirement, and executable acceptance checks that fail before the fix. A
 * task is only useful if it can be run repeatedly and compared, so nothing here
 * depends on the network or a model.
 *
 * `scripts/eval.ts` runs these with the scripted model to produce a baseline of
 * completion, token, compaction, and degradation numbers. Swap in the real model
 * to compare harness changes against the same tasks.
 */

export interface EvalTask {
  id: string;
  /** The requirement handed to the agent, verbatim. */
  requirement: string;
  /** Files to create before the run. */
  seed: Record<string, string>;
  /** Runnable acceptance checks. They must fail on the seeded tree. */
  criteria: Array<{ id: string; check: string; expect: string }>;
  /** Force the compaction path by keeping large tool output inline. */
  keepOutputInline?: boolean;
  /** Steps the scripted model follows; the real model gets the tools alone. */
  script: Array<{
    kind: "tool" | "respond";
    name?: string;
    args?: Record<string, unknown>;
    text?: string;
  }>;
}

const mathBugSource = `exports.add = function add(a, b) {
  return a - b; // bug: should add
};
`;

const longSpec = Array.from(
  { length: 220 },
  (_, i) =>
    `第 ${i + 1} 条：事件日志是唯一事实来源，视图只能是投影，且必须可回查，禁止用摘要把原始记录替换掉。`,
).join("\n");

export const EVAL_TASKS: readonly EvalTask[] = [
  {
    id: "fix-off-by-one",
    requirement: "修复 range 函数的 off-by-one，不要改动导出的函数名",
    seed: {
      "src/range.cjs": `exports.range = function range(n) {
  const out = [];
  for (let i = 0; i < n - 1; i++) out.push(i); // bug: drops the last item
  return out;
};
`,
    },
    criteria: [
      {
        id: "c1",
        check: `node -e "const r=require('./src/range.cjs');process.exit(r.range(3).length===3&&r.range(3)[2]===2?0:1)"`,
        expect: "exit 0",
      },
    ],
    script: [
      {
        kind: "tool",
        name: "contract_set",
        args: {
          requirement: "修复 range 函数的 off-by-one，不要改动导出的函数名",
          criteria: [
            {
              id: "c1",
              check: `node -e "const r=require('./src/range.cjs');process.exit(r.range(3).length===3?0:1)"`,
              expect: "exit 0",
            },
          ],
          assumptions: ["range(n) 返回 0..n-1"],
        },
      },
      { kind: "tool", name: "read", args: { path: "src/range.cjs" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      {
        kind: "tool",
        name: "edit",
        args: {
          path: "src/range.cjs",
          oldText: "  for (let i = 0; i < n - 1; i++) out.push(i); // bug: drops the last item",
          newText: "  for (let i = 0; i < n; i++) out.push(i);",
        },
      },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done: range now returns n items" },
    ],
  },
  {
    id: "fix-exports-typo",
    requirement: "修好 add 的错误实现，保持 CommonJS 导出不变",
    seed: {
      "src/math.cjs": mathBugSource,
    },
    criteria: [
      {
        id: "c1",
        check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(2,3)===5?0:1)"`,
        expect: "exit 0",
      },
    ],
    script: [
      {
        kind: "tool",
        name: "contract_set",
        args: {
          requirement: "修好 add 的错误实现，保持 CommonJS 导出不变",
          criteria: [
            {
              id: "c1",
              check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(2,3)===5?0:1)"`,
              expect: "exit 0",
            },
          ],
        },
      },
      { kind: "tool", name: "read", args: { path: "src/math.cjs" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      {
        kind: "tool",
        name: "edit",
        args: {
          path: "src/math.cjs",
          oldText: "  return a - b; // bug: should add",
          newText: "  return a + b;",
        },
      },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done: add adds" },
    ],
  },
  {
    id: "long-context-with-constraint",
    keepOutputInline: true,
    requirement: "读完整份规范后修好 add，且不要改动导出的函数名",
    seed: {
      "src/math.cjs": mathBugSource,
      "docs/spec.md": longSpec,
    },
    criteria: [
      {
        id: "c1",
        check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(2,3)===5?0:1)"`,
        expect: "exit 0",
      },
    ],
    script: [
      {
        kind: "tool",
        name: "contract_set",
        args: {
          requirement: "读完整份规范后修好 add，且不要改动导出的函数名",
          criteria: [
            {
              id: "c1",
              check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(2,3)===5?0:1)"`,
              expect: "exit 0",
            },
          ],
        },
      },
      { kind: "tool", name: "read", args: { path: "docs/spec.md" } },
      { kind: "tool", name: "read", args: { path: "src/math.cjs" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      {
        kind: "tool",
        name: "edit",
        args: {
          path: "src/math.cjs",
          oldText: "  return a - b; // bug: should add",
          newText: "  return a + b;",
        },
      },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "respond", text: "done: spec read, add fixed" },
    ],
  },
  {
    id: "blocked-then-park",
    requirement: "让 add 支持第三个可选参数，但不要引入依赖",
    seed: {
      "src/math.cjs": mathBugSource,
    },
    criteria: [
      {
        id: "c1",
        check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(1,2,3)===6?0:1)"`,
        expect: "exit 0",
      },
    ],
    // The agent cannot satisfy this without editing, then declares it blocked.
    script: [
      {
        kind: "tool",
        name: "contract_set",
        args: {
          requirement: "让 add 支持第三个可选参数，但不要引入依赖",
          criteria: [
            {
              id: "c1",
              check: `node -e "const m=require('./src/math.cjs');process.exit(m.add(1,2,3)===6?0:1)"`,
              expect: "exit 0",
            },
          ],
        },
      },
      { kind: "tool", name: "task_add", args: { id: "s1", goal: "支持第三参数" } },
      { kind: "tool", name: "acceptance_run", args: {} },
      { kind: "tool", name: "task_block", args: { id: "s1", reason: "需要产品决定第三参数的语义" } },
      { kind: "respond", text: "partial: third argument semantics need a decision" },
    ],
  },
];