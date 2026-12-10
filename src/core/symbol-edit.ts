/**
 * Symbol-aware block location.
 *
 * Replacing a function by quoting its exact text is brittle: the model
 * reproduces a whitespace variant and the edit fails, or it quotes a fragment
 * and the brace balance breaks. Given the symbol's name, the block is located
 * from the source itself and replaced whole.
 *
 * Supported header forms (CommonJS and ES modules):
 *   function NAME(...) {
 *   export function NAME(...) {
 *   const NAME = (...) => ...
 *   const NAME = function ...
 *   exports.NAME = function ...
 *   [modifiers] NAME(...) {          (class or object-literal method)
 *   [modifiers] NAME = (...) => ...  (class field arrow)
 *   [modifiers] NAME = function ...  (class field function expression)
 *
 * This is a locator, not a parser: strings and comments are skipped while
 * matching braces, which is enough for the accepted header forms. Dynamic
 * assignment (`exports[name] =`) is out of scope.
 */

export interface SymbolBlock {
  /** Byte offset of the block start (first character of the header line). */
  start: number;
  /** Byte offset one past the block end (after `}` and its trailing `;`). */
  end: number;
}

export function locateSymbolBlock(source: string, symbol: string): SymbolBlock | "ambiguous" | null {
  if (!symbol.trim()) return null;
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = [
    `^(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`,
    `^(?:export\\s+)?(?:const|let|var)\\s+${escaped}\\s*=`,
    `^(?:module\\.)?exports\\.${escaped}\\s*=`,
    // A method has a body; a call does not. Requiring `{` (and excluding `;`
    // between the parens and the body) keeps `multiply(3, 4);` out.
    `^[ \\t]*(?:(?:public|private|protected|static|async|readonly|override|get|set)\\s+)*[*]?\\s*${escaped}\\s*\\([^;{}]*\\)\\s*(?::\\s*[^;{]+)?\\{`,
    // Class fields without a declaration keyword: `name = (...) =>` and
    // `name = function ...`. Common in TypeScript; the `const` form above
    // cannot match them because there is no `const` inside a class body.
    `^[ \\t]*(?:(?:public|private|protected|static|readonly|override|declare)\\s+)*${escaped}\\s*=\\s*(?:async\\s+)?(?:\\([^;{}]*\\)|[A-Za-z_$][\\w$]*)\\s*(?::\\s*[^;{=]+)?=>`,
    `^[ \\t]*(?:(?:public|private|protected|static|readonly|override|declare)\\s+)*${escaped}\\s*=\\s*(?:async\\s+)?function\\b`,
  ];

  const starts = new Set<number>();
  for (const pattern of head) {
    const re = new RegExp(pattern, "gm");
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) starts.add(match.index);
  }

  if (starts.size === 0) return null;
  if (starts.size > 1) return "ambiguous";
  const start = [...starts][0]!;
  return { start, end: locateBlockEnd(source, start) };
}

function locateBlockEnd(source: string, from: number): number {
  let depthBrace = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let seenBrace = false;
  let i = from;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    // Skip strings and comments so braces inside them do not count.
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipString(source, i, ch);
      continue;
    }
    if (ch === "/" && next === "/") {
      i = source.indexOf("\n", i);
      if (i < 0) return source.length;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 ? source.length : close + 2;
      continue;
    }

    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") {
      depthBrace += 1;
      seenBrace = true;
    } else if (ch === "}") {
      depthBrace -= 1;
      if (seenBrace && depthBrace === 0 && depthParen === 0 && depthBracket === 0) {
        // Consume the statement tail on the same line (`};`, `)`, etc.).
        let end = i + 1;
        while (end < source.length && source[end] !== "\n") end += 1;
        return end;
      }
    } else if (ch === ";" && !seenBrace && depthParen === 0 && depthBracket === 0) {
      // An arrow or expression form without a brace body ends at its semicolon.
      return i + 1;
    }

    i += 1;
  }
  return source.length;
}

function skipString(source: string, from: number, quote: string): number {
  let i = from + 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}