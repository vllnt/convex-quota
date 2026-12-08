import { execFileSync } from "node:child_process";
import console from "node:console";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";

import { tsExamples } from "./document-examples.mjs";
import { extractLinks } from "./markdown-links.mjs";

/** @typedef {import("./document-examples.mjs").Example} Example */
/** @typedef {import("./document-examples.mjs").Shape} Shape */

const root = process.cwd();
const temporary = mkdtempSync(join(tmpdir(), "quota-pack-"));

/**
 * @param {string} command
 * @param {string[]} arguments_
 * @param {string} [cwd]
 */
const run = (command, arguments_, cwd = root) =>
  execFileSync(command, arguments_, { cwd, stdio: "inherit" });

/**
 * Every non-URL llms.txt link must be "./path" to a file inside the tarball.
 *
 * @param {string} packed
 */
function checkLlmsLinks(packed) {
  const links = extractLinks(readFileSync(join(packed, "llms.txt"), "utf8"))
    .map((link) => link.split("#")[0] ?? "")
    .filter((link) => link && !/^[a-z][a-z\d+.-]*:/i.test(link));
  const broken = links.filter((link) => {
    const target = resolve(packed, link);
    return (
      !link.startsWith("./") ||
      relative(packed, target).startsWith("..") ||
      !existsSync(target) ||
      !statSync(target).isFile()
    );
  });
  if (links.length === 0 || broken.length > 0)
    throw new Error(
      `llms.txt relative links missing from tarball: ${broken.join(", ") || "none found"}`,
    );
}

/** Installs the tarball and the dev packages the checks import into `temporary`. */
function linkDependencies() {
  mkdirSync(join(temporary, "node_modules/@vllnt"), { recursive: true });
  symlinkSync(
    join(temporary, "package"),
    join(temporary, "node_modules/@vllnt/convex-quota"),
  );
  [
    "convex",
    "convex-test",
    "vite",
    "vitest",
    "@vllnt/convex-idempotency",
  ].forEach((dependency) => {
    symlinkSync(
      resolve(root, "node_modules", dependency),
      join(temporary, "node_modules", dependency),
    );
  });
}

/** A consumer file that imports every entry point of the tarball. */
const CHECK_TS = `/// <reference types="vite/client" />
import { Quota } from '@vllnt/convex-quota';
import component from '@vllnt/convex-quota/convex.config';
import type { ComponentApi } from '@vllnt/convex-quota/_generated/component.js';
import { register } from '@vllnt/convex-quota/test';
import { convexTest } from 'convex-test';
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
const host = defineSchema({ unrelated: defineTable({ value: v.string() }) });
register(convexTest(host, {}));
declare const api: ComponentApi;
new Quota(api);
void component;
`;

/** A strict consumer resolves the shipped TypeScript sources under both resolution modes. */
function typeCheckConsumer() {
  writeFileSync(join(temporary, "check.ts"), CHECK_TS);
  writeFileSync(
    join(temporary, "package.json"),
    JSON.stringify({ type: "module" }),
  );
  [
    ["ESNext", "Bundler"],
    ["NodeNext", "NodeNext"],
  ].forEach(([module = "", moduleResolution = ""]) => {
    run(
      resolve(root, "node_modules/.bin/tsc"),
      [
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--exactOptionalPropertyTypes",
        "--module",
        module,
        "--moduleResolution",
        moduleResolution,
        "--target",
        "ES2024",
        "--skipLibCheck",
        "check.ts",
      ],
      temporary,
    );
  });
}

/** Every runtime entry point loads in plain Node; the types-only and .ts entries are covered by tsc. */
function loadRuntimeEntries() {
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "import { Quota } from '@vllnt/convex-quota';",
        "if (typeof Quota !== 'function') throw Error('Missing Quota');",
        "for (const entry of ['@vllnt/convex-quota/convex.config', '@vllnt/convex-quota/convex.config.js']) {",
        "  const { default: config } = await import(entry);",
        "  if (typeof config !== 'object' || config === null) throw Error(`${entry} default export is not an object`);",
        "}",
        "import.meta.resolve('@vllnt/convex-quota/package.json');",
      ].join("\n"),
    ],
    temporary,
  );
}

/**
 * `convex/_generated/api.ts` of the example app: typed from the example
 * modules, with the mounts the docs use.
 *
 * @param {string[]} modules
 */
function generatedApi(modules) {
  return [
    'import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";',
    'import { anyApi, componentsGeneric } from "convex/server";',
    'import type { ComponentApi as IdempotencyApi } from "@vllnt/convex-idempotency/_generated/component";',
    'import type { ComponentApi } from "@vllnt/convex-quota/_generated/component";',
    ...modules.map(
      (module, index) => `import type * as m${index} from "../${module}.js";`,
    ),
    `type Modules = { ${modules.map((module, index) => `"${module}": typeof m${index}`).join("; ")} };`,
    'export const api = anyApi as unknown as FilterApi<ApiFromModules<Modules>, FunctionReference<any, "public">>;',
    'export const internal = anyApi as unknown as FilterApi<ApiFromModules<Modules>, FunctionReference<any, "internal">>;',
    "// The mount names the README and docs/API.md examples use.",
    'export const components = componentsGeneric() as unknown as { quota: ComponentApi<"quota">; webQuota: ComponentApi<"webQuota">; mobileQuota: ComponentApi<"mobileQuota">; idempotency: IdempotencyApi<"idempotency"> };',
    "",
  ].join("\n");
}

const GENERATED_SERVER = [
  'import type { DataModelFromSchemaDefinition, MutationBuilder, QueryBuilder, ActionBuilder } from "convex/server";',
  'import { actionGeneric, internalActionGeneric, internalMutationGeneric, internalQueryGeneric, mutationGeneric, queryGeneric } from "convex/server";',
  'import type schema from "../schema.js";',
  "type DataModel = DataModelFromSchemaDefinition<typeof schema>;",
  'export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;',
  'export const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;',
  'export const query = queryGeneric as QueryBuilder<DataModel, "public">;',
  'export const internalQuery = internalQueryGeneric as QueryBuilder<DataModel, "internal">;',
  'export const action = actionGeneric as ActionBuilder<DataModel, "public">;',
  'export const internalAction = internalActionGeneric as ActionBuilder<DataModel, "internal">;',
  "",
].join("\n");

const APP_TSCONFIG = JSON.stringify({
  compilerOptions: {
    exactOptionalPropertyTypes: true,
    lib: ["ES2022", "DOM"],
    module: "ESNext",
    moduleResolution: "Bundler",
    noEmit: true,
    skipLibCheck: true,
    strict: true,
    target: "ES2022",
    types: ["vite/client"],
  },
  include: ["convex/**/*.ts"],
});

/**
 * The app modules the generated `api` lists: every example file except tests,
 * the schema and the component configs.
 *
 * @param {Map<string, Example>} files
 */
const apiModules = (files) =>
  [...files.keys()]
    .filter(
      (path) =>
        !/\.test\.tsx?$/.test(path) &&
        !/^convex\/(?:schema|convex\.config(?:\.\d+)?)\.ts$/.test(path),
    )
    .map((path) => path.slice("convex/".length).replace(/\.tsx?$/, ""));

/**
 * Each documented type must match the same-named export both ways.
 *
 * @param {string[]} names
 */
const shapeChecks = (names) =>
  names
    .map(
      (name) =>
        `type Real${name} = import("@vllnt/convex-quota").${name};\nexport const toReal${name} = (value: ${name}): Real${name} => value;\nexport const fromReal${name} = (value: Real${name}): ${name} => value;`,
    )
    .join("\n");

/**
 * Writes the example files, the type-shape checks and the stubs into the app.
 * Returns each generated file's doc block.
 *
 * @param {string} app
 * @param {Map<string, Example>} files
 * @param {Shape[]} shapes
 * @returns {Map<string, { doc: string, line: number }>}
 */
function writeExampleApp(app, files, shapes) {
  /**
   * @param {string} path
   * @param {string} text
   */
  const write = (path, text) => {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), text);
  };
  files.forEach(({ body }, path) => {
    write(path, `${body}\n`);
  });
  if (!files.has("convex/schema.ts"))
    write(
      "convex/schema.ts",
      'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    );
  const origins = new Map(
    [...files].map(([path, { doc, line }]) => [path, { doc, line }]),
  );
  shapes.forEach(({ body, doc, line, names }, index) => {
    const path = `convex/shape_${index}.ts`;
    write(path, `${body}\n${shapeChecks(names)}\n`);
    origins.set(path, { doc, line });
  });
  write("convex/_generated/api.ts", generatedApi(apiModules(files)));
  write("convex/_generated/server.ts", GENERATED_SERVER);
  write("tsconfig.json", APP_TSCONFIG);
  return origins;
}

/**
 * Type-checks the app; on failure, points each error at the doc line it came from.
 *
 * @param {string} app
 * @param {Map<string, { doc: string, line: number }>} origins
 */
function compileApp(app, origins) {
  // The app resolves packages from the consumer project one level up.
  try {
    execFileSync(
      resolve(root, "node_modules/.bin/tsc"),
      ["--project", join(app, "tsconfig.json")],
      { cwd: app, encoding: "utf8", stdio: "pipe" },
    );
  } catch (error) {
    const stdout =
      error instanceof Error && "stdout" in error ? error.stdout : undefined;
    const output = String(stdout).replaceAll(
      /^(convex\/[\w./-]+\.tsx?)\((\d+),(\d+)\)/gm,
      (
        raw,
        /** @type {string} */ path,
        /** @type {string[]} */ ...position
      ) => {
        const origin = origins.get(path);
        const [line = "", column = ""] = position;
        return origin
          ? `${origin.doc}:${origin.line + Number(line)}:${column} (${path})`
          : raw;
      },
    );
    throw new Error(
      `The TypeScript examples in README.md or docs/API.md do not type-check against the packed package; fix the example (or the exported name it uses) and rerun pnpm check:pack:\n${output}`,
    );
  }
}

/**
 * Compile every TypeScript block of the packed README.md and docs/API.md as a
 * file of a host app that installed the tarball. `convex/_generated` is a small
 * stub typed from the example modules and the mounts the docs use. Type-shape
 * blocks (`type ConsumeResult = ...`) must match the exported type both ways.
 *
 * @param {string} packed
 */
function checkDocumentExamples(packed) {
  const documents = ["README.md", "docs/API.md"].map((document) => ({
    doc: document,
    text: readFileSync(join(packed, document), "utf8"),
  }));
  const { files, problems, shapes } = tsExamples(documents);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  const app = join(temporary, "app");
  compileApp(app, writeExampleApp(app, files, shapes));
  return files.size + shapes.length;
}

try {
  run("pnpm", ["build"]);
  run("pnpm", ["pack", "--pack-destination", temporary]);
  const archive = readdirSync(temporary).find((name) => name.endsWith(".tgz"));
  if (!archive) throw new Error("Missing tarball");
  run("tar", ["-xzf", join(temporary, archive), "-C", temporary]);
  const packed = join(temporary, "package");
  // Coding agents read these from node_modules; a missing file must fail CI.
  const required = [
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "llms.txt",
    "docs/API.md",
    "dist/client/index.js",
    "dist/client/index.d.ts",
    "dist/component/convex.config.js",
    "src/test.ts",
  ];
  const missing = required.filter((file) => !existsSync(join(packed, file)));
  if (missing.length > 0)
    throw new Error(`Tarball is missing required files: ${missing.join(", ")}`);
  checkLlmsLinks(packed);
  linkDependencies();
  typeCheckConsumer();
  loadRuntimeEntries();
  const examples = checkDocumentExamples(packed);
  console.info(
    `PASS packed files, llms.txt links, runtime exports, unrelated-host test helper typing and ${examples} doc examples`,
  );
} finally {
  rmSync(temporary, { force: true, recursive: true });
}
