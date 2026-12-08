import { execFileSync } from "node:child_process";
import console from "node:console";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import process from "node:process";

import { codeBlocks, tsExamples } from "./document-examples.mjs";
import { extractLinks } from "./markdown-links.mjs";

/**
 * Checks that the agent-facing docs match the package; runs in `pnpm lint`.
 *
 * README: the description under the title, required sections in order, a short
 * "For coding agents" note, install and the first Quick start example in the
 * first 40 lines, badges after the Quick start, the exact Links section and
 * footer, the peer range and Node engines under Compatibility, a table row for
 * every public export and method, every error code in the Errors table, and
 * Related packages limited to real dependencies.
 * Code blocks: tagged, TypeScript instead of JavaScript, no "..." gaps, and
 * every TypeScript example starts with its file path (`pnpm check:pack`
 * compiles them against the packed package).
 * Shipped docs: relative links and #anchors resolve to packed files and
 * headings, docs/API.md names every export and error code, llms.txt holds the
 * summary, a When to use section, the peer range, the coding-agent note and
 * the docs links and ends with the Ecosystem block, and the retired
 * vllnt ".ai" domain appears nowhere.
 * Sources: every export and method has a TSDoc summary, and the main entry
 * carries the package-page `@see` line.
 */

const NAME = "convex-quota";
const PACKAGE = `@vllnt/${NAME}`;
const PAGE = `https://oss.vllnt.com/packages/${NAME}`;

const SECTIONS = [
  "For coding agents",
  "When to use",
  "Install",
  "Quick start",
  "API",
  "Common tasks",
  "Errors and fixes",
  "Limits and gotchas",
  "Compatibility",
  "Testing",
  "Security",
  "Related packages",
  "Contributing",
  "Links",
  "License",
];

const FOOTER = [
  "---",
  "",
  `Part of [vllnt open source](https://oss.vllnt.com) · [Package page](${PAGE}) · [vllnt.com](https://vllnt.com) · Built by [bntvllnt](https://bntvllnt.com)`,
];

const LINKS = [
  "## Links",
  "",
  `- Docs and changelog: [oss.vllnt.com/packages/${NAME}](${PAGE}) · [release feed](${PAGE}/rss.xml)`,
  "- All @vllnt packages: [oss.vllnt.com](https://oss.vllnt.com) · [search packages and docs on index.vllnt.com](https://index.vllnt.com)",
  `- Source and issues: [GitHub](https://github.com/vllnt/${NAME}) · [issues](https://github.com/vllnt/${NAME}/issues) · [npm](https://www.npmjs.com/package/${PACKAGE})`,
  "- Questions and updates: [Discord](https://bntvllnt.com/discord) · [X @bntvllnt](https://x.com/bntvllnt)",
  "- Company and author: [vllnt.com](https://vllnt.com) · [bntvllnt.com](https://bntvllnt.com) · [GitHub @bntvllnt](https://github.com/bntvllnt) · [LinkedIn](https://linkedin.com/in/bntvllnt)",
  "- Sponsor: [GitHub Sponsors](https://github.com/sponsors/bntvllnt)",
];

const LLMS_ECOSYSTEM = [
  "## Ecosystem",
  "",
  `- [Package page](${PAGE})`,
  `- [Release feed](${PAGE}/rss.xml)`,
  "- [All @vllnt packages](https://oss.vllnt.com/llms.txt)",
  "- [Search vllnt packages and docs](https://index.vllnt.com)",
  "- [vllnt](https://vllnt.com/llms.txt)",
  "- [Author](https://bntvllnt.com)",
];

const SHIPPED_DOCS = ["README.md", "docs/API.md", "CHANGELOG.md", "llms.txt"];
const AGENT_NOTE_FILES = [
  "README.md",
  "CHANGELOG.md",
  "llms.txt",
  "docs/API.md",
];
const JS_LANGS = new Set(["js", "javascript", "jsx"]);
const EXPORT_DECLARATION = String.raw`^export (?:declare )?(?:class|type|function|const)`;

/** @type {string[]} */
const problems = [];
/** @param {string} message */
const fail = (message) => problems.push(message);
/** @param {string} path */
const read = (path) => readFileSync(path, "utf8");

/**
 * GitHub's heading anchor: lowercase, drop punctuation, spaces to hyphens.
 *
 * @param {string} heading
 */
function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(/\s/g, "-");
}

/**
 * Markdown text with fenced code blocks blanked out (keeps line numbers).
 *
 * @param {string} text
 */
function prose(text) {
  return text.replaceAll(/```[\s\S]*?```/g, (block) =>
    block.replaceAll(/[^\n]/g, " "),
  );
}

/**
 * @param {string} text
 * @returns {{ index: number, level: number, text: string }[]}
 */
function headings(text) {
  return [...prose(text).matchAll(/^(#{1,6}) (.+)$/gm)].map((match) => ({
    index: match.index,
    level: (match[1] ?? "").length,
    text: (match[2] ?? "").trim(),
  }));
}

/**
 * The `## name` section of a markdown file, heading included; "" if absent.
 *
 * @param {string} text
 * @param {string} name
 */
function section(text, name) {
  const all = headings(text);
  const at = all.findIndex(
    (heading) => heading.level === 2 && heading.text === name,
  );
  const start = all[at];
  if (start === undefined) return "";
  const end = all.slice(at + 1).find((heading) => heading.level <= 2);
  return text.slice(start.index, end?.index ?? text.length);
}

/**
 * True when `before` ends with a TSDoc block: a comment opened with "/**".
 * One `// eslint-disable-next-line` line may sit between the block and the
 * declaration.
 *
 * @param {string} before
 */
function endsWithTsdoc(before) {
  return /\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*(?:\/\/ eslint-disable-next-line [^\n]*\n\s*)?$/.test(
    before,
  );
}

/**
 * The package.json fields this check reads.
 *
 * @typedef {{
 *   dependencies?: Record<string, string>,
 *   description: string,
 *   devDependencies?: Record<string, string>,
 *   engines: { node: string },
 *   peerDependencies: { convex: string },
 * }} Manifest
 */

/** @type {Manifest} */
const manifest = JSON.parse(read("package.json"));
const readme = read("README.md");
const api = read("docs/API.md");
const llms = read("llms.txt");
const readmeLines = readme.split("\n");
const peer = `convex@${manifest.peerDependencies.convex}`;

/** README title, description and sections. */
function checkReadmeLayout() {
  if (readmeLines[0] !== `# ${PACKAGE}`)
    fail(`README must start with "# ${PACKAGE}"`);
  if (readmeLines[1] !== "" || readmeLines[2] !== manifest.description) {
    fail(
      `README line 3 must be the package.json description, exactly: ${manifest.description}`,
    );
  }
  const h2 = headings(readme)
    .filter((heading) => heading.level === 2)
    .map((heading) => heading.text);
  if (JSON.stringify(h2) !== JSON.stringify(SECTIONS)) {
    fail(
      `README "##" sections must be, in this order: ${SECTIONS.join(" | ")}; found: ${h2.join(" | ")}. Rename, add or move sections to match`,
    );
  }
}

/** @param {string} text */
const bullets = (text) => (text.match(/^- /gm) ?? []).length;

/** README "For coding agents" and "When to use". */
function checkReadmeAgentsAndUse() {
  const agents = section(readme, "For coding agents")
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean);
  if (agents.length === 0 || agents.length > 3)
    fail('README "For coding agents" must hold 1 to 3 lines; shorten it');
  [`node_modules/${PACKAGE}/`, ...AGENT_NOTE_FILES].forEach((file) => {
    if (!agents.join(" ").includes(file))
      fail(
        `README "For coding agents" must name \`${file}\` (version-matched docs ship in the package)`,
      );
  });
  const [useWhen = "", avoidWhen = ""] = section(readme, "When to use").split(
    /^Do not use it when:$/m,
  );
  if (bullets(useWhen) < 2 || bullets(useWhen) > 4)
    fail('README "When to use" needs 2 to 4 bullets under "Use it when:"');
  if (bullets(avoidWhen) < 1 || bullets(avoidWhen) > 3)
    fail(
      'README "When to use" needs 1 to 3 bullets under a "Do not use it when:" line',
    );
}

/**
 * The line after a code block's closing fence, or -1 without a block.
 *
 * @param {{ body: string, line: number } | undefined} block
 */
const blockEnd = (block) =>
  block ? block.line + block.body.split("\n").length : -1;

/** README install line, first Quick start example and badges. */
function checkReadmeTop() {
  const installLine = readmeLines.indexOf(`pnpm add ${PACKAGE}`);
  if (installLine === -1 || installLine >= 40) {
    fail(
      `README: put "pnpm add ${PACKAGE}" in a bash block within the first 40 lines (found on line ${installLine + 1}); shorten the text above ## Install`,
    );
  }
  const quickStartLine = readmeLines.indexOf("## Quick start");
  const apiLine = readmeLines.indexOf("## API");
  const quickStartBlocks = codeBlocks(readme).filter(
    (block) => block.line > quickStartLine && block.line < apiLine + 1,
  );
  const firstEnd = blockEnd(quickStartBlocks[0]);
  if (quickStartLine === -1 || firstEnd === -1 || firstEnd >= 40) {
    fail(
      "README: the first Quick start code block must close within the first 40 lines; shorten the text above it",
    );
  }
  const lastQuickStartEnd = blockEnd(quickStartBlocks.at(-1));
  const firstBadge = prose(readme)
    .split("\n")
    .findIndex((line) => line.includes("![") || /<img\b/i.test(line));
  if (firstBadge !== -1 && firstBadge <= lastQuickStartEnd) {
    fail(
      `README:${firstBadge + 1}: move every badge or image below the last Quick start code block (line ${lastQuickStartEnd + 1})`,
    );
  }
}

/** README image alt text, footer and Links section. */
function checkReadmeEnd() {
  [...prose(readme).matchAll(/!\[([^\]]*)\]/g)].forEach(([, alt = ""]) => {
    if (alt.trim() === "")
      fail("README: every image needs alt text, e.g. ![npm version](...)");
  });
  if (readmeLines.slice(-4).join("\n") !== [...FOOTER, ""].join("\n")) {
    fail(`README must end with exactly these lines:\n${FOOTER.join("\n")}`);
  }
  if (section(readme, "Links").trimEnd() !== LINKS.join("\n")) {
    fail(
      `README "## Links" (right before "## License") must be exactly:\n${LINKS.join("\n")}`,
    );
  }
}

/** README Compatibility, Related packages and link texts. */
function checkReadmeReferences() {
  const compatibility = section(readme, "Compatibility");
  if (!compatibility.includes(`\`${peer}\``))
    fail(
      `README "## Compatibility" must name the peer range \`${peer}\` from package.json`,
    );
  if (!compatibility.includes(`\`${manifest.engines.node}\``)) {
    fail(
      `README "## Compatibility" must name the Node engines range \`${manifest.engines.node}\` from package.json`,
    );
  }
  const dependencies = new Set(
    Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    }),
  );
  [
    ...section(readme, "Related packages").matchAll(/@[\w-]+\/[\w.-]+/g),
  ].forEach(([name]) => {
    if (!dependencies.has(name)) {
      fail(
        `README "## Related packages" names ${name}, which package.json does not depend on; list only packages used together in code and move alternatives to "## When to use"`,
      );
    }
  });
}

/** README link texts name their targets. */
function checkReadmeLinkTexts() {
  [...prose(readme).matchAll(/\[(?:here|click here|this|link)\]\(/gi)].forEach(
    ([text]) => {
      fail(
        `README: link text ${text.slice(0, -1)} does not describe its target; name the target instead`,
      );
    },
  );
}

// "..." is allowed only as spread syntax ("...rest", "...[", "...{", "...(").
const gap = /\.\.\.(?![\p{L}\p{N}_$[{(])|…/u;

/** Code blocks in shipped docs: tagged, TypeScript instead of JavaScript, no elided gaps. */
function checkCodeBlocks() {
  SHIPPED_DOCS.forEach((document) => {
    codeBlocks(read(document)).forEach((block) => {
      if (block.lang === "")
        fail(
          `${document}:${block.line}: code block has no language tag; open it with \`\`\`ts, \`\`\`bash or similar`,
        );
      if (JS_LANGS.has(block.lang))
        fail(
          `${document}:${block.line}: \`\`\`${block.lang} block; write the example in TypeScript and open it with \`\`\`ts so check:pack compiles it`,
        );
      const at = block.body.split("\n").findIndex((line) => gap.test(line));
      if (at !== -1)
        fail(
          `${document}:${block.line + 1 + at}: code block has a "..." gap; write the full code ("..." is allowed only as spread syntax)`,
        );
    });
  });
  tsExamples(
    ["README.md", "docs/API.md"].map((document) => ({
      doc: document,
      text: read(document),
    })),
  ).problems.forEach(fail);
}

/** @returns {Set<string>} the paths `npm pack` ships */
function packedFiles() {
  /** @type {{ files: { path: string }[] }[]} */
  const report = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  return new Set(report[0]?.files.map((file) => file.path));
}

/** @param {string} path */
const anchors = (path) =>
  new Set(headings(read(path)).map((heading) => slug(heading.text)));

/**
 * Links and anchors in shipped docs resolve inside the package.
 *
 * @param {Set<string>} packed
 */
function checkPackedLinks(packed) {
  SHIPPED_DOCS.forEach((document) => {
    extractLinks(read(document)).forEach((link) => {
      if (/^[a-z][a-z\d+.-]*:/i.test(link)) return;
      const [path = "", anchor] = link.split("#");
      const target =
        path === ""
          ? document
          : posix.normalize(posix.join(posix.dirname(document), path));
      if (!packed.has(target)) {
        fail(
          `${document}: link ${link} does not resolve to a file in the npm package; fix the path or use an absolute https:// URL`,
        );
      } else if (
        anchor !== undefined &&
        target.endsWith(".md") &&
        !anchors(target).has(anchor)
      ) {
        fail(
          `${document}: link ${link} has no matching heading in ${target}; fix the #anchor or add the heading`,
        );
      }
    });
  });
}

/**
 * The retired vllnt ".ai" domain appears in no shipped or tracked file. Its
 * name comes from parts so this script does not contain it either.
 *
 * @param {Set<string>} packed
 */
function checkRetiredDomain(packed) {
  const retiredDomain = ["vllnt", "ai"].join(".");
  const retired = new RegExp(
    String.raw`\b${retiredDomain.replace(".", String.raw`\.`)}\b`,
    "i",
  );
  const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  new Set([
    ...[...packed].filter((path) => !path.startsWith("dist/")),
    ...tracked,
  ]).forEach((path) => {
    if (retired.test(read(path)))
      fail(`${path} mentions ${retiredDomain}; use vllnt.com`);
  });
}

/** llms.txt summary, When to use, peer range and coding-agent note. */
function checkLlmsSummary() {
  if (!llms.startsWith(`# ${PACKAGE}\n\n> ${manifest.description}\n`)) {
    fail(
      `llms.txt must start with "# ${PACKAGE}", a blank line and "> " plus the package.json description`,
    );
  }
  if (!llms.includes("\n## When to use\n"))
    fail(
      'llms.txt lacks "## When to use"; add the same use / do-not-use bullets as the README',
    );
  if (!llms.includes(peer))
    fail(
      `llms.txt must name the peer range \`${peer}\` from package.json; add it to the summary paragraph`,
    );
  if (!llms.includes(`node_modules/${PACKAGE}/`))
    fail(
      `llms.txt lacks the coding-agent note naming node_modules/${PACKAGE}/`,
    );
}

/** llms.txt relative docs links and the closing Ecosystem block. */
function checkLlmsLinks() {
  [
    "](./docs/API.md)",
    "](./docs/API.md#error-codes)",
    "](./README.md#errors-and-fixes)",
    "](./CHANGELOG.md)",
  ].forEach((link) => {
    if (!llms.includes(link))
      fail(
        `llms.txt lacks the link ${link.slice(2, -1)}; add it under "## Docs"`,
      );
  });
  if (!llms.trimEnd().endsWith(`\n${LLMS_ECOSYSTEM.join("\n")}`))
    fail(
      `llms.txt must end with exactly this block:\n${LLMS_ECOSYSTEM.join("\n")}`,
    );
  if (llms.split("https://oss.vllnt.com/llms.txt").length !== 2) {
    fail(
      "llms.txt must link https://oss.vllnt.com/llms.txt exactly once, in the Ecosystem block; remove the other links",
    );
  }
}

const clientSource = read("src/client/index.ts");

/**
 * @param {string} file
 * @param {string} name
 */
const declares = (file, name) =>
  new RegExp(String.raw`${EXPORT_DECLARATION} ${name}\b`, "m").test(read(file));

/**
 * Public exports, read from the sources the build compiles.
 *
 * @returns {Map<string, string>} export name to the source file that declares it
 */
function publicExports() {
  /** @type {Map<string, string>} */
  const exported = new Map();
  [
    "src/client/index.ts",
    "src/test.ts",
    "src/component/_generated/component.ts",
  ].forEach((file) => {
    [
      ...read(file).matchAll(new RegExp(`${EXPORT_DECLARATION} (\\w+)`, "gm")),
    ].forEach(([, name = ""]) => exported.set(name, file));
  });
  addReexports(exported);
  return exported;
}

/**
 * Adds the names `src/client/index.ts` re-exports from types.ts or shared.ts.
 *
 * @param {Map<string, string>} exported
 */
function addReexports(exported) {
  [...clientSource.matchAll(/^export \{([^}]+)\} from/gm)].forEach(
    ([, list = ""]) => {
      list
        .split(",")
        .map((part) => part.replace(/^\s*type\s+/, "").trim())
        .filter(Boolean)
        .forEach((name) => {
          const file = ["src/client/types.ts", "src/shared.ts"].find(
            (candidate) => declares(candidate, name),
          );
          if (file === undefined)
            fail(
              `src/client/index.ts re-exports ${name}, but neither src/client/types.ts nor src/shared.ts declares it`,
            );
          else exported.set(name, file);
        });
    },
  );
}

const apiTable = section(readme, "API");
/** @param {string} name */
const hasApiRow = (name) =>
  new RegExp(String.raw`^\| \[\`${name}\`\]\(\./docs/API\.md#`, "m").test(
    apiTable,
  );

/**
 * Each export has a README API table row, is named in docs/API.md, and has a TSDoc summary.
 *
 * @param {Map<string, string>} exported
 */
function checkExports(exported) {
  exported.forEach((file, name) => {
    if (!hasApiRow(name))
      fail(
        `README "## API" has no row for \`${name}\`; add a row starting with | [\`${name}\`](./docs/API.md#...)`,
      );
    if (!api.includes(`\`${name}\``))
      fail(
        `docs/API.md does not name \`${name}\` in backticks; document it there`,
      );
    const text = read(file);
    const at = text.search(
      new RegExp(String.raw`${EXPORT_DECLARATION} ${name}\b`, "m"),
    );
    if (!endsWithTsdoc(text.slice(0, at)))
      fail(
        `${file}: ${name} has no TSDoc summary; put a /** ... */ comment (not // or /* */) directly above it`,
      );
  });
}

/**
 * Each public Quota method has a README API row, a docs/API.md heading and a TSDoc summary.
 *
 * @returns {string[]} the method names
 */
function checkMethods() {
  const methods = [...clientSource.matchAll(/^ {2}(\w+)\(/gm)]
    .map((match) => match[1] ?? "")
    .filter((name) => name !== "constructor");
  if (methods.length === 0)
    fail(
      "src/client/index.ts: no public Quota methods found; keep them as two-space-indented `name(` lines",
    );
  methods.forEach((method) => {
    if (!hasApiRow(method))
      fail(
        `README "## API" has no row for the method \`${method}\`; add a row starting with | [\`${method}\`](./docs/API.md#...)`,
      );
    if (!api.includes(`### \`${method}\``))
      fail(
        `docs/API.md has no "### \`${method}\`" heading; add one with its signature`,
      );
    const at = clientSource.search(
      new RegExp(String.raw`^ {2}${method}\(`, "m"),
    );
    if (!endsWithTsdoc(clientSource.slice(0, at)))
      fail(
        `src/client/index.ts: method ${method} has no TSDoc summary; add a /** ... */ comment above it`,
      );
  });
  return methods;
}

/** The convex.config row and TSDoc, and the package page on the Quota class. */
function checkEntryDocumentation() {
  if (!/^\| \[`convex\.config` default\]\(\.\/docs\/API\.md#/m.test(apiTable)) {
    fail(
      'README "## API" has no row for the convex.config default export; add a row starting with | [`convex.config` default](./docs/API.md#...)',
    );
  }
  const config = read("src/component/convex.config.ts");
  if (!endsWithTsdoc(config.slice(0, config.search(/^const component/m)))) {
    fail(
      "src/component/convex.config.ts: the component definition has no TSDoc summary; add a /** ... */ comment above `const component`",
    );
  }
  const classDocument =
    /\/\*\*((?:(?!\*\/)[^])*)\*\/\s*export class Quota\b/.exec(clientSource);
  if (!classDocument?.[1]?.includes(`@see ${PAGE}`))
    fail(
      `the Quota class TSDoc in src/client/index.ts lacks the line "@see ${PAGE}"; add it`,
    );
}

/**
 * The TypeScript sources under `directory`, without generated code and tests.
 *
 * @param {string} directory
 * @returns {string[]}
 */
function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory() && entry.name !== "_generated")
      return sourceFiles(path);
    return entry.isFile() &&
      path.endsWith(".ts") &&
      !/\.(?:test|spec)\.ts$/.test(path)
      ? [path]
      : [];
  });
}

/**
 * @param {string} text
 * @param {string} code
 */
const errorRow = (text, code) =>
  text.split("\n").some((line) => line.startsWith(`| \`${code}\``));

/**
 * Every error code in src (an all-caps string literal such as "INVALID_REF")
 * has a row in the README Errors table and in docs/API.md "## Error codes".
 *
 * @param {string[]} sources
 */
function checkErrorCodes(sources) {
  const codes = new Set(
    sources.flatMap((path) =>
      [...read(path).matchAll(/"([A-Z]+(?:_[A-Z]+)+)"/g)].map(
        (match) => match[1] ?? "",
      ),
    ),
  );
  codes.forEach((code) => {
    if (!errorRow(section(readme, "Errors and fixes"), code))
      fail(
        `README "## Errors and fixes" lacks a row starting with | \`${code}\`; add its message, cause and fix`,
      );
    if (!errorRow(section(api, "Error codes"), code))
      fail(
        `docs/API.md "## Error codes" lacks a row starting with | \`${code}\`; add its message and the methods that throw it`,
      );
  });
  return codes;
}

/**
 * Literal messages ("CODE", "message") and requirePositiveInt(value, "name", "CODE").
 *
 * @param {string[]} sources
 * @returns {{ code: string, message: string }[]}
 */
function errorMessages(sources) {
  return sources.flatMap((path) => {
    const text = read(path);
    return [
      ...[...text.matchAll(/"([A-Z]+(?:_[A-Z]+)+)",\s*"([^"\\]+)"/g)].map(
        ([, code = "", message = ""]) => ({ code, message }),
      ),
      ...[
        ...text.matchAll(
          /requirePositiveInt\([^,]+,\s*"(\w+)",\s*"([A-Z_]+)"\)/g,
        ),
      ].map(([, name = "", code = ""]) => ({
        code,
        message: `${name} must be a positive safe integer`,
      })),
    ];
  });
}

/**
 * Each error message appears verbatim in both error tables.
 *
 * @param {{ code: string, message: string }[]} messages
 */
function checkErrorMessages(messages) {
  messages.forEach(({ code, message }) => {
    [
      ['README "## Errors and fixes"', section(readme, "Errors and fixes")],
      ['docs/API.md "## Error codes"', section(api, "Error codes")],
    ].forEach(([document = "", table = ""]) => {
      const found = table
        .split("\n")
        .some(
          (line) =>
            line.startsWith(`| \`${code}\``) && line.includes(`\`${message}\``),
        );
      if (!found) {
        fail(
          `${document} has no \`${code}\` row with the exact message \`${message}\` from src; copy the message verbatim`,
        );
      }
    });
  });
}

checkReadmeLayout();
checkReadmeAgentsAndUse();
checkReadmeTop();
checkReadmeEnd();
checkReadmeReferences();
checkReadmeLinkTexts();
checkCodeBlocks();
const packed = packedFiles();
checkPackedLinks(packed);
checkRetiredDomain(packed);
checkLlmsSummary();
checkLlmsLinks();
const exported = publicExports();
checkExports(exported);
const methods = checkMethods();
checkEntryDocumentation();
const sources = sourceFiles("src");
const codes = checkErrorCodes(sources);
const messages = errorMessages(sources);
checkErrorMessages(messages);

if (problems.length > 0) {
  problems.forEach((problem) => {
    console.error(`FAIL ${problem}`);
  });
  process.exitCode = 1;
} else {
  console.info(
    `PASS docs: ${SECTIONS.length} sections, ${exported.size} exports, ${methods.length} methods, ${codes.size} error codes, ${messages.length} error messages`,
  );
}
