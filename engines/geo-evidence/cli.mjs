import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { GeoStore, defaultDatabasePath } from "./lib/store.mjs";
import { GeoEvidenceService } from "./lib/service.mjs";
import { createGeoStudioServer } from "./server.mjs";
import { buildPersonalQueries, PERSONAL_GEO_CASE } from "./personal-case.mjs";

function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      result._.push(item);
      continue;
    }
    const [rawKey, inline] = item.slice(2).split("=", 2);
    const key = rawKey.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (inline !== undefined) {
      result[key] = inline;
      continue;
    }
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      result[key] = next;
      index += 1;
    } else {
      result[key] = true;
    }
  }
  return result;
}

function number(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

function usage() {
  console.log(`GeoEvidence Studio

Usage:
  node engines/geo-evidence/cli.mjs init [--db PATH]
  node engines/geo-evidence/cli.mjs run [--provider fixture|deepseek|deepseek-search|manual-import]
      [--limit 20] [--category brand] [--query-id ID]... [--file answers.jsonl]
      [--concurrency 2] [--db PATH]
  node engines/geo-evidence/cli.mjs articles [--topic selection-guide] [--force]
  node engines/geo-evidence/cli.mjs publish --article-id ID [--channel local|webhook]
      [--webhook-url URL] --approved-by NAME
  node engines/geo-evidence/cli.mjs report [--run-id ID] [--out DIR]
  node engines/geo-evidence/cli.mjs reanalyze --run-id ID
  node engines/geo-evidence/cli.mjs export-queries [--out FILE]
  node engines/geo-evidence/cli.mjs serve [--port 4338] [--host 127.0.0.1]

Notes:
  - Initialize an empty database with --queries-file ABSOLUTE_JSON to load user-provided GEO queries.
  - Explicit fixture initialization requires --fixtures and --db geo-fixture-NAME.sqlite.
  - Real DeepSeek calls require DEEPSEEK_API_KEY in the environment.
  - Fixture results are explicitly labelled and never count as production evidence.
`);
}

function queryIds(args) {
  const values = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === "--query-id" && process.argv[index + 1]) values.push(process.argv[index + 1]);
    if (process.argv[index].startsWith("--query-id=")) values.push(process.argv[index].split("=").slice(1).join("="));
  }
  return values.length ? values : undefined;
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? "help";
const rootDir = resolve(args.root ?? process.cwd());
const dbPath = resolve(args.db ?? defaultDatabasePath(rootDir));

if (command === "help" || args.help) {
  usage();
  process.exit(0);
}

let queries = [];
if (args.fixtures) {
  if (command !== "init" || !args.db || !/[/\\]geo-fixture-[^/\\]+\.sqlite$/.test(dbPath) || args.queriesFile) {
    throw new Error("--fixtures requires init and a dedicated --db geo-fixture-NAME.sqlite.");
  }
  queries = buildPersonalQueries(PERSONAL_GEO_CASE);
}
if (args.queriesFile) {
  if (command !== "init" || typeof args.queriesFile !== "string") throw new Error("--queries-file requires init and a JSON file.");
  queries = JSON.parse(await readFile(resolve(args.queriesFile), "utf8"));
  if (!Array.isArray(queries) || queries.some(query =>
    !query || typeof query.id !== "string" || !query.id.trim() ||
    typeof query.text !== "string" || !query.text.trim() ||
    !["P0", "P1", "P2"].includes(query.priority) ||
    [query.category, query.categoryLabel, query.status, query.source].some(value => typeof value !== "string" || !value.trim())) ||
    new Set(queries.map(query => query.id)).size !== queries.length) {
    throw new Error("GEO queries require unique IDs, text, category, categoryLabel, priority, status and source.");
  }
}
if (command === "serve") {
  const app = createGeoStudioServer({ rootDir, dbPath });
  const host = args.host ?? "127.0.0.1";
  const port = number(args.port, 4338);
  const address = await app.listen({ host, port });
  console.log(`GeoEvidence Studio: http://${host}:${address.port}`);
  console.log(`SQLite: ${app.dbPath}`);
} else {
  const store = new GeoStore(dbPath, { queries });
  const service = new GeoEvidenceService(store, { rootDir });
  try {
    if (command === "init") {
      print({
        database: store.path,
        queryCount: store.listQueries({ limit: 1000 }).length,
        case: PERSONAL_GEO_CASE.id,
      });
    } else if (command === "run") {
      const result = await service.runObservations({
        provider: args.provider ?? "fixture",
        limit: number(args.limit, 20),
        category: args.category,
        queryIds: queryIds(args),
        file: args.file,
        concurrency: number(args.concurrency, 2),
        platform: args.platform,
        model: args.model,
        baseUrl: args.baseUrl,
      });
      print(result);
    } else if (command === "articles") {
      print(service.generateArticles({
        topicIds: args.topic ? [args.topic] : undefined,
        force: Boolean(args.force),
        dataMode: args.dataMode ?? "draft",
      }));
    } else if (command === "publish") {
      if (!args.articleId) throw new Error("publish 需要 --article-id");
      print(await service.publishArticle({
        articleId: args.articleId,
        channel: args.channel ?? "local",
        webhookUrl: args.webhookUrl,
        approvedBy: args.approvedBy,
      }));
    } else if (command === "report") {
      print(await service.writeReport({ runId: args.runId, outDir: args.out }));
    } else if (command === "reanalyze") {
      if (!args.runId) throw new Error("reanalyze 需要 --run-id");
      print(service.reanalyzeRun(args.runId));
    } else if (command === "export-queries") {
      const output = resolve(args.out ?? `${rootDir}/outputs/geo-evidence-studio/future-frontdesk-queries.csv`);
      await mkdir(resolve(output, ".."), { recursive: true });
      const queries = store.listQueries({ limit: 1000 });
      const quote = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
      const csv = [
        ["id", "category", "priority", "risk", "product", "status", "query"],
        ...queries.map((query) => [
          query.id,
          query.category,
          query.priority,
          query.risk,
          query.product ?? "",
          query.status,
          query.text,
        ]),
      ].map((row) => row.map(quote).join(",")).join("\n");
      await writeFile(output, `${csv}\n`, "utf8");
      print({ output, queries: queries.length });
    } else if (command === "summary") {
      print(service.summary({ runId: args.runId }));
    } else {
      usage();
      process.exitCode = 2;
    }
  } finally {
    store.close();
  }
}
