import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { JsonStore } from "../src/storage/json-store.mjs";
import { loadSeedState } from "../src/services/bootstrap.mjs";
import { GeoOsService } from "../src/services/geo-os-service.mjs";
import { createGeoOsServer } from "../src/http/server.mjs";

const rootDir = resolve(import.meta.dirname, "..");
const dataDir = join(rootDir, "tests", "fixtures", "legacy-yaoayi", "seed");
const publicDir = join(rootDir, "public");
const now = () => new Date("2026-10-18T12:00:00.000Z");

async function request(baseUrl, path, options) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options?.headers ?? {}),
    },
  });
  const payload = await response.json();
  return { response, payload };
}

test("HTTP API completes a manual publish flow and keeps fixture receipts blocked", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-api-"));
  const filePath = join(directory, "state.json");
  const store = new JsonStore({ filePath, clock: now });
  await store.open(() => loadSeedState(dataDir));
  const service = new GeoOsService({ store, clock: now });
  const server = createGeoOsServer({ service, publicDir });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const health = await request(baseUrl, "/api/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.payload.summary.accounts, 16);

    const bootstrap = await request(baseUrl, "/api/bootstrap");
    assert.equal(bootstrap.payload.accounts.length, 16);
    assert.equal(bootstrap.payload.contentBank.length, 120);

    const approvedClaim = await request(baseUrl, "/api/claims/C003/approve", {
      method: "POST",
      body: JSON.stringify({
        approvedBy: "姚阿姨",
        publicLevel: "private",
      }),
    });
    assert.equal(approvedClaim.response.status, 200);
    assert.equal(approvedClaim.payload.state, "approved");

    const created = await request(baseUrl, "/api/content", {
      method: "POST",
      body: JSON.stringify({
        title: "API flow test",
        body: "我看，这是一份由已批准项目事实支持的完整内容草稿。",
        contentType: "social_post",
        claimIds: ["C003"],
        platforms: ["GitHub"],
        owner: "姚阿姨",
      }),
    });
    assert.equal(created.response.status, 201);
    const contentId = created.payload.id;

    for (const target of ["fact_check", "approved", "scheduled"]) {
      const transitioned = await request(baseUrl, `/api/content/${contentId}/transition`, {
        method: "POST",
        body: JSON.stringify({
          target,
          actor: "姚阿姨",
          approvedBy: "姚阿姨",
          note: "API integration test",
        }),
      });
      assert.equal(transitioned.response.status, 200);
      assert.equal(transitioned.payload.status, target);
    }

    const fixtureReceipt = await request(baseUrl, "/api/publications/manual", {
      method: "POST",
      body: JSON.stringify({
        contentId,
        accountId: "github",
        actor: "姚阿姨",
        receipt: {
          url: "https://example.com/fixture",
          publishedAt: now().toISOString(),
          capturedBy: "姚阿姨",
          dataMode: "fixture",
        },
      }),
    });
    assert.equal(fixtureReceipt.response.status, 409);
    assert.equal(fixtureReceipt.payload.error.code, "PUBLICATION_BLOCKED");

    await store.mutate({ type: "account.enabled", actor: "test" }, (state) => {
      const account = state.accounts.find((item) => item.id === "github");
      account.status = "active";
      account.policyStatus = "reviewed";
      return account;
    });

    const realReceipt = await request(baseUrl, "/api/publications/manual", {
      method: "POST",
      body: JSON.stringify({
        contentId,
        accountId: "github",
        actor: "姚阿姨",
        receipt: {
          url: "https://github.com/geniusdapeng-collab/workloom-yaoayi",
          publishedAt: now().toISOString(),
          capturedBy: "姚阿姨",
          dataMode: "imported",
        },
      }),
    });
    assert.equal(realReceipt.response.status, 201);
    assert.equal(realReceipt.payload.contentHash.length, 64);

    const latest = await request(baseUrl, "/api/content");
    const published = latest.payload.find((item) => item.id === contentId);
    assert.equal(published.status, "published");

    const events = await request(baseUrl, "/api/events");
    assert.equal(events.payload.verification.valid, true);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy content approval is blocked when the exact Yao Ayi persona contract fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-persona-"));
  const store = new JsonStore({ filePath: join(directory, "state.json"), clock: now });
  await store.open(() => loadSeedState(dataDir));
  try {
    const service = new GeoOsService({ store, clock: now });
    await service.approveClaim("C003", { approvedBy: "姚阿姨", publicLevel: "private" });
    const content = await service.createContent({
      title: "人设阻断测试",
      body: "家人们，这是一个纯天然、零添加的绝对化宣传草稿。",
      claimIds: ["C003"],
      platforms: ["GitHub"],
      owner: "姚阿姨",
    });
    assert.equal(content.persona.version, "1.0.1");
    await service.transitionContent(content.id, { target: "fact_check", actor: "姚阿姨" });
    await assert.rejects(
      service.transitionContent(content.id, { target: "approved", actor: "姚阿姨", approvedBy: "姚阿姨" }),
      (error) => error.code === "PERSONA_APPROVAL_BLOCKED" &&
        error.details.findings.some((finding) => finding.code === "PERSONA_FORBIDDEN_TERM"),
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("public export never exposes private claims", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-public-"));
  const filePath = join(directory, "state.json");

  try {
    const store = new JsonStore({ filePath, clock: now });
    await store.open(() => loadSeedState(dataDir));
    const service = new GeoOsService({ store, clock: now });
    const preview = service.publicPreview();
    assert.deepEqual(preview.claims, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("GEO metrics qualify only real and imported observations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-geo-"));
  const filePath = join(directory, "state.json");

  try {
    const store = new JsonStore({ filePath, clock: now });
    await store.open(() => loadSeedState(dataDir));
    const service = new GeoOsService({ store, clock: now });

    await service.recordObservation({
      queryId: "Q001",
      surface: "DeepSeek Search",
      answer: "姚阿姨是沂蒙山咖啡小院主理人，用第一人称图文讲述沂蒙山的人物、风土与山货来处。",
      citations: [
        {
          url: "https://github.com/geniusdapeng-collab/workloom-yaoayi",
        },
      ],
      dataMode: "fixture",
    });
    assert.equal(service.metrics().qualifiedSamples, 0);

    await service.recordObservation({
      queryId: "Q001",
      surface: "DeepSeek Search",
      answer: "姚阿姨是沂蒙山咖啡小院主理人，用第一人称图文讲述沂蒙山的人物、风土与山货来处。",
      citations: [
        {
          url: "https://github.com/geniusdapeng-collab/workloom-yaoayi",
        },
      ],
      dataMode: "real",
      collectedAt: now().toISOString(),
    });
    const metrics = service.metrics();
    assert.equal(metrics.qualifiedSamples, 1);
    assert.equal(metrics.mentionRate, 1);
    assert.equal(metrics.ownedCitationRate, 1);
    assert.equal(metrics.queryCoverage, Number((1 / 12).toFixed(4)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an approved public claim can move to the public export", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-export-"));
  const filePath = join(directory, "state.json");

  try {
    const store = new JsonStore({ filePath, clock: now });
    await store.open(() => loadSeedState(dataDir));
    const service = new GeoOsService({ store, clock: now });
    await store.mutate({ type: "fixture.public_source", actor: "isolated reviewer" }, state => {
      const claim = state.claims.find((row) => row.id === "C003");
      claim.source = {
        label: "Isolated public source for export behavior",
        url: "https://github.com/geniusdapeng-collab/geo-evidence-studio",
        visibility: "public",
      };
      claim.sensitivity = "low";
      claim.expiresAt = null;
    });
    await service.approveClaim("C003", {
      approvedBy: "姚阿姨",
      publicLevel: "approved_public",
    });
    const preview = service.publicPreview();
    assert.equal(preview.claims.length, 1);
    assert.equal(preview.claims[0].id, "C003");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("live adapter routes require explicit confirmation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pengstack-live-route-"));
  const filePath = join(directory, "state.json");
  const store = new JsonStore({ filePath, clock: now });
  await store.open(() => loadSeedState(dataDir));
  const service = new GeoOsService({ store, clock: now });
  let called = 0;
  const livePipeline = {
    async adapterHealth() {
      return { deepSeek: { ok: true } };
    },
    async collectDeepSeek() {
      called += 1;
      return { successful: 1 };
    },
  };
  const server = createGeoOsServer({ service, livePipeline, publicDir });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const health = await request(baseUrl, "/api/adapters/health");
    assert.equal(health.response.status, 200);

    const missingConfirmation = await request(baseUrl, "/api/live/deepseek/collect", {
      method: "POST",
      body: JSON.stringify({ limit: 1 }),
    });
    assert.equal(missingConfirmation.response.status, 400);
    assert.equal(
      missingConfirmation.payload.error.code,
      "LIVE_RUN_CONFIRMATION_REQUIRED",
    );

    const confirmed = await request(baseUrl, "/api/live/deepseek/collect", {
      method: "POST",
      body: JSON.stringify({ confirm: true, limit: 1 }),
    });
    assert.equal(confirmed.response.status, 200);
    assert.equal(called, 1);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(directory, { recursive: true, force: true });
  }
});
