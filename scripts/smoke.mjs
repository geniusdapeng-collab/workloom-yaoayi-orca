import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createYaoAyiApplication } from "../src/application.mjs";

const directory = await mkdtemp(join(await realpath(tmpdir()), "yaoayi-orca-smoke-"));
const env = {
  ENABLE_MEDIA_RENDER: "false",
  DATA_FILE: join(directory, "state.json"),
  GEO_ENGINE_DB: join(directory, "geo.sqlite"),
  PUBLIC_WEBSITE: "1",
};
const open = overrides => createYaoAyiApplication({ env: { ...env, ...overrides }, logger: {} });
const read = async (base, path) => {
  const response = await fetch(base + path);
  assert.equal(response.status, 200, path);
  return response.json();
};
const listen = async app => `http://127.0.0.1:${(await app.listen({ port: 0 })).port}`;
let app;
try {
  app = await open();
  let base = await listen(app);
  assert.equal(app.finalContentBackup, null);
  const data = await read(base, "/api/bootstrap");
  for (const collection of ["accounts", "claims", "content", "contentBank", "queries", "publications", "interactions", "observations", "mediaJobs", "publicExports"]) {
    assert.deepEqual(app.store.snapshot()[collection], [], collection);
  }
  assert.equal(data.entity.nameEn, "Yao Ayi");
  const geo = await read(base, "/api/geo/engine/summary");
  assert.equal(geo.case.id, "yaoayi-yimeng-coffee-courtyard");
  assert.equal(geo.totalQueries, 0);
  assert.deepEqual(await read(base, "/api/media/jobs"), []);
  for (const path of ["/admin", "/zh", "/en"]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.match(await response.text(), /姚阿姨|Yao Ayi/);
  }
  const post = text => fetch(base + "/api/geo/queries", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }),
  });
  assert.ok((await post("")).status >= 400);
  const created = await post("沂蒙山的春茶，如何保存？ & <离线验收>");
  assert.equal(created.status, 201);
  const query = await created.json();
  assert.equal((await read(base, "/api/geo/engine/summary")).totalQueries, 1);
  await app.stop();
  app = null;

  const input = join(directory, "private");
  await mkdir(input, { mode: 0o700 });
  const queries = join(input, "queries.json");
  await writeFile(queries, JSON.stringify([query, query]), { mode: 0o600 });
  app = await open({ YAOAYI_ORCA_INPUT_DIR: input });
  base = await listen(app);
  assert.deepEqual(await read(base, "/api/geo/queries"), [query]);
  await app.stop();
  app = null;

  const second = { DATA_FILE: join(directory, "independent.json"), GEO_ENGINE_DB: join(directory, "independent.sqlite"), YAOAYI_ORCA_INPUT_DIR: input };
  await assert.rejects(open(second), /unique IDs/);
  await writeFile(queries, JSON.stringify([query]));
  app = await open(second);
  base = await listen(app);
  assert.deepEqual(await read(base, "/api/geo/queries"), [query]);
  assert.equal((await read(base, "/api/geo/engine/summary")).totalQueries, 1);
  console.log("ORCA smoke passed: empty state, public/admin routes, query validation, restart and private import.");
} finally {
  try { await app?.stop(); }
  finally { await rm(directory, { recursive: true, force: true }); }
}
