// Pure helpers (no Node imports) shared by check-documentation.mjs and check-pack.mjs.

const TS_LANGS = new Set(["ts", "typescript", "tsx"]);
const FILE_PATH = /^\/\/ (convex\/[\w./-]+\.tsx?)$/;

/** @typedef {{ lang: string, body: string, line: number }} CodeBlock */
/** @typedef {{ body: string, doc: string, line: number }} Example */
/** @typedef {Example & { names: string[] }} Shape */

/**
 * Fenced code blocks opened with three backticks, in source order.
 *
 * @param {string} markdown
 * @returns {CodeBlock[]} `line` is the 1-based line of the opening fence
 */
export function codeBlocks(markdown) {
  /** @type {{ lang: string, line: number, lines: string[] }[]} */
  const blocks = [];
  // True between an opening fence and its closing one.
  let inside = false;
  markdown.split("\n").forEach((text, index) => {
    if (inside) {
      if (text === "```") inside = false;
      else blocks.at(-1)?.lines.push(text);
      return;
    }
    const lang = /^```(\S*)\s*$/.exec(text)?.[1];
    if (lang === undefined) return;
    inside = true;
    blocks.push({ lang, line: index + 1, lines: [] });
  });
  return blocks.map(({ lang, line, lines }) => ({
    body: lines.join("\n"),
    lang,
    line,
  }));
}

/** @typedef {{ files: Map<string, Example>, problems: string[], shapes: Shape[], configs: number }} State */

/**
 * Keeps a block without a file path as a type shape, or reports it.
 *
 * @param {State} state
 * @param {Example} where
 */
function addShape(state, where) {
  const names = [...where.body.matchAll(/^type (\w+)/gm)].map(
    (match) => match[1] ?? "",
  );
  if (names.length > 0 && !/^\s*import\b/m.test(where.body)) {
    state.shapes.push({ ...where, names });
  } else {
    state.problems.push(
      `${where.doc}:${where.line}: a TypeScript example must start with its file path, e.g. "// convex/plays.ts" (only blocks that just declare \`type X = ...\` may omit it)`,
    );
  }
}

/**
 * Sorts one TypeScript block into the app files or the type shapes.
 *
 * @param {State} state
 * @param {Example} where
 */
function addExample(state, where) {
  const { body, doc, line } = where;
  const path = FILE_PATH.exec(body.split("\n")[0] ?? "")?.[1];
  if (path === undefined) {
    addShape(state, where);
    return;
  }
  if (path === "convex/convex.config.ts") {
    state.configs++;
    state.files.set(
      state.configs === 1 ? path : `convex/convex.config.${state.configs}.ts`,
      where,
    );
    return;
  }
  const seen = state.files.get(path);
  if (seen !== undefined && seen.body !== body) {
    state.problems.push(
      `${doc}:${line}: ${path} is also the path of ${seen.doc}:${seen.line} with different code; give each example its own file path`,
    );
    return;
  }
  state.files.set(path, where);
}

/**
 * TypeScript blocks of the given docs, split into app files and type shapes.
 * An app file starts with its path comment (`// convex/plays.ts`). A type
 * shape has no path and no imports: it only declares `type X = ...` to show an
 * exported type. Anything else is a problem the caller reports.
 *
 * Every `convex/convex.config.ts` variant is kept (nothing imports it), under
 * `convex/convex.config.N.ts` after the first; other paths must not repeat with
 * different code.
 *
 * @param {{ doc: string, text: string }[]} documents
 */
export function tsExamples(documents) {
  /** @type {State} */
  const state = {
    configs: 0,
    files: new Map(),
    problems: [],
    shapes: [],
  };
  documents.forEach(({ doc, text }) => {
    codeBlocks(text)
      .filter((block) => TS_LANGS.has(block.lang))
      .forEach((block) => {
        addExample(state, { body: block.body, doc, line: block.line });
      });
  });
  return { files: state.files, problems: state.problems, shapes: state.shapes };
}
