/** Fake tools with realistic large outputs, used for deterministic runs. */

import type { Observation, ToolIntent } from "../../core/types.js";
import type { ToolPort } from "../../runtime/ports.js";

const LONG_CHINESE_DOC = Array.from({ length: 80 }, (_, index) => {
  const n = index + 1;
  return `第 ${n} 条：运行时必须以追加写入的事件日志作为唯一事实来源，任何上下文视图都只能是从日志派生出来的投影，禁止用它替换原始记录。`;
}).join("\n");

export class FakeTools implements ToolPort {
  private bashCalls = 0;

  async execute(intent: ToolIntent): Promise<Observation> {
    switch (intent.name) {
      case "read": {
        const path = String(intent.arguments["path"] ?? "unknown");
        return { name: intent.name, ok: true, output: `${LONG_CHINESE_DOC}\n\n(file: ${path})` };
      }
      case "edit": {
        const path = String(intent.arguments["path"] ?? "unknown");
        return { name: intent.name, ok: true, output: `edited ${path}: 1 insertion, 1 deletion` };
      }
      case "bash": {
        this.bashCalls += 1;
        if (this.bashCalls === 1) {
          return {
            name: intent.name,
            ok: false,
            errorCode: "E_TEST_FAIL",
            output:
              "E_TEST_FAIL: compaction.test.ts > watermark > keeps events appended after precompute\n" +
              "AssertionError: expected frozenUpTo to equal 10, got 12",
          };
        }
        return { name: intent.name, ok: true, output: "tests passed: 12 passing" };
      }
      default:
        return { name: intent.name, ok: false, errorCode: "E_UNKNOWN_TOOL", output: `unknown tool ${intent.name}` };
    }
  }
}