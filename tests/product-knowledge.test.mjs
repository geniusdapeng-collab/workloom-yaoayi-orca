import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createProductKnowledgeIndex, ProductKnowledgeError } from "../src/domain/product-knowledge.mjs";

const jsonl = await readFile(new URL("../data/knowledge/yimeng-goat.jsonl", import.meta.url), "utf8");
const index = createProductKnowledgeIndex(jsonl);
const records = jsonl.trim().split(/\r?\n/u).map(line => JSON.parse(line));
const all = result => [...result.factCards, ...result.referencePassages, ...result.pendingRecords];
const seed = id => structuredClone(records.find(row => row.id === id));

test("repository knowledge uses fixed version and SHA-256 of its input bytes", () => {
  const digest = createHash("sha256").update(jsonl).digest("hex");
  const result = index.search({ query: "沂蒙山山羊" });
  assert.equal(index.version, "yaoayi-product-knowledge/v1");
  assert.equal(index.corpusDigest, digest);
  assert.equal(result.version, index.version);
  assert.equal(result.corpusDigest, digest);
  assert.equal(result.productId, "yimeng-goat");
  assert.equal(result.matched, true);
  assert.ok(result.factCards.length > 0);
  assert.ok(result.referencePassages.length > 0);

  const alternate = createProductKnowledgeIndex(jsonl.endsWith("\n") ? jsonl.slice(0, -1) : jsonl + "\n");
  assert.notEqual(alternate.corpusDigest, digest);
  assert.deepEqual(alternate.search({ query: "沂蒙山山羊" }).factCards, result.factCards);
});

test("historic designation, breed and Yiyuan keep their separate evidence", () => {
  const protection = index.search({ query: "沂蒙黑山羊列入国家级畜禽遗传资源保护名录了吗" }).factCards
    .find(record => record.id === "YMG-F-001");
  const original = seed("YMG-F-001");
  assert.equal(protection.text, original.text);
  assert.equal(protection.scope, original.scope);
  assert.equal(protection.permittedUse, "general_fact_with_scope");
  assert.equal(protection.sources[0].organization, original.sources[0].organization);
  assert.equal(protection.sources[0].locator, original.sources[0].locator);

  const historical = index.search({ query: "蒙山黑山羊的第五个县是哪一个" });
  assert.ok(historical.factCards.some(record => record.id === "YMG-F-008" && record.scope.includes("第五县")));
  assert.ok(historical.factCards.every(record => !record.text.includes("沂源黑山羊")));
  assert.ok(index.search({ query: "沂蒙山羊不是沂源黑山羊吗" }).referencePassages
    .some(record => record.text.includes("沂源黑山羊")));

  const comparisons = index.search({ query: "写一篇知识解说，讲清沂蒙黑山羊品种和蒙山黑山羊历史地理标志，用官方来源，说明它们各自能证明什么" });
  assert.ok(comparisons.factCards.some(record => record.id === "YMG-F-002"));
  assert.ok(comparisons.factCards.some(record => record.id === "YMG-F-005"));
  assert.ok(index.search({ query: "帮我写一篇介绍沂蒙山山羊的公众号文章" }).factCards.some(record => record.id === "YMG-F-002"));
});

test("natural video and oral briefs retrieve an overview while explicit standards remain anchored", () => {
  for (const query of ["用AI做24秒视频介绍蒙山黑山羊", "做一条45秒真人口播稿介绍沂蒙黑山羊"]) {
    const result = index.search({ query });
    assert.ok(result.factCards.length > 0);
    assert.ok(result.referencePassages.length > 0);
    assert.ok(result.factCards.every(record => !record.text.includes("生成合成内容")));
    assert.deepEqual(result.pendingRecords, []);
  }
  for (const query of [
    "写一篇沂蒙黑山羊品种标准 NY/T 4943-2025 的文章",
    "写一篇知识解说，讲清沂蒙黑山羊的品种标准，引用官方来源并说明适用范围",
  ]) assert.equal(index.search({ query }).factCards[0]?.id, "YMG-F-003");
});

test("attributed descriptions, conditional rules, literary passages and pending data stay distinct", () => {
  const trademark = index.search({ query: "蒙山黑山羊的证明商标注册人是哪家" });
  assert.ok(!trademark.factCards.some(record => record.id === "YMG-F-006"));
  assert.ok(trademark.referencePassages.some(record => record.id === "YMG-F-010" && record.permittedUse === "attributed_context_only"));
  assert.ok(trademark.pendingRecords.some(record => record.id === "YMG-F-009" && record.permittedUse === "follow_up_only"));

  const coat = index.search({ query: "沂蒙黑山羊是不是全黑" });
  assert.ok(coat.referencePassages.some(record => record.text.includes("棕红") && record.permittedUse === "context_only"));
  assert.deepEqual(coat.pendingRecords, []);
  const rule = index.search({ query: "沂蒙山山羊用人工智能生成合成内容怎么标识" }).factCards.find(record => record.id === "YMG-F-019");
  assert.equal(rule.permittedUse, "conditional_reference");
  assert.equal(rule.scope, seed("YMG-F-019").scope);

  const offer = index.search({ query: "沂蒙山山羊在售库存多少，多少钱" });
  assert.ok(offer.pendingRecords.some(record => record.id === "YMG-F-020"));
  assert.ok(offer.factCards.every(record => record.status === "official_fact" || record.status === "conditional_rule"));
  for (const record of all(offer)) assert.equal(record.productClaimApproval, "requires_batch_evidence_and_review");
});

test("short questions need a scoped product and unrelated requests cannot yield speculative information", () => {
  for (const params of [
    null,
    { query: "" },
    { query: "这一批货怎么追溯" },
    { query: "蒙山板栗产地范围", productId: "yimeng-goat" },
    { query: "沂蒙山山羊的资料", productId: "unknown" },
    { query: "姚阿姨去做沂蒙煎饼" },
  ]) assert.equal(index.search(params).matched, false);
  assert.ok(index.search({ query: "这一批货怎么追溯", productId: "yimeng-goat" }).referencePassages
    .some(record => record.topicPath.some(title => title.includes("批次追溯"))));
  const thaw = index.search({ query: "怎么解冻", productId: "yimeng-goat" });
  assert.ok(thaw.referencePassages.some(record => record.topicPath.some(title => title.includes("解冻"))));
  assert.deepEqual(thaw.pendingRecords, []);

  for (const query of ["做一个关于沂蒙山山羊微信支付二维码配置的教程", "沂蒙山山羊的麻醉手术麻醉剂量"]) {
    const result = index.search({ query });
    assert.deepEqual(all(result), []);
    assert.match(result.limitations.at(-1), /没有检索到/u);
  }
});

test("explicit exclusion clauses remove entities and topics while comparison remains searchable", () => {
  for (const query of [
    "写一篇只介绍蒙阴蜜桃的文章，不要提蒙山黑山羊的检疫和冷链",
    "帮我写30秒口播介绍八宝豆豉，不涉及沂蒙黑山羊品种标准和地理标志",
    "写一篇八宝豆豉文章（不要提蒙山黑山羊、沂源黑山羊）",
    "只讲自家晚饭不要写蒙山黑山羊",
  ]) {
    assert.equal(index.search({ query }).matched, false, query);
    assert.equal(index.search({ query, productId: "yimeng-goat" }).matched, false, query);
  }
  const comparison = index.search({ query: "沂蒙黑山羊不是蒙山黑山羊，两者区别" });
  assert.ok(comparison.factCards.some(record => record.id === "YMG-F-002"));
  assert.ok(comparison.factCards.some(record => record.id === "YMG-F-005"));
  const overview = index.search({ query: "写沂蒙黑山羊科普，不要谈价格" });
  assert.ok(overview.factCards.length > 0);
  assert.deepEqual(overview.pendingRecords, []);
  assert.ok(index.search({ query: "不要讲蒙山黑山羊的地标但要介绍沂蒙黑山羊" }).factCards.some(record => record.id === "YMG-F-002"));
});

test("explicit exclusions also keep restricted subjects out of selected records", () => {
  const overview = index.search({ query: "写沂蒙山山羊科普，不要提蒙山黑山羊" });
  assert.ok(overview.factCards.some(record => record.id === "YMG-F-002"));
  assert.ok(all(overview).every(record => !record.text.includes("蒙山黑山羊")));

  const video = index.search({ query: "用AI做24秒视频介绍蒙山黑山羊，不要提地标" });
  assert.equal(video.matched, true);
  assert.ok(all(video).every(record => !/地理标志|地标|用标|第1763号|AGI2012/iu.test(record.text)));
  assert.ok(video.factCards.every(record => !["YMG-F-005", "YMG-F-006", "YMG-F-007", "YMG-F-008"].includes(record.id)));

  const change = index.search({ query: "不要讲沂蒙黑山羊，而是介绍蒙山黑山羊" });
  assert.ok(change.factCards.some(record => record.id === "YMG-F-005"));
  assert.ok(all(change).every(record => !record.text.includes("沂蒙黑山羊")));

  const keepBreed = index.search({ query: "介绍沂蒙黑山羊，不谈沂蒙黑山羊的价格" });
  assert.ok(keepBreed.factCards.some(record => record.id === "YMG-F-002"));
  assert.deepEqual(keepBreed.pendingRecords, []);
});

test("output counts are bounded and returned sources cannot mutate the index", () => {
  const query = "沂蒙山山羊的地理标志和品种沿革，包括保护范围和证明商标";
  const result = index.search({ query, limit: 999 });
  const prior = structuredClone(result);
  assert.ok(all(result).length <= 8);
  assert.equal(new Set(all(result).map(record => record.id)).size, all(result).length);
  assert.deepEqual(all(index.search({ query, limit: 0 })), []);
  assert.equal(all(index.search({ query, limit: 1 })).length, 1);
  for (const record of all(result)) {
    assert.ok(record.text.length <= 1_100);
    assert.ok(record.sources.length <= 5);
    assert.equal(record.sourceCount, record.sources.length + record.additionalSources);
    for (const source of record.sources) {
      assert.ok(source.url.startsWith("https://"));
      assert.deepEqual(Object.keys(source).sort(), ["locator", "organization", "title", "url"]);
    }
  }
  result.factCards.length = 0;
  result.referencePassages[0].topicPath[0] = "modified";
  result.referencePassages[0].sources[0].title = "modified";
  assert.deepEqual(index.search({ query, limit: 999 }), prior);
});

test("invalid dates and JSON, duplicates, untrusted sources and commercial promotion fail validation", () => {
  const record = seed("YMG-F-001");
  const original = JSON.stringify(record);
  const fails = (payload, field) => assert.throws(
    () => createProductKnowledgeIndex(payload),
    error => error instanceof ProductKnowledgeError && error.code === "INVALID_PRODUCT_KNOWLEDGE" &&
      error.details?.field === field,
  );
  fails("", "record");
  fails(original + "\nnot-json", "json");
  fails(original + "\n" + original, "id");
  fails(original.replace('"type":', '"type":"fact_card","type":'), "json");
  fails(JSON.stringify({ ...record, as_of: "2026-02-31" }), "as_of");
  fails(JSON.stringify({ ...record, product_claim_approval: "approved" }), "product_claim_approval");
  fails(JSON.stringify({ ...record, evidence_scope: "section" }), "scope/status");
  fails(JSON.stringify({ ...record, sources: [] }), "sources");

  for (const url of ["https://localhost/x", "https://user:pass@gov.cn/x", "https://www.gov.cn/x?secret=credential"]) {
    const invalidSource = { ...record.sources[0], url };
    fails(JSON.stringify({ ...record, sources: [invalidSource] }), "source.url");
  }
  const offDomain = { ...record.sources[0], url: "https://goat-gov.com/detail" };
  fails(JSON.stringify({ ...record, sources: [offDomain] }), "official sources");
  fails(JSON.stringify({ ...seed("YMG-A-001"), status: "official_fact" }), "scope/status");
});
