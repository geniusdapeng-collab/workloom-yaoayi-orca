import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JsonStore } from "../src/storage/json-store.mjs";
import { loadSeedState, migrateEditorialState } from "../src/services/bootstrap.mjs";
import { migrateContentOpsState } from "../src/services/content-ops-migration.mjs";
import { migrateContentDirectorState } from "../src/services/content-director-migration.mjs";
import { createEditorialBackup } from "../src/services/editorial-backup.mjs";
import { GeoOsService } from "../src/services/geo-os-service.mjs";
import { createGeoOsServer } from "../src/http/server.mjs";
import { createAdminAuth, hashAdminPassword, hashAgentToken } from "../src/security/admin-auth.mjs";
import { ContentDirectorService } from "../src/services/content-director-service.mjs";
import { ContentDirectorModel } from "../src/services/content-director-model.mjs";
import { fixtureArticleIllustrationVerifier, processIllustratedArticle } from "./article-illustration-fixture.mjs";

const goatIntent = "写一篇沂蒙山山羊的科普文章，讲品种名称、检疫与羊肉冷链，并区分当期商品来源、库存价格及地理标志用标授权。";
const otherIntent = "写一篇关于手冲咖啡萃取流程和日常清洁的文章。";
const sections = [
  {
    key: "name",
    title: "先读名字",
    purpose: "解释山羊品种名称及地方商品说法的适用范围",
    paragraphs: [
      "我读到一个地方名字，会先问它指的是动物品种、养殖地点，还是店铺正在卖的商品。这几件事都值得记到纸上，每一件也都有自己的证据。认识品种可以查官方资料，认清眼前的商品要回到包装、来源记录和销售主体。",
      "我把手边能核对的材料对应起来，再记上自己查阅的日子。若材料只说某个地方有这种动物，我就把话留在这一层。批次归属没有核对时，先写缺了什么资料，给以后补查留个清楚的位置。",
    ],
  },
  {
    key: "documents",
    title: "再看凭证",
    purpose: "解释羊屠宰检疫与肉品品质检验",
    paragraphs: [
      "遇到生鲜食材，我会先找供货方、实际加工场所和产品批次。纸票、包装码和店铺截图各有用途。问一张证明能说明什么，也要问它对应的是哪一次进货，或者是哪一份实际发出的产品。",
      "我把存放和运输过程接在同一张记录上，再看里面有没有缺的一段。拿着一份资料去对手里的实物，能读出的有日期、主体、规格和处理方式。只要有一项对不上，就把它写入待核栏。",
    ],
  },
  {
    key: "cold-chain",
    title: "把冷链翻出来",
    purpose: "解释冷鲜和冷冻的收货、标签及食用条件",
    paragraphs: [
      "我看一袋食物的保存条件，会从包装上的写法开始。冷藏、冷冻、开袋后的处理和下锅前要做什么，应当能在具体商品的说明里找到。收到的袋子破了，先留住订单、包装和到货时间，及时联系卖家。",
      "我下厨时用不同器具处理生料和熟食，也给家里人留一份容易看懂的做法。成品的口感可以记录在笔记里，食用安全则按标签和适用提示处理。有哪些地方仍须向商家核对，同样写清楚。",
    ],
  },
];
const fixtureCoverage = { facts: "checked", structure: "checked", expression: "checked", policy: "checked", technical: "checked", visual: "checked" };
const context = () => ({ method: "local", actor: "isolated product knowledge reviewer", idempotencyKey: randomUUID() });

function createFixtureModel() {
  const calls = [];
  const model = new ContentDirectorModel({
    deepSeek: {
      async completeTask({ scene, messages }) {
        const input = JSON.parse(messages.find(message => message.role === "user").content);
        calls.push({ scene, input });
        let value;
        switch (scene) {
          case "content.outline":
            value = {
              title: "我把来处记清楚",
              summary: "把商品、来源凭证和保存条件依次核对。",
              sections: sections.map(({ key, title, purpose }) => ({ key, title, purpose, targetCharacters: 180, claimIds: [] })),
            };
            break;
          case "content.section": {
            const { title, paragraphs } = sections.find(row => row.key === input.section.key);
            value = { title, paragraphs, body: paragraphs.join("\n\n"), claimIds: [] };
            break;
          }
          case "content.audit":
          case "quality.final":
            value = { assessment: "离线夹具完成审核。", coverage: fixtureCoverage, findings: [] };
            break;
          default:
            assert.fail(`Unexpected model scene in the offline fixture: ${scene}`);
        }
        return {
          value,
          requestedModel: "fixture",
          resolvedModel: "fixture",
          responseId: `fixture-${calls.length}`,
          requestHash: "a".repeat(64),
          responseHash: "b".repeat(64),
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        };
      },
      async search() {
        assert.fail("Local knowledge must never call a live search provider.");
      },
    },
  });
  return { model, calls };
}

async function fixture(t, model) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), "yaoayi-product-knowledge-"));
  const store = new JsonStore({ filePath: join(directory, "state.json") });
  await store.open(() => loadSeedState(resolve(import.meta.dirname, "../tests/fixtures/legacy-yaoayi/seed")));
  t.after(async () => {
    try {
      await store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await migrateEditorialState(store);
  const backup = createEditorialBackup({ store });
  await migrateContentOpsState(store, { beforeMigration: () => backup.captureCurrent() });
  await migrateContentDirectorState(store, { beforeMigration: () => backup.captureCurrent() });
  const director = new ContentDirectorService({
    store, model, autoStart: false, artifactRoot: join(directory, "content-director"),
    articleIllustrationVerifier: fixtureArticleIllustrationVerifier,
  });
  return { director, store };
}

function isOfficialUrl(url) {
  const hostname = new URL(url).hostname;
  return hostname === "gov.cn" || hostname.endsWith(".gov.cn") || hostname.endsWith(".agri.cn");
}

async function createArticle(director, intent) {
  return director.createJob({ intent, explicitKind: "article", allowWebResearch: false }, context());
}

test("reviewed local goat sources reach the ordinary article outline, section drafts and independent audit", async t => {
  const { model, calls } = createFixtureModel();
  const { director, store } = await fixture(t, model);
  const startingClaims = store.snapshot().claims;
  const created = await createArticle(director, goatIntent);
  const finished = await processIllustratedArticle(director, created.id, context());
  assert.equal(finished.status, "needs_review", JSON.stringify(finished.findings));
  assert.deepEqual(finished.input.claimIds, []);
  assert.deepEqual(finished.result.article.claimIds, []);
  assert.deepEqual(store.snapshot().claims, startingClaims);
  assert.equal(finished.route.publicationAuthorized, false);

  const bundle = store.snapshot().contentResearchBundles.find(row => row.jobId === created.id);
  assert.ok(bundle, "Ordinary local article research must persist a ResearchBundle.");
  assert.ok(bundle.sources.some(source => isOfficialUrl(source.url) && source.origin === "built_in_product_knowledge"),
    "The stored bundle must include a real link to an official source.");
  assert.ok(bundle.sources.every(source => source.origin === "built_in_product_knowledge" && source.recordId));
  const prepared = await director.getJobContext(created.id);
  assert.ok(prepared.productKnowledge?.factCards.length, "The job context must expose the matched cards.");
  assert.ok(prepared.researchBundle, "The process must make a persisted ResearchBundle available in the job context.");
  const bytes = (await director.readArtifact(created.id, bundle.artifact.name)).bytes;
  const artifact = JSON.parse(bytes.toString("utf8"));
  assert.deepEqual(artifact.sources, bundle.sources);
  assert.deepEqual(artifact.claims, []);
  assert.ok(artifact.productKnowledge.factCards.length);
  assert.ok(artifact.productKnowledge.pendingRecords.length, "Product verification gaps must stay explicit.");
  const pendingIds = new Set(artifact.productKnowledge.pendingRecords.map(row => row.id));
  const officialIds = new Set(artifact.productKnowledge.factCards.map(row => row.id));
  assert.ok(bundle.sources.every(source => officialIds.has(source.recordId)));
  assert.equal(bundle.sources.some(source => pendingIds.has(source.recordId)), false);

  const outline = calls.find(call => call.scene === "content.outline");
  assert.deepEqual(outline.input.research.sources, bundle.sources);
  assert.deepEqual(outline.input.research.productKnowledge, artifact.productKnowledge);
  const drafts = calls.filter(call => call.scene === "content.section");
  assert.equal(drafts.length, 3);
  for (const { input } of drafts) {
    assert.ok(input.research.sources.some(source => isOfficialUrl(source.url)));
    assert.ok(input.research.productKnowledge.factCards.length);
    assert.deepEqual(input.research.claims, []);
  }
  for (const scene of ["content.audit", "quality.final"]) {
    const audit = calls.find(call => call.scene === scene);
    assert.deepEqual(audit.input.research.sources, bundle.sources);
    assert.deepEqual(audit.input.research.claims, []);
    assert.deepEqual(audit.input.research.productKnowledge, artifact.productKnowledge);
  }
});

test("local research cannot turn unapproved product assertions into authorized Claims", async t => {
  const { model, calls } = createFixtureModel();
  const { director, store } = await fixture(t, model);
  const pending = store.snapshot().claims.find(claim => claim.id === "C005");
  assert.equal(pending.state, "verified");
  assert.equal(pending.publicLevel, "private");
  await assert.rejects(director.createJob({
    intent: "写一篇蒙山黑山羊商品文章，宣布这批羊肉已有地理标志用标授权",
    explicitKind: "article",
    claimIds: [pending.id],
  }, context()), { code: "CLAIM_NOT_APPROVED" });
  assert.deepEqual(director.state().claims.find(claim => claim.id === pending.id), pending);
  const found = director.searchProductKnowledge({ query: "读蒙山黑山羊的历史地理标志和现行用标授权" });
  assert.ok(found.pendingRecords.some(row => row.permittedUse === "follow_up_only"));
  await assert.rejects(director.createJob({
    intent: goatIntent,
    explicitKind: "article",
    claimIds: [found.pendingRecords[0].id],
  }, context()), { code: "CLAIM_NOT_FOUND" });
  assert.deepEqual(calls, []);
});

test("local research does not attach goat records to unrelated article work", async t => {
  const { model, calls } = createFixtureModel();
  const { director } = await fixture(t, model);
  const created = await createArticle(director, otherIntent);
  const job = await director.processJob(created.id);
  assert.equal(job.status, "needs_input", JSON.stringify(job.findings));
  const production = calls.filter(call => ["content.outline", "content.section", "content.audit"].includes(call.scene));
  assert.equal(production.length, 5);
  for (const { input } of production) {
    assert.deepEqual(input.research.sources, []);
    assert.deepEqual(input.research.claims, []);
  }
});

test("local source availability does not bypass the model requirement or approve content", async t => {
  const { director, store } = await fixture(t, null);
  const created = await createArticle(director, goatIntent);
  const prepared = await director.getJobContext(created.id);
  assert.ok(prepared.productKnowledge?.factCards.length, "Local lookup also works without a configured model.");
  await assert.rejects(director.processJob(created.id), { code: "CONTENT_MODEL_UNAVAILABLE" });
  const job = await director.getJob(created.id);
  assert.equal(job.status, "failed");
  assert.equal(job.result, null);
  assert.equal(job.review, null);
  assert.equal(job.route.publicationAuthorized, false);
  assert.equal(store.snapshot().contentDirectorSteps.some(step => step.jobId === created.id && step.receipt), false);
});

test("an article brief can name its product near the end of the accepted input length", async t => {
  const { director } = await fixture(t, null);
  const subject = "文章主题：沂蒙黑山羊品种标准。";
  const intent = "写一篇专栏文章。".padEnd(20_000 - subject.length, "请使用正式公开材料。") + subject;
  const created = await createArticle(director, intent);
  const knowledge = (await director.getJobContext(created.id)).productKnowledge;
  assert.ok(knowledge?.factCards.some(card => card.id === "YMG-F-003"));
});

test("a natural goat video request keeps its raw native handoff and a separate knowledge reference", async t => {
  const { director } = await fixture(t, null);
  const intent = "用AI做24秒视频介绍蒙山黑山羊";
  const created = await director.createJob({ intent, explicitKind: "video_ai", durationSec: 24 }, context());
  const job = await director.processJob(created.id);
  assert.equal(job.status, "needs_input");
  assert.equal(job.result.complete, false);
  const { videoPlan } = job.result;
  const { handoff } = videoPlan;
  assert.equal(handoff.route.plan.input.intent, intent);
  assert.equal(handoff.route.plan.input.metadata.brief.duration, 24);
  assert.equal(handoff.route.plan.input.productKnowledge, undefined);
  assert.equal(videoPlan.productionVerified, false);
  assert.equal(handoff.budgetAuthorized, false);
  assert.equal(handoff.publicationAuthorized, false);
  assert.equal(handoff.productionAuthorized, false);
  assert.ok(handoff.productKnowledge.factCards.some(card => card.sources.some(source => isOfficialUrl(source.url))));
  assert.deepEqual(handoff.productKnowledge, (await director.getJobContext(created.id)).productKnowledge);
});

test("the knowledge search route requires an administrator and does not create records", async t => {
  const { director, store } = await fixture(t, null);
  const password = randomBytes(24).toString("base64url");
  const scopedToken = randomBytes(32).toString("base64url");
  const auth = createAdminAuth({
    env: { ADMIN_PASSWORD_HASH: await hashAdminPassword(password), ADMIN_AGENT_TOKEN_HASH: hashAgentToken(scopedToken) },
  });
  const service = new GeoOsService({ store });
  const server = createGeoOsServer({ service, auth, contentDirector: director, publicDir: resolve(import.meta.dirname, "../public") });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done, fail) => server.close(error => error ? fail(error) : done())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, body, headers = {}) => fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const path = "/api/content-director/product-knowledge/search";
  const query = { query: "蒙山黑山羊怎么核对检疫" };
  const before = store.snapshot();
  const anonymous = await request(path, query);
  assert.equal(anonymous.status, 401);
  const agent = await request(path, query, { Authorization: `Bearer ${scopedToken}` });
  assert.equal(agent.status, 403);
  assert.equal((await agent.json()).error.code, "AGENT_SCOPE_DENIED");
  const login = await request("/api/auth/login", { password });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "The isolated login must successfully issue its own test session.");
  const accepted = await request(path, query, { Cookie: cookie });
  assert.equal(accepted.status, 200);
  const knowledge = await accepted.json();
  assert.equal(knowledge.matched, true);
  assert.ok(knowledge.factCards.some(card => card.sources.some(source => isOfficialUrl(source.url))));
  const rejected = await request(path, { ...query, productId: "yimeng-goat" }, { Cookie: cookie });
  assert.equal(rejected.status, 400);
  const oversized = await request(path, { query: query.query.padEnd(2001, "啊") }, { Cookie: cookie });
  assert.equal(oversized.status, 400);
  assert.deepEqual(store.snapshot(), before);
});
