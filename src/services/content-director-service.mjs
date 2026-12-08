import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { ApiError } from "../domain/errors.mjs";
import { articleProseLength, resolveArticleProsePolicy } from "../domain/article-prose-policy.mjs";
import { hashObject } from "../domain/hash.mjs";
import { YAO_AYI_PERSONA_CONTRACT } from "../domain/persona.mjs";
import { scanSensitiveText } from "../domain/policy.mjs";
import { requirePublicUrl } from "../domain/public-url.mjs";
import { createProductKnowledgeIndex } from "../domain/product-knowledge.mjs";
import {
  ARTICLE_ILLUSTRATION_HANDOFF,
  ARTICLE_ILLUSTRATION_SOURCE_TYPES,
  ARTICLE_MIN_ILLUSTRATIONS,
  EDITORIAL_VISUAL_REQUIREMENT,
  isMeaningfulIllustrationText,
  normalizeOpenImageAttribution,
} from "../domain/article-illustration-policy.mjs";
import { articleVisualForm, CONTENT_ARTIFACT_KINDS, resolveContentIntent } from "../domain/content-intent.mjs";
import {
  CONTENT_DIRECTOR_STATUSES,
  articleTextLength,
  assertContentDirectorStateIntegrity,
  composeArticleBody,
  contentDirectorEntity,
  contentDirectorEtag,
  deterministicArticleFindings,
  normalizeArticleLength,
  splitSectionsFromMarkdown,
  validateOutline,
  validateSectionDraft,
} from "../domain/content-director.mjs";
import { JsonStore } from "../storage/json-store.mjs";
import { inspectProductionArtifact } from "./production-artifacts.mjs";
import { assertEditorialImageBytes, editorialImagesMatch, normalizeIllustrationWorkshopProof } from "./article-illustration-receipts.mjs";
import { inspectRenderedVisual, mermaidSource, normalizeVisualPlan, renderVisualPng, renderVisualSvg } from "./visual-renderer.mjs";
import { createContentVideoHandoff } from "../video-runtime/content-video-router.mjs";

const ADMIN_METHODS = new Set(["local", "session"]);
const TERMINAL = new Set(["approved", "completed", "cancelled", "blocked", "failed", "unknown"]);
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const ATTACHMENT_ID = /^CDU-[a-f0-9]{32}$/;
const MAX_JOBS_RUNNING = 2;
const MAX_SOURCE_MATERIAL_CHARACTERS = 120_000;
const EDITORIAL_ILLUSTRATION_KIND = "editorial_illustration";
const attachmentQueues = new WeakMap();
const BUILT_IN_KNOWLEDGE = new URL("../../data/knowledge/yimeng-goat.jsonl", import.meta.url);
let builtInProductKnowledge;

function defaultProductKnowledge() {
  builtInProductKnowledge ??= createProductKnowledgeIndex(readFileSync(BUILT_IN_KNOWLEDGE, "utf8"));
  return builtInProductKnowledge;
}

function productSourceRows(knowledge) {
  if (!knowledge) return [];
  return knowledge.factCards.flatMap(card => card.sources.map(source => {
    const snippet = [card.text, card.scope].filter(Boolean).join("\n");
    return {
      questionId: null,
      title: source.title,
      url: source.url,
      domain: new URL(source.url).hostname,
      snippet,
      fetchedAt: null,
      snippetHash: hashObject({ ...source, snippet }),
      searchReceiptHash: null,
      origin: "built_in_product_knowledge",
      recordId: card.id,
      verifiedAsOf: card.asOf,
    };
  })).slice(0, 12);
}
const ATTACHMENT_ROLES = Object.freeze({
  document: new Set(["application/pdf", "text/plain", "text/markdown"]),
  image: new Set(["image/png", "image/jpeg", "image/webp"]),
  video: new Set(["video/mp4"]),
  audio: new Set(["audio/wav"]),
  transcript: new Set(["text/vtt", "text/plain", "text/markdown", "application/x-subrip", "text/x-ass"]),
  data: new Set(["text/csv", "application/json"]),
  code: new Set(["text/plain", "text/markdown", "text/javascript", "text/x-python", "text/x-diff", "application/json", "application/zip"]),
});

function fail(status, code, message, details) {
  throw new ApiError(status, code, message, details);
}

function isArticleJob(job) {
  return ["article", "article_visual"].includes(job.artifactKind);
}

function articleStyleFields(stylePolicy) {
  return stylePolicy ? { stylePolicy } : {};
}

function matchesArticleStyle(record, stylePolicy) {
  return hashObject(record?.stylePolicy ?? null) === hashObject(stylePolicy ?? null);
}

function confirmsArticleStyleAudit(report, stylePolicy) {
  if (!matchesArticleStyle(report, stylePolicy)) return false;
  if (!stylePolicy) return true;
  const { reportHash, ...audit } = report;
  return SHA256.test(audit.styleAuditContextHash ?? "") && audit.coverage?.expression === "checked" &&
    reportHash === hashObject(audit);
}

function jobArticleVisualForm(job) {
  return isArticleJob(job) ? articleVisualForm(job.input?.intent ?? job.route?.intent ?? "") : null;
}

function canBindIllustrations(job) {
  const stage = job.editorialIllustration?.status;
  return isArticleJob(job) && (stage === "waiting_for_images" && job.status === "needs_input" ||
    stage === "bound" && ["blocked", "failed", "needs_review"].includes(job.status) && !job.review);
}

function isEditorialIllustration(visual) {
  return visual?.spec?.kind === EDITORIAL_ILLUSTRATION_KIND;
}

function summarizeIllustrationProvenance(value, outputSha256) {
  const type = value?.source?.type ?? value?.sourceKind;
  if (!ARTICLE_ILLUSTRATION_SOURCE_TYPES.includes(type)) {
    fail(422, "ARTICLE_ILLUSTRATION_SOURCE_UNVERIFIED", "文章配图缺少已核验的来源分类。");
  }
  const source = { type };
  if (type === "licensed") {
    if (!value.source?.attribution) {
      fail(422, "ARTICLE_ILLUSTRATION_ATTRIBUTION_REQUIRED", "授权配图缺少公开来源、作者署名及可回读的开放许可证。");
    }
    source.attribution = normalizeOpenImageAttribution(value.source.attribution);
  }
  if (/compositor/iu.test(value.renderer ?? "") && !value.workshop) {
    fail(422, "ARTICLE_ILLUSTRATION_WORKSHOP_PROOF_REQUIRED", "Compositor 工位配图缺少实际修图与核验回执。");
  }
  return {
    source,
    proofHash: hashObject(value),
    rights: { approved: value.rights?.approved === true },
    privacy: { approved: value.privacy?.approved === true },
    relevance: { approved: value.relevance?.approved === true },
    ...(value.workshop ? { workshop: normalizeIllustrationWorkshopProof(value.workshop, outputSha256) } : {}),
  };
}

function hideLegacyIllustrationProof(visual) {
  if (!isEditorialIllustration(visual) || !visual.production?.provenance || SHA256.test(visual.production.provenance.proofHash ?? "")) return visual;
  const { receiptId, receiptHash, provenance } = visual.production;
  return { ...visual, production: {
    receiptId,
    receiptHash,
    provenance: { source: { type: provenance.source?.type ?? provenance.sourceKind ?? null }, proofHash: hashObject(provenance) },
  } };
}

function editorialVisualGate(job) {
  if (!isArticleJob(job) || job.editorialIllustration?.status === "bound") return null;
  if (job.editorialIllustration?.status !== "waiting_for_images" && !["needs_review", "approved", "completed"].includes(job.status)) return null;
  return {
    code: "EDITORIAL_VISUAL_DESIGN_REQUIRED",
    message: EDITORIAL_VISUAL_REQUIREMENT,
    approvalEligible: false,
    handoff: ARTICLE_ILLUSTRATION_HANDOFF,
    requestId: job.editorialIllustration?.requestId ?? null,
  };
}

function jobWithVisualGate(job) {
  const visualGate = editorialVisualGate(job);
  return { ...contentDirectorEntity(job), ...(visualGate ? { visualGate } : {}) };
}

function assertTechnicalVisualKinds(form, specs, status = 502) {
  if (!form) return;
  const actual = [...new Set(specs.map(spec => spec?.kind ?? null))];
  if (actual.some(kind => !form.kinds.includes(kind)) || form.kinds.some(kind => !actual.includes(kind))) {
    fail(status, "ARTICLE_VISUAL_FORM_MISMATCH", "视觉包的图形类型与用户指定的配图类型不一致。", {
      requiredKinds: form.kinds,
      actualKinds: actual,
    });
  }
}

function jobId() {
  return `CDJ-${randomBytes(10).toString("hex")}`;
}

function stepId() {
  return `CDS-${randomBytes(10).toString("hex")}`;
}

function requestId() {
  return `CDR-${randomBytes(10).toString("hex")}`;
}

function batchId() {
  return `CDB-${randomBytes(10).toString("hex")}`;
}

function assertionAdmin(ctx) {
  if (!ctx || !ADMIN_METHODS.has(ctx.method)) fail(403, "AGENT_SCOPE_DENIED", "内容总控仅允许管理员操作。");
  const actor = String(ctx.actor ?? "").trim();
  if (!actor || actor.length > 120) fail(403, "AGENT_SCOPE_DENIED", "管理员身份无效。");
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(ctx.idempotencyKey ?? "")) {
    fail(400, "IDEMPOTENCY_KEY_REQUIRED", "写入需要 8–128 位 Idempotency-Key。");
  }
  return actor;
}

function boundedText(value, name, maximum = 20_000, { optional = false } = {}) {
  if (optional && (value === undefined || value === null)) return "";
  if (typeof value !== "string" || value.length > maximum || (!optional && !value.trim())) {
    fail(400, "CONTENT_DIRECTOR_INPUT_INVALID", `${name} 无效或超限。`);
  }
  return value.trim();
}

function stringList(value, name, maximum = 100) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maximum) fail(400, "CONTENT_DIRECTOR_INPUT_INVALID", `${name} 必须是有界数组。`);
  return [...new Set(value.map(item => boundedText(String(item), name, 2000)))];
}

function claimRows(state, ids) {
  const rows = ids.map(id => state.claims.find(claim => claim.id === id));
  if (rows.some(row => !row)) fail(404, "CLAIM_NOT_FOUND", "内容任务引用了不存在的 Claim。");
  if (rows.some(row => row.state !== "approved")) fail(422, "CLAIM_NOT_APPROVED", "内容任务只能使用已批准 Claim。");
  return rows;
}

function normalizeFindings(value) {
  if (!Array.isArray(value) || value.length > 200) {
    fail(502, "AUDIT_FINDING_INVALID", "审核 findings 必须为不超过 200 项的数组。");
  }
  return value.map((row, index) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      fail(502, "AUDIT_FINDING_INVALID", "审核 finding 无效。", { index });
    }
    const severity = typeof row.severity === "string" ? row.severity.trim().toLowerCase() : "";
    if (!["blocker", "major", "minor", "suggestion"].includes(severity)) {
      fail(502, "AUDIT_FINDING_INVALID", "审核 finding 级别无效。", {
        index,
        receivedSeverity: severity.slice(0, 80),
      });
    }
    const dimension = typeof row.dimension === "string" ? row.dimension.trim().toLowerCase() : "";
    if (!["facts", "structure", "expression", "policy", "technical", "disclosure"].includes(dimension)) {
      fail(502, "AUDIT_FINDING_INVALID", "审核 finding 维度无效。", {
        index,
        receivedDimension: dimension.slice(0, 80),
      });
    }
    return {
      id: `F-${String(index + 1).padStart(3, "0")}`,
      severity,
      dimension,
      code: boundedText(String(row.code ?? "REVIEW_FINDING"), "审核 finding code", 120),
      location: boundedText(String(row.location ?? "document"), "审核 finding location", 500),
      message: boundedText(String(row.message ?? ""), "审核 finding message", 5000),
      allowedChanges: Array.isArray(row.allowedChanges)
        ? row.allowedChanges.slice(0, 20).map(item => String(item).slice(0, 500))
        : [],
      status: "open",
    };
  });
}

function isPrematureVisualFinding(row) {
  if (!["technical", "structure", "disclosure"].includes(row.dimension) || row.allowedChanges?.length) return false;
  const code = row.code.toUpperCase();
  const absence = /^(?:MISSING|ABSENT|EMPTY|PENDING|REQUIRED)_(?:VISUALS?|VISUAL_SPEC(?:_REFS?)?|VISUALSPECREFS|IMAGES?|VISUAL_DISCLOSURE|VISUAL_SPEC_AND_DISCLOSURE)$/u.test(code)
    || /^(?:VISUALS?|VISUAL_SPEC(?:_REFS?)?|VISUALSPECREFS|IMAGES?|VISUAL_DISCLOSURE)_(?:MISSING|ABSENT|EMPTY|PENDING|REQUIRED|NOT_GENERATED)$/u.test(code);
  if (!absence) return false;
  // A deferred rendering task does not resolve an existing factual, rights, privacy or readability defect.
  const integrityIssue = /\b(?:unsupported|unverified|unsubstantiated|unauthori[sz]ed|misleading|unreadable|illegible|fabricat\w*|misrepresent\w*|confidential|private|privacy|copyright|inaccurate|false|incorrect|consent|approval|licen[cs]e|rights?|provenance|source|data|evidence|but|however)\b|不实|失实|虚构|伪造|冒充|误导|未经证实|授权|权利|版权|肖像|隐私|来源|证据|依据|数据错误|数字错误|不可读|无法阅读|辨认|字迹|重叠|溢出|但|然而/iu;
  return !integrityIssue.test(`${row.location} ${row.message}`);
}

function aggregateReceiptUsage(modelReceipt) {
  const rows = [modelReceipt, ...(Array.isArray(modelReceipt?.attempts) ? modelReceipt.attempts : [])];
  const seenIds = new Set();
  const meteredIds = new Set(rows.filter(row => row?.usage && row.responseId).map(row => row.responseId));
  const meteredHashes = new Set(rows.filter(row => row?.usage && row.responseId && row.responseHash).map(row => row.responseHash));
  const totals = new Map();
  let responseCount = 0;
  let incomplete = false;
  for (const row of rows) {
    if (row?.unknown === true) incomplete = true;
    // An explicit client-side HTTP rejection has no accepted model response to count.
    if (row?.status === "not_requested" || (Number.isInteger(row?.httpStatus) && row.httpStatus >= 400 && row.httpStatus < 500)) continue;
    const usage = row?.usage;
    const responseId = row?.responseId ?? row?.providerRequestId;
    if (!responseId && row?.responseHash && meteredHashes.has(row.responseHash)) continue;
    if (!usage || typeof usage !== "object" || Array.isArray(usage)) {
      if (meteredIds.has(responseId)) continue;
      incomplete = true;
      continue;
    }
    const identity = responseId ? `id:${responseId}` : row.responseHash ? `hash:${row.responseHash}` : null;
    if (identity && seenIds.has(identity)) continue;
    if (identity) seenIds.add(identity);
    const counters = Object.entries(usage).filter(([, amount]) => Number.isSafeInteger(amount) && amount >= 0);
    const total = usage.totalTokens ?? usage.total_tokens;
    if (!identity || !Number.isSafeInteger(total) || total < 0) incomplete = true;
    if (!counters.length) continue;
    responseCount += 1;
    for (const [name, amount] of counters) {
      totals.set(name, (totals.get(name) ?? 0) + amount);
    }
  }
  return { ...Object.fromEntries(totals), responseCount, status: incomplete ? "unknown_usage" : "known_usage" };
}

function repairSectionIndex(value, sections, { allowTitle = false } = {}) {
  const exactKey = sections.findIndex(section => section.key === value);
  if (exactKey >= 0) return exactKey;
  const numeric = /^section[-:](\d+)$/iu.exec(value);
  if (numeric && sections[Number(numeric[1])]) return Number(numeric[1]);
  const named = /^section:([A-Za-z0-9_-]+)$/iu.exec(value);
  const index = named ? sections.findIndex(section => section.key === named[1]) : -1;
  if (index >= 0 || !allowTitle) return index;
  const matches = sections.flatMap((section, position) => section.title === value ? [position] : []);
  return matches.length === 1 ? matches[0] : -1;
}

function repairParagraphRange(value) {
  const match = /^paragraph[-: ](\d+)(?:-(\d+))?$/iu.exec(value);
  return match ? [Number(match[1]), Number(match[2] ?? match[1])] : null;
}

function locateRepairScopes(value, sections) {
  const exact = repairSectionIndex(value, sections, { allowTitle: !/^(?:section|paragraph)[-:]/iu.test(value) });
  if (exact >= 0) return new Map([[exact, new Set()]]);

  const scopes = new Map();
  let index = -1;
  for (const token of value.split(/\s*[;；,，]\s*|\s+(?=paragraph[-: ]\d)/iu)) {
    const range = repairParagraphRange(token);
    if (range) {
      const [first, last] = range;
      const section = sections[index];
      if (!section || first < 1 || last < first || last > section.paragraphs.length) return new Map();
      for (let paragraph = first; paragraph <= last; paragraph += 1) scopes.get(index).add(paragraph);
      continue;
    }
    index = repairSectionIndex(token, sections);
    if (index < 0 || scopes.has(index)) return new Map();
    scopes.set(index, new Set());
  }
  return scopes;
}

function assignSectionRepairs(finding, sections, outline) {
  const location = finding.location.trim();
  if (/^title$/iu.test(location)) return [];
  const scopes = locateRepairScopes(location, sections);
  if (!scopes.size) {
    const lengthIndex = globalLengthSection(finding, sections, outline);
    if (lengthIndex < 0) return [];
    scopes.set(lengthIndex, new Set());
  }

  const explicitSections = new Set();
  const explicitParagraphs = new Set();
  const repairNotes = [];
  for (const value of finding.allowedChanges ?? []) {
    const token = value.trim();
    const index = repairSectionIndex(token, sections);
    if (index >= 0) {
      if (!scopes.has(index)) return [];
      explicitSections.add(index);
      continue;
    }
    const range = repairParagraphRange(token);
    if (range) {
      if (scopes.size !== 1) return [];
      const [[index]] = scopes;
      const [first, last] = range;
      if (first < 1 || last < first || last > sections[index].paragraphs.length) return [];
      for (let paragraph = first; paragraph <= last; paragraph += 1) explicitParagraphs.add(paragraph);
      continue;
    }
    if (/^[A-Za-z0-9_-]+$/u.test(token) ||
        /^(?:title$|(?:section|paragraph)[-:]\S+(?:$|\s*[;,；，]))/iu.test(token)) return [];
    if (token) repairNotes.push(token);
  }

  const result = [];
  for (const [index, paragraphs] of scopes) {
    if (explicitSections.size && !explicitSections.has(index)) continue;
    const candidates = explicitParagraphs.size ? explicitParagraphs : paragraphs;
    const allowed = [...candidates].filter(paragraph => !paragraphs.size || paragraphs.has(paragraph));
    if (candidates.size && !allowed.length) continue;
    const canonical = allowed.length ? allowed.map(paragraph => `paragraph:${paragraph}`) : [`section:${index}`];
    const literal = finding.allowedChanges ?? [];
    const alreadyScoped = literal.length && literal.every(value => allowed.length
      ? allowed.includes(Number(/^paragraph[-: ](\d+)$/iu.exec(value)?.[1]))
      : value === sections[index].key || Number(/^section[:-](\d+)$/iu.exec(value)?.[1]) === index);
    result.push([index, {
      ...finding,
      allowedChanges: alreadyScoped ? literal : canonical,
      ...(repairNotes.length ? { repairNotes } : {}),
    }]);
  }
  return result;
}

function canRepairArticleTitle(finding, stylePolicy) {
  return Boolean(articleProseLength(stylePolicy)) && finding.dimension === "expression" &&
    finding.location === "title" && finding.allowedChanges?.length === 1 && finding.allowedChanges[0] === "title";
}

function validateRepairedArticleTitle(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 ||
      !Object.hasOwn(value, "title") || typeof value.title !== "string" ||
      !value.title.trim() || value.title.length > 240 || /[\r\n\u2028\u2029]/u.test(value.title)) {
    fail(502, "ARTICLE_TITLE_REPAIR_INVALID", "主标题修复须仅返回有效的单行 title。");
  }
  if (scanSensitiveText(value.title).length || /https?:\/\//iu.test(value.title)) {
    fail(422, "ARTICLE_TITLE_REPAIR_INVALID", "主标题修复包含链接或敏感资料。");
  }
  return value.title.trim();
}

function globalLengthSection(finding, sections, outline) {
  const code = finding.code.toUpperCase();
  const global = /^(?:全文|body|document)$/iu.test(String(finding.location ?? "").trim());
  const lengthCode = /^(?:ARTICLE_TOO_(?:SHORT|LONG)|(?:BELOW|ABOVE)_TARGET_LENGTH|TARGET_LENGTH(?:_[A-Z_]+)?)$/u.test(code);
  if (finding.dimension !== "structure" || !global || !lengthCode) return -1;
  const tooLong = /LONG|ABOVE|OVER/u.test(code) || /过长|超出|超过|too long|above|exceeds/iu.test(finding.message);
  const ratios = sections.map((section, index) => ({
    index,
    ratio: section.body.replace(/\s+/gu, "").length / outline.sections[index].targetCharacters,
  }));
  return ratios.sort((a, b) => (tooLong ? b.ratio - a.ratio : a.ratio - b.ratio) || a.index - b.index)[0]?.index ?? -1;
}

function openArticleBlockers(findings, { preflight = false } = {}) {
  return findings.filter(row => ["blocker", "major"].includes(row.severity) && row.status === "open"
    && (!preflight || !isPrematureVisualFinding(row)));
}

function articleHash(article, persona = YAO_AYI_PERSONA_CONTRACT) {
  return hashObject({
    persona,
    title: article.title,
    summary: article.summary,
    body: article.body,
    sections: article.sections,
    visualSpecRefs: article.visualSpecRefs ?? [],
    ...(article.visualBundleHash ? { visualBundleHash: article.visualBundleHash } : {}),
  });
}

function withArticleVisuals(article, visuals, binding) {
  const visualSpecRefs = visuals.map(row => row.id);
  if (!binding) return { ...article, visualSpecRefs };
  const visualBundleHash = hashObject({
    requestId: binding.requestId,
    draftHash: binding.draftHash,
    receiptHash: binding.receiptHash,
    images: visuals.map(row => ({
      id: row.id, specHash: row.specHash, artifacts: row.artifacts.map(artifact => ({ mime: artifact.mime, sha256: artifact.sha256 })),
    })),
  });
  const images = visuals.map(row => {
    const attribution = row.production?.provenance?.source?.attribution;
    return {
      sectionKey: row.spec.sectionKey,
      block: { type: "image", visualSpecId: row.id, alt: row.spec.alt, caption: row.spec.caption,
        ...(attribution ? { attribution, creditLine: `照片署名 · ${attribution.credit} · ${attribution.licenseId} · ${attribution.modifications}` } : {}) },
    };
  });
  return { ...article, blocks: buildArticleBlocks(article.sections, images), visualSpecRefs, visualBundleHash };
}

function bytesHash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function validateResearchPlan(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !Array.isArray(value.questions) || value.questions.length > 8 ||
      !Array.isArray(value.sourceNeeds) || !Array.isArray(value.gaps)) {
    fail(502, "RESEARCH_PLAN_INVALID", "研究计划结构无效。");
  }
  return {
    questions: value.questions.map((row, index) => ({
      id: `RQ-${String(index + 1).padStart(2, "0")}`,
      question: boundedText(String(row?.question ?? ""), "研究问题", 2000),
      purpose: boundedText(String(row?.purpose ?? ""), "研究目的", 2000),
    })),
    sourceNeeds: value.sourceNeeds.slice(0, 30).map(item => String(item).slice(0, 2000)),
    gaps: value.gaps.slice(0, 30).map(item => String(item).slice(0, 2000)),
  };
}

function assertJobVersion(job, ifMatch) {
  const expected = job?.etag ?? contentDirectorEtag(job);
  if (!ifMatch) fail(428, "PRECONDITION_REQUIRED", "修改内容 Job 需要准确 If-Match。");
  if (ifMatch !== expected) fail(412, "PRECONDITION_FAILED", "内容 Job 已变化，请刷新后重试。", { etag: expected });
}

function safeAttachmentName(value) {
  const name = boundedText(value ?? "attachment", "附件名称", 180);
  if (/[\\/\u0000-\u001f]/u.test(name) || name === "." || name === "..") {
    fail(400, "CONTENT_ATTACHMENT_NAME_INVALID", "附件名称不能包含路径或控制字符。");
  }
  return name;
}

function attachmentFingerprint(row) {
  return hashObject({
    id: row.id,
    kind: row.kind,
    mime: row.mime,
    size: row.size,
    sha256: row.sha256,
    name: row.name,
  });
}

function stableVisualId(jobIdValue, index, specHash) {
  return `VIS-${hashObject({ jobId: jobIdValue, index, specHash }).slice(0, 20)}`;
}

function upsertMissing(values) {
  return [...new Set(values.filter(Boolean))];
}

function sourcesForSection(sources, section, maximum = 8) {
  const words = new Set(`${section.title} ${section.purpose}`.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(value => value.length >= 2));
  return [...sources]
    .map((source, index) => {
      const text = `${source.title} ${source.snippet}`.toLowerCase();
      const score = [...words].reduce((total, word) => total + (text.includes(word) ? 1 : 0), 0);
      return { source, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, maximum)
    .map(row => row.source);
}

function normalizeJobInput(route, input, claimIds) {
  const exactAttachments = new Map((input.attachments ?? []).map(row => [row.id, row]));
  return {
    intent: route.intent,
    explicitKind: route.artifactKind,
    attachments: route.attachments.map(row => ({
      ...row,
      ...(exactAttachments.get(row.id) ? {
        mime: exactAttachments.get(row.id).mime ?? row.mime,
        name: exactAttachments.get(row.id).name ?? row.name,
        size: exactAttachments.get(row.id).size,
        sha256: exactAttachments.get(row.id).sha256,
      } : {}),
    })),
    platforms: route.platforms,
    allowWebResearch: route.allowWebResearch,
    enableVisuals: route.enableVisuals,
    targetLength: route.targetLength,
    durationSec: route.durationSec,
    shotPlan: route.shotPlan,
    videoRightsConfirmed: route.videoRightsConfirmed === true,
    videoRightsNote: boundedText(input.videoRightsNote ?? "", "videoRightsNote", 2000, { optional: true }),
    claimIds,
    authorThoughts: stringList(input.authorThoughts, "authorThoughts", 100),
    audience: boundedText(input.audience ?? "", "audience", 1000, { optional: true }),
    goal: boundedText(input.goal ?? "", "goal", 4000, { optional: true }),
    language: input.language === "en-US" ? "en-US" : "zh-CN",
    mustKeep: stringList(input.mustKeep, "mustKeep", 100),
    mustAvoid: stringList(input.mustAvoid, "mustAvoid", 100),
  };
}

export class ContentDirectorService {
  #running = new Set();
  #scheduled = new Set();
  #draining = null;
  #schedulerError = null;
  #artifactRoot;
  #artifactRootReal = null;
  #attachmentRootReal = null;

  constructor({
    store,
    model,
    articleIllustrationVerifier = null,
    editorial = null,
    mediaAssets = null,
    contentOps = null,
    videoRuntime = null,
    productKnowledge,
    artifactRoot,
    clock = () => new Date(),
    autoStart = true,
    mode = "enabled",
  } = {}) {
    if (!store) throw new Error("ContentDirectorService requires a store.");
    this.store = store;
    this.model = model;
    this.articleIllustrationVerifier = articleIllustrationVerifier;
    this.editorial = editorial;
    this.mediaAssets = mediaAssets;
    this.contentOps = contentOps;
    this.videoRuntime = videoRuntime;
    this.clock = clock;
    this.autoStart = autoStart !== false;
    if (!["enabled", "shadow", "disabled"].includes(mode)) throw new Error("CONTENT_DIRECTOR_MODE_INVALID");
    this.mode = mode;
    this.enabled = mode !== "disabled";
    this.productKnowledge = this.enabled ? (productKnowledge ?? defaultProductKnowledge()) : null;
    this.#artifactRoot = resolve(artifactRoot ?? join(dirname(store.filePath), "content-director"));
  }

  searchProductKnowledge(input) {
    this.#assertEnabled();
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(key => key !== "query")) {
      fail(400, "CONTENT_KNOWLEDGE_QUERY_INVALID", "内置知识检索只接受 query。");
    }
    const query = boundedText(input.query, "query", 2000);
    return this.productKnowledge.search({ query });
  }

  #knowledgeFields(input) {
    const result = this.productKnowledge.search({ query: input.intent });
    return result.matched ? { productKnowledge: result } : {};
  }

  getStatus() {
    return {
      schema: "pengmanager.content-director-status/v1",
      enabled: this.enabled,
      mode: this.mode,
      writable: this.mode === "enabled",
      autoStart: this.autoStart,
      runningJobs: this.#running.size,
      maxConcurrentJobs: MAX_JOBS_RUNNING,
    };
  }

  #assertEnabled() {
    if (!this.enabled) fail(503, "CONTENT_DIRECTOR_DISABLED", "创作总控已由功能开关关闭；旧内容入口与数据仍保留。");
  }

  state() {
    this.#assertEnabled();
    if (this.#schedulerError) fail(503, "CONTENT_DIRECTOR_SCHEDULER_FAILED", "内容任务调度器出现未恢复错误，停止继续派发。", { cause: this.#schedulerError.code ?? "SCHEDULER_FAILED" });
    const state = this.store.snapshot();
    if (state.schemaVersion !== 4) fail(503, "CONTENT_DIRECTOR_MIGRATION_REQUIRED", "内容总控需要完成 v4 迁移。");
    assertContentDirectorStateIntegrity(state);
    return state;
  }

  async recover() {
    const state = this.state();
    const interrupted = state.contentDirectorJobs.filter(job => job.status === "running");
    if (!interrupted.length) return { recovered: 0 };
    const now = this.clock().toISOString();
    await this.store.mutate({
      type: "content_director.recovered",
      actor: "system",
      payload: { jobIds: interrupted.map(job => job.id) },
    }, next => {
      for (const job of next.contentDirectorJobs.filter(row => row.status === "running")) {
        job.status = "needs_resume";
        job.recoveredAt = now;
        job.revision += 1;
        job.updatedAt = now;
      }
      for (const step of next.contentDirectorSteps.filter(row => row.status === "running")) {
        step.status = "failed";
        step.error = { code: "PROCESS_INTERRUPTED", message: "进程中断；恢复时按原任务重新读取。" };
        step.finishedAt = now;
        step.updatedAt = now;
      }
      return { recovered: interrupted.length };
    });
    return { recovered: interrupted.length };
  }

  listAttachments() {
    this.state();
    return {
      items: this.state().contentDirectorAttachments.map(row => structuredClone(row)),
      roles: Object.fromEntries(Object.entries(ATTACHMENT_ROLES).map(([role, mimes]) => [role, [...mimes]])),
      maxAttachmentBytes: 50 * 1024 * 1024,
    };
  }

  async uploadAttachment(readable, metadata, ctx) {
    const previous = attachmentQueues.get(this.store) ?? Promise.resolve();
    const run = previous.then(() => this.#uploadAttachmentOnce(readable, metadata, ctx));
    attachmentQueues.set(this.store, run.catch(() => undefined));
    return run;
  }

  async #uploadAttachmentOnce(readable, metadata, ctx) {
    const actor = assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前功能处于 shadow 或 disabled 模式，不能写入附件。");
    if (!readable?.[Symbol.asyncIterator]) fail(400, "CONTENT_ATTACHMENT_BODY_REQUIRED", "上传正文必须是二进制流。");
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) fail(400, "CONTENT_ATTACHMENT_INVALID", "附件元数据无效。");
    const role = String(metadata.role ?? "").trim();
    if (!Object.hasOwn(ATTACHMENT_ROLES, role)) fail(400, "CONTENT_ATTACHMENT_ROLE_INVALID", "附件用途不受支持。");
    const mime = String(metadata.mime ?? "").split(";", 1)[0].trim().toLowerCase();
    if (!ATTACHMENT_ROLES[role].has(mime)) fail(415, "CONTENT_ATTACHMENT_TYPE_INVALID", "附件用途与 MIME 类型不匹配。");
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > 50 * 1024 * 1024) fail(413, "CONTENT_ATTACHMENT_SIZE_INVALID", "附件大小必须是 1 字节到 50 MiB。");
    if (!SHA256.test(metadata.sha256 ?? "")) fail(400, "CONTENT_ATTACHMENT_HASH_INVALID", "附件需要准确 SHA-256。");
    const name = safeAttachmentName(metadata.name);
    const speechLikely = metadata.speechLikely === true;
    const durationSec = metadata.durationSec === undefined || metadata.durationSec === null ? null : Number(metadata.durationSec);
    if (durationSec !== null && (!Number.isSafeInteger(durationSec) || durationSec < 0 || durationSec > 86_400)) {
      fail(400, "CONTENT_ATTACHMENT_DURATION_INVALID", "附件时长无效。");
    }
    const request = { role, mime, size, sha256: metadata.sha256, name, speechLikely, durationSec };
    const requestHash = hashObject(request);
    const keyHash = hashObject({ actor, scope: "attachment.upload", key: ctx.idempotencyKey });
    const state = this.state();
    const prior = state.contentDirectorRequests.find(row => row.keyHash === keyHash);
    if (prior) {
      if (prior.requestHash !== requestHash) fail(409, "IDEMPOTENCY_CONFLICT", "幂等键已用于不同附件上传。");
      readable.resume?.();
      return structuredClone(prior.result);
    }
    const id = `CDU-${hashObject({ actor, key: ctx.idempotencyKey }).slice(0, 32)}`;
    const root = await this.#ensureAttachmentRoot();
    const directory = join(root, "objects");
    const staging = join(root, "staging");
    const finalPath = join(directory, `${id}.bin`);
    const temporary = join(staging, `${randomBytes(16).toString("hex")}.upload`);
    let handle;
    let temporaryOwned = false;
    let finalOwned = false;
    try {
      handle = await open(temporary, "wx", 0o600);
      temporaryOwned = true;
      const digest = createHash("sha256");
      let actual = 0;
      for await (const chunk of readable) {
        if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) fail(400, "CONTENT_ATTACHMENT_BODY_INVALID", "附件正文必须为二进制。");
        const bytes = Buffer.from(chunk);
        actual += bytes.length;
        if (actual > size) fail(413, "CONTENT_ATTACHMENT_TOO_LARGE", "附件正文超过预声明大小。");
        digest.update(bytes);
        await handle.writeFile(bytes);
      }
      if (actual !== size) fail(400, "CONTENT_ATTACHMENT_SIZE_MISMATCH", "附件正文长度与预声明不一致。");
      if (digest.digest("hex") !== request.sha256) fail(400, "CONTENT_ATTACHMENT_HASH_MISMATCH", "附件实际摘要与预声明不一致。");
      await handle.sync();
      await handle.close();
      handle = null;
      const bytes = await readFile(temporary);
      const inspection = inspectProductionArtifact(bytes, mime);
      let characters = null;
      if (["text/plain", "text/markdown", "text/csv", "text/javascript", "text/x-python", "application/json"].includes(mime)) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        characters = text.replace(/\s+/g, "").length;
      }
      try {
        await link(temporary, finalPath);
        finalOwned = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = await readFile(finalPath);
        if (bytesHash(existing) !== request.sha256 || existing.length !== size) {
          fail(409, "CONTENT_ATTACHMENT_RECOVERY_CONFLICT", "同一上传键已有不同附件，原文件已保留。");
        }
      }
      const row = {
        schema: "pengmanager.content-director-attachment/v1",
        id,
        role,
        kind: role === "transcript" && mime === "text/vtt" ? "transcript" : role,
        mime,
        name,
        size,
        bytes: size,
        sha256: request.sha256,
        speechLikely,
        durationSec,
        characters,
        inspection,
        status: "stored",
        receiptHash: attachmentFingerprint({
          id, kind: role, mime, size, sha256: request.sha256, name,
        }),
        createdBy: actor,
        createdAt: this.clock().toISOString(),
      };
      return await this.#write("attachment.upload", request, ctx, next => {
        const previous = next.contentDirectorRequests.find(item => item.keyHash === keyHash);
        if (previous) return JsonStore.noChange(previous.result);
        next.contentDirectorAttachments.push(row);
        return { ...structuredClone(row), etag: contentDirectorEtag(row) };
      });
    } catch (error) {
      if (finalOwned) await unlink(finalPath).catch(() => undefined);
      if (error instanceof ApiError) throw error;
      if (readable.aborted || ["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"].includes(error.code)) {
        throw new ApiError(400, "CONTENT_ATTACHMENT_UPLOAD_INTERRUPTED", "附件上传中断；请使用同一幂等键重试。");
      }
      throw new ApiError(503, "CONTENT_ATTACHMENT_STORAGE_UNAVAILABLE", "附件暂存失败，请使用同一幂等键重试。");
    } finally {
      await handle?.close();
      if (temporaryOwned) await unlink(temporary).catch(() => undefined);
    }
  }

  async readAttachment(id) {
    const row = this.state().contentDirectorAttachments.find(item => item.id === id);
    if (!ATTACHMENT_ID.test(id ?? "") || !row) fail(404, "CONTENT_ATTACHMENT_NOT_FOUND", "找不到内容附件。");
    const root = await this.#ensureAttachmentRoot();
    const file = join(root, "objects", `${row.id}.bin`);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== row.size) fail(409, "CONTENT_ATTACHMENT_CHANGED", "附件字节发生变化。");
    const bytes = await readFile(file);
    if (bytesHash(bytes) !== row.sha256) fail(409, "CONTENT_ATTACHMENT_CHANGED", "附件摘要发生变化。");
    return { ...structuredClone(row), bytes };
  }

  async resolveIntent(input = {}) {
    const state = this.state();
    const initialInput = {
      ...input,
      attachments: this.#resolveAttachmentInput(input.attachments, state, { allowPartial: true }),
    };
    const initial = resolveContentIntent(initialInput);
    if (initial.artifactKind || !this.model || input.useModel === false) return initial;
    try {
      const classified = await this.model.classifyAmbiguous({
        intent: input.intent,
        explicitKind: input.explicitKind ?? null,
        attachments: initial.attachments,
        platforms: initial.platforms,
      });
      return resolveContentIntent({ ...initialInput, modelDecision: classified.value });
    } catch (error) {
      return { ...initial, modelError: error?.code ?? "CONTENT_ROUTE_MODEL_UNAVAILABLE" };
    }
  }

  async createJob(input, ctx, { internalBatchId = null, awaitStart = false } = {}) {
    const actor = assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前功能处于 shadow 或 disabled 模式，只允许路由观测。");
    if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "CONTENT_DIRECTOR_INPUT_INVALID", "任务输入必须是对象。");
    const state = this.state();
    const attachments = this.#resolveAttachmentInput(input.attachments, state);
    const route = await this.resolveIntent({ ...input, attachments });
    if (!route.artifactKind) fail(422, "CONTENT_INTENT_CLARIFICATION_REQUIRED", route.clarifyQuestion ?? "需要明确内容类型。", { route });
    const claimIds = stringList(input.claimIds, "claimIds", 100);
    claimRows(state, claimIds);
    const normalized = normalizeJobInput(route, { ...input, attachments }, claimIds);
    const stylePolicy = resolveArticleProsePolicy({ artifactKind: route.artifactKind, language: normalized.language, intent: normalized.intent });
    const attachmentBindings = this.#attachmentBindings(normalized.attachments, state);
    const outcome = await this.#write("job_created", awaitStart ? { input, awaitStart } : input, ctx, (next, { actor: writeActor, now, payload }) => {
      for (const id of claimIds) {
        const claim = next.claims.find(row => row.id === id);
        if (!claim || claim.state !== "approved") fail(409, "CLAIM_CHANGED", "创建任务期间 Claim 状态已变化。");
      }
      this.#assertAttachmentBindings(attachmentBindings, next);
      const id = jobId();
      const at = now.toISOString();
      const routeStep = {
        id: stepId(),
        schema: "pengmanager.content-director-step/v1",
        jobId: id,
        kind: "route.resolve",
        key: "route",
        status: "succeeded",
        inputHash: hashObject(input),
        output: {
          routeHash: route.routeHash,
          artifactKind: route.artifactKind,
          pipeline: route.pipeline,
          confidence: route.confidence,
          rationale: route.rationale,
          missing: route.missing,
        },
        startedAt: at,
        finishedAt: at,
        createdAt: at,
        updatedAt: at,
      };
      next.contentDirectorSteps.push(routeStep);
      let attachmentStep = null;
      if (normalized.attachments.length) {
        attachmentStep = {
          id: stepId(),
          schema: "pengmanager.content-director-step/v1",
          jobId: id,
          kind: "attachment.ingest",
          key: "attachments",
          status: "succeeded",
          inputHash: hashObject(attachmentBindings),
          output: { attachmentCount: normalized.attachments.length, receipts: attachmentBindings },
          startedAt: at,
          finishedAt: at,
          createdAt: at,
          updatedAt: at,
        };
        next.contentDirectorSteps.push(attachmentStep);
      }
      const job = {
        id,
        schema: "pengmanager.content-director-job/v1",
        batchId: internalBatchId,
        artifactKind: route.artifactKind,
        pipeline: route.pipeline,
        route,
        persona: YAO_AYI_PERSONA_CONTRACT,
        ...articleStyleFields(stylePolicy),
        input: normalized,
        ...this.#knowledgeFields(normalized),
        status: route.missing.length ? "needs_input" : (awaitStart ? "needs_resume" : "queued"),
        ...(awaitStart ? { awaitingExplicitStart: true } : {}),
        revision: 1,
        stepRefs: [routeStep.id, ...(attachmentStep ? [attachmentStep.id] : [])],
        currentStep: "route.resolve",
        missing: upsertMissing(route.missing),
        artifacts: [],
        visualSpecIds: [],
        findings: [],
        review: null,
        resultRef: null,
        resultHash: null,
        error: null,
        createdBy: writeActor,
        createdAt: at,
        updatedAt: at,
      };
      next.contentDirectorJobs.push(job);
      payload.jobId = id;
      payload.pipeline = job.pipeline;
      return contentDirectorEntity(job);
    });
    return outcome;
  }

  async createBatch(input, ctx, { awaitStart = false } = {}) {
    const actor = assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前功能处于 shadow 或 disabled 模式，只允许路由观测。");
    const topics = Array.isArray(input?.topics) ? input.topics : [];
    if (!topics.length || topics.length > 20) fail(400, "CONTENT_BATCH_INVALID", "批次必须包含 1–20 个主题。");
    if (!input?.shared || typeof input.shared !== "object" || Array.isArray(input.shared)) {
      fail(400, "CONTENT_BATCH_INVALID", "批次需要共享简报对象。");
    }
    const prepared = [];
    for (const [index, topic] of topics.entries()) {
      const row = typeof topic === "string" ? { intent: topic } : topic;
      if (!row || typeof row !== "object" || Array.isArray(row)) fail(400, "CONTENT_BATCH_INVALID", `第 ${index + 1} 个主题无效。`);
      const merged = { ...input.shared, ...row };
      const state = this.state();
      const attachments = this.#resolveAttachmentInput(merged.attachments, state);
      const route = await this.resolveIntent({ ...merged, attachments });
      if (!route.artifactKind) {
        fail(422, "CONTENT_BATCH_ROUTE_REQUIRED", `第 ${index + 1} 个主题无法确定内容类型。`, { index, route });
      }
      const claimIds = stringList(merged.claimIds, "claimIds", 100);
      claimRows(state, claimIds);
      const normalized = normalizeJobInput(route, merged, claimIds);
      prepared.push({
        route,
        input: merged,
        normalized,
        claimIds,
        stylePolicy: resolveArticleProsePolicy({ artifactKind: route.artifactKind, language: normalized.language, intent: normalized.intent }),
        attachmentBindings: this.#attachmentBindings(normalized.attachments, state),
      });
    }
    const result = await this.#write("batch_created", awaitStart ? { input, awaitStart } : input, ctx, (state, { actor: writeActor, now }) => {
      for (const row of prepared) {
        for (const id of row.claimIds) {
          if (state.claims.find(claim => claim.id === id)?.state !== "approved") fail(409, "CLAIM_CHANGED", "批次建立期间 Claim 状态已变化。");
        }
        this.#assertAttachmentBindings(row.attachmentBindings, state);
      }
      const id = batchId();
      const at = now.toISOString();
      const jobs = prepared.map(row => {
        const jobIdValue = jobId();
        const routeStep = {
          id: stepId(),
          schema: "pengmanager.content-director-step/v1",
          jobId: jobIdValue,
          kind: "route.resolve",
          key: "route",
          status: "succeeded",
          inputHash: hashObject(row.input),
          output: {
            routeHash: row.route.routeHash,
            artifactKind: row.route.artifactKind,
            pipeline: row.route.pipeline,
            confidence: row.route.confidence,
            rationale: row.route.rationale,
            missing: row.route.missing,
          },
          startedAt: at,
          finishedAt: at,
          createdAt: at,
          updatedAt: at,
        };
        state.contentDirectorSteps.push(routeStep);
        const job = {
          id: jobIdValue,
          schema: "pengmanager.content-director-job/v1",
          batchId: id,
          artifactKind: row.route.artifactKind,
          pipeline: row.route.pipeline,
          route: row.route,
          persona: YAO_AYI_PERSONA_CONTRACT,
          ...articleStyleFields(row.stylePolicy),
          input: row.normalized,
          ...this.#knowledgeFields(row.normalized),
          status: row.route.missing.length ? "needs_input" : (awaitStart ? "needs_resume" : "queued"),
          ...(awaitStart ? { awaitingExplicitStart: true } : {}),
          revision: 1,
          stepRefs: [routeStep.id],
          currentStep: "route.resolve",
          missing: upsertMissing(row.route.missing),
          artifacts: [],
          visualSpecIds: [],
          findings: [],
          review: null,
          resultRef: null,
          resultHash: null,
          error: null,
          pauseRequested: false,
          createdBy: writeActor,
          createdAt: at,
          updatedAt: at,
        };
        state.contentDirectorJobs.push(job);
        return job;
      });
      const batch = {
        id,
        schema: "pengmanager.content-batch/v1",
        name: boundedText(input.name ?? "未命名内容批次", "批次名称", 240),
        jobIds: jobs.map(job => job.id),
        status: jobs.some(job => job.status === "needs_input") ? "needs_input" : (awaitStart ? "needs_resume" : "queued"),
        pauseRequested: false,
        createdBy: writeActor,
        createdAt: at,
        updatedAt: at,
      };
      state.contentBatches.push(batch);
      return {
        ...batch,
        etag: contentDirectorEtag(batch),
        jobs: jobs.map(job => contentDirectorEntity(job)),
      };
    });
    if (this.autoStart && !awaitStart) {
      for (const job of result.jobs) if (!job.missing?.length) this.#schedule(job.id);
    }
    return result;
  }

  listJobs() {
    const state = this.state();
    return {
      items: [...state.contentDirectorJobs]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(job => ({
          ...jobWithVisualGate(job),
          steps: state.contentDirectorSteps.filter(step => step.jobId === job.id),
        })),
    };
  }

  listBatches() {
    const state = this.state();
    return {
      items: state.contentBatches.map(batch => ({
        ...batch,
        etag: contentDirectorEtag(batch),
        counts: Object.fromEntries(CONTENT_DIRECTOR_STATUSES
          .map(status => [status, batch.jobIds.filter(id => state.contentDirectorJobs.find(job => job.id === id)?.status === status).length])),
      })),
    };
  }

  getMetrics() {
    const state = this.state();
    const jobs = state.contentDirectorJobs;
    const finalized = jobs.filter(job => ["needs_review", "approved", "blocked", "completed"].includes(job.status));
    const firstPass = finalized.filter(job => !(job.findings ?? []).some(finding => ["blocker", "major"].includes(finding.severity)));
    const visualRows = state.visualSpecs;
    return {
      schema: "pengmanager.content-director-metrics/v1",
      generatedAt: this.clock().toISOString(),
      jobs: {
        total: jobs.length,
        byStatus: Object.fromEntries(CONTENT_DIRECTOR_STATUSES.map(value => [value, jobs.filter(job => job.status === value).length])),
        byArtifactKind: Object.fromEntries(CONTENT_ARTIFACT_KINDS.map(value => [value, jobs.filter(job => job.artifactKind === value).length])),
      },
      routing: {
        averageConfidence: jobs.length ? Number((jobs.reduce((total, job) => total + Number(job.route?.confidence ?? 0), 0) / jobs.length).toFixed(4)) : null,
        modelFallbackCount: jobs.filter(job => job.route?.rationale?.includes("模型")).length,
      },
      article: {
        finalizedCount: finalized.filter(job => ["article", "article_visual"].includes(job.artifactKind)).length,
        firstPassQualityRate: finalized.length ? Number((firstPass.length / finalized.length).toFixed(4)) : null,
        averageRepairAttempts: finalized.length
          ? Number((state.contentRepairAttempts.length / Math.max(1, finalized.filter(job => ["article", "article_visual"].includes(job.artifactKind)).length)).toFixed(2))
          : 0,
        openBlockers: jobs.reduce((total, job) => total + (job.findings ?? []).filter(finding => finding.status === "open" && finding.severity === "blocker").length, 0),
        openMajors: jobs.reduce((total, job) => total + (job.findings ?? []).filter(finding => finding.status === "open" && finding.severity === "major").length, 0),
      },
      visual: {
        total: visualRows.length,
        active: jobs.reduce((total, job) => total + (job.visualSpecIds?.length ?? 0), 0),
        pngSuccessRate: visualRows.length
          ? Number((visualRows.filter(row => row.artifacts?.some(artifact => artifact.mime === "image/png")).length / visualRows.length).toFixed(4))
          : null,
      },
      evidence: {
        researchSources: state.contentResearchBundles.reduce((total, bundle) => total + (bundle.sources?.length ?? 0), 0),
        auditReports: state.contentAuditReports.length,
        repairAttempts: state.contentRepairAttempts.length,
        publishPackages: state.contentPublishPackages.length,
      },
    };
  }

  getBatch(id) {
    const state = this.state();
    const batch = state.contentBatches.find(row => row.id === id);
    if (!batch) fail(404, "CONTENT_BATCH_NOT_FOUND", "找不到内容批次。");
    return {
      ...batch,
      etag: contentDirectorEtag(batch),
      counts: Object.fromEntries(CONTENT_DIRECTOR_STATUSES
        .map(status => [status, batch.jobIds.filter(jobId => state.contentDirectorJobs.find(job => job.id === jobId)?.status === status).length])),
      jobs: batch.jobIds.map(jobId => contentDirectorEntity(state.contentDirectorJobs.find(job => job.id === jobId))),
    };
  }

  async controlBatch(id, input, ctx) {
    assertionAdmin(ctx);
    const action = input?.action;
    if (!["pause", "resume", "cancel"].includes(action)) fail(400, "CONTENT_BATCH_ACTION_INVALID", "批次操作必须是 pause、resume 或 cancel。");
    if (action === "resume" && this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法启动批次。");
    const result = await this.#write(`batch_control:${id}:${action}`, input, ctx, (state, { actor, now }) => {
      const batch = state.contentBatches.find(row => row.id === id);
      if (!batch) fail(404, "CONTENT_BATCH_NOT_FOUND", "找不到内容批次。");
      if (!ctx.ifMatch) fail(428, "PRECONDITION_REQUIRED", "批次操作需要准确 If-Match。");
      if (ctx.ifMatch !== contentDirectorEtag(batch)) fail(412, "PRECONDITION_FAILED", "批次已变化，请刷新后重试。", { etag: contentDirectorEtag(batch) });
      const at = now.toISOString();
      const jobs = batch.jobIds.map(jobId => state.contentDirectorJobs.find(row => row.id === jobId)).filter(Boolean);
      for (const job of jobs) {
        if (TERMINAL.has(job.status) && action !== "cancel") continue;
        if (action === "pause") {
          if (!["queued", "running", "needs_resume"].includes(job.status)) continue;
          job.pauseRequested = true;
          if (!this.#running.has(job.id)) job.status = "needs_resume";
        } else if (action === "resume") {
          if (job.status !== "needs_resume") continue;
          job.pauseRequested = false;
          delete job.awaitingExplicitStart;
          job.status = "queued";
        } else {
          if (TERMINAL.has(job.status) && job.status !== "failed") continue;
          job.pauseRequested = false;
          job.status = "cancelled";
          job.cancelledAt = at;
        }
        job.revision += 1;
        job.updatedAt = at;
      }
      batch.pauseRequested = action === "pause";
      batch.status = action === "pause" ? "needs_resume" : action === "cancel" ? "cancelled" : "queued";
      batch.updatedAt = at;
      batch.revision = (batch.revision ?? 1) + 1;
      return {
        ...structuredClone(batch),
        etag: contentDirectorEtag(batch),
        counts: Object.fromEntries(CONTENT_DIRECTOR_STATUSES
          .map(status => [status, jobs.filter(job => job.status === status).length])),
        jobs: jobs.map(job => contentDirectorEntity(job)),
      };
    });
    if (action === "resume" && this.autoStart) {
      for (const job of result.jobs) if (job.status === "queued" && !job.missing?.length) this.#schedule(job.id);
    }
    return result;
  }

  async getJob(id) {
    const job = await this.#readJob(id);
    job.visualSpecs = job.visualSpecs.map(hideLegacyIllustrationProof);
    if (job.result?.visuals) job.result.visuals = job.result.visuals.map(hideLegacyIllustrationProof);
    return job;
  }

  async #readJob(id) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    let result = null;
    if (job.resultRef) {
      try { result = JSON.parse((await this.readArtifact(id, job.resultRef.name)).bytes.toString("utf8")); }
      catch (error) {
        fail(503, "CONTENT_RESULT_UNAVAILABLE", "已冻结内容结果无法读取；不会把它当作空结果继续。", { cause: error?.code ?? "CONTENT_RESULT_READ_FAILED" });
      }
    }
    const draft = !result?.article?.visualBundleHash && job.editorialIllustration?.draftArtifact ? await this.#readIllustrationDraft(job) : null;
    return {
      ...jobWithVisualGate(job),
      steps: state.contentDirectorSteps.filter(step => step.jobId === id),
      visualSpecs: (job.visualSpecIds ?? []).map(visualId => state.visualSpecs.find(spec => spec.id === visualId && spec.jobId === id)).filter(Boolean),
      reports: state.contentAuditReports.filter(report => report.jobId === id).sort((a, b) => b.generatedAt.localeCompare(a.generatedAt)),
      ...(draft ? { articleDraft: { article: draft.article, preflightReportHash: draft.preflightReportHash } } : {}),
      result,
    };
  }

  getSteps(id) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    return { items: job.stepRefs.map(stepId => state.contentDirectorSteps.find(step => step.id === stepId)).filter(Boolean) };
  }

  async getJobContext(id) {
    const job = await this.getJob(id);
    const state = this.state();
    let contentOps = null;
    if (this.contentOps) {
      try {
        const bootstrap = this.contentOps.bootstrap({ method: "local", actor: "content-director-context" });
        contentOps = {
          destinations: bootstrap.destinations,
          accounts: bootstrap.accounts,
          budgets: bootstrap.budgets,
          profiles: bootstrap.profiles,
          stories: bootstrap.stories,
          editions: bootstrap.editions,
        };
      } catch (error) {
        contentOps = { unavailable: true, code: error?.code ?? "CONTENT_OPS_CONTEXT_UNAVAILABLE" };
      }
    }
    return {
      schema: "pengmanager.content-director-context/v1",
      job,
      claims: state.claims,
      attachments: state.contentDirectorAttachments,
      contentOps,
      ...(job.productKnowledge ? {
        productKnowledge: job.productKnowledge,
        researchBundle: state.contentResearchBundles.findLast(row => row.jobId === id &&
          row.briefRevision === (job.briefRevision ?? 1)) ?? null,
      } : {}),
    };
  }

  async getFindings(id) {
    const job = await this.getJob(id);
    return {
      contentHash: job.result?.contentHash ?? null,
      resultHash: job.resultHash,
      items: job.findings ?? [],
      reports: job.reports,
    };
  }

  async patchBrief(id, input, ctx) {
    assertionAdmin(ctx);
    const current = await this.getJob(id);
    assertJobVersion(current, ctx.ifMatch);
    if (!["queued", "needs_input", "needs_resume", "blocked", "failed"].includes(current.status)) {
      fail(409, "CONTENT_BRIEF_NOT_EDITABLE", "当前 Job 已进入待审或终态，修改会改变已冻结结果；请新建 Job revision。");
    }
    const allowed = new Set(["audience", "goal", "language", "authorThoughts", "mustKeep", "mustAvoid", "targetLength", "allowWebResearch", "enableVisuals", "videoRightsConfirmed", "videoRightsNote", "shotPlan"]);
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !allowed.has(key))) {
      fail(400, "CONTENT_BRIEF_INVALID", "Brief 修改字段无效。");
    }
    const priorTargetLength = current.route.targetLength ?? current.input.targetLength;
    const merged = {
      ...current.input,
      ...structuredClone(input),
      explicitKind: current.artifactKind,
      ...(priorTargetLength ? { targetLength: { ...priorTargetLength, ...input.targetLength } } : {}),
    };
    const route = await this.resolveIntent(merged);
    if (route.artifactKind !== current.artifactKind) {
      fail(409, "CONTENT_ROUTE_CHANGE_REQUIRES_NEW_JOB", "切换内容生产线必须创建新 Job，不能改写原执行记录。");
    }
    const normalized = normalizeJobInput(route, merged, current.input.claimIds);
    const languageChanged = current.input.language !== normalized.language;
    if (languageChanged && current.stylePolicy) {
      fail(409, "CONTENT_STYLE_LANGUAGE_CHANGED", "修改文章语言需要创建新 Job，原任务的文风规则随版本冻结。");
    }
    const stylePolicy = languageChanged
      ? resolveArticleProsePolicy({ artifactKind: route.artifactKind, language: normalized.language, intent: normalized.intent })
      : null;
    await this.#write(`brief_patched:${id}`, input, ctx, (state, { actor, now }) => {
      const job = state.contentDirectorJobs.find(row => row.id === id);
      assertJobVersion(job, ctx.ifMatch);
      job.input = normalized;
      if (job.productKnowledge) job.briefRevision = (job.briefRevision ?? 1) + 1;
      if (stylePolicy) job.stylePolicy = stylePolicy;
      job.route = route;
      job.missing = upsertMissing(route.missing);
      job.status = job.missing.length ? "needs_input" : (job.awaitingExplicitStart ? "needs_resume" : "queued");
      job.resultRef = null;
      job.resultHash = null;
      job.visualSpecIds = [];
      job.findings = [];
      job.review = null;
      job.error = null;
      job.pauseRequested = false;
      job.outlineRef = null;
      job.editorialIllustration = null;
      job.revision += 1;
      job.updatedAt = now.toISOString();
      return contentDirectorEntity(job);
    });
    return this.getJob(id);
  }

  async freezeOutline(id, input, ctx) {
    assertionAdmin(ctx);
    if (input?.autoContinue === true && this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法启动文章任务。");
    const current = await this.getJob(id);
    assertJobVersion(current, ctx.ifMatch);
    if (!["article", "article_visual"].includes(current.artifactKind)) fail(409, "CONTENT_OUTLINE_NOT_APPLICABLE", "只有文章生产线可以冻结提纲。");
    if (!["queued", "needs_input", "needs_resume", "blocked", "failed"].includes(current.status)) {
      fail(409, "CONTENT_OUTLINE_NOT_EDITABLE", "当前 Job 已进入待审或终态；请新建 Job revision。");
    }
    const brief = await this.#briefContext(current);
    const outline = validateOutline(input?.outline, brief);
    const autoContinue = input?.autoContinue === true;
    const artifact = await this.#writeArtifact(id, `outline-frozen-${hashObject(outline).slice(0, 12)}.json`, outline, "application/json");
    const writeInput = current.awaitingExplicitStart ? { outline, autoContinue } : { outline };
    await this.#write(`outline_frozen:${id}`, writeInput, ctx, (state, { actor, now }) => {
      const job = state.contentDirectorJobs.find(row => row.id === id);
      assertJobVersion(job, ctx.ifMatch);
      const revision = {
        id: `CDV-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-director-revision/v1",
        jobId: id,
        kind: "outline",
        revision: state.contentDirectorRevisions.filter(row => row.jobId === id && row.kind === "outline").length + 1,
        hash: hashObject(outline),
        artifact,
        createdBy: actor,
        createdAt: now.toISOString(),
      };
      state.contentDirectorRevisions.push(revision);
      if (!job.artifacts.some(item => item.name === artifact.name && item.sha256 === artifact.sha256)) job.artifacts.push(artifact);
      job.outlineRef = { revisionId: revision.id, hash: revision.hash, artifact };
      job.missing = [];
      if (autoContinue) delete job.awaitingExplicitStart;
      job.status = job.awaitingExplicitStart ? "needs_resume" : "queued";
      job.error = null;
      job.pauseRequested = false;
      job.resultRef = null;
      job.resultHash = null;
      job.visualSpecIds = [];
      job.findings = [];
      job.editorialIllustration = null;
      job.revision += 1;
      job.updatedAt = now.toISOString();
      return contentDirectorEntity(job);
    });
    if (autoContinue && this.autoStart) this.#schedule(id);
    return this.getJob(id);
  }

  async bindArticleIllustrations(id, input, ctx) {
    const actor = assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法接收文章配图回执。");
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== 1 || !Object.hasOwn(input, "receiptId") ||
        typeof input.receiptId !== "string" || !/^AIR-[a-f0-9]{24}$/u.test(input.receiptId)) {
      fail(400, "ARTICLE_ILLUSTRATION_RECEIPT_INVALID", "必须提交已登记的原生设计回执 ID。");
    }
    const scope = "article_illustrations_bound:" + id;
    const keyHash = hashObject({ actor, scope, key: ctx.idempotencyKey });
    const prior = this.state().contentDirectorRequests.find(row => row.keyHash === keyHash);
    if (prior) {
      if (prior.requestHash !== hashObject(input)) fail(409, "IDEMPOTENCY_CONFLICT", "幂等键已用于不同配图回执。");
      return this.getJob(id);
    }
    const job = this.state().contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    assertJobVersion(job, ctx.ifMatch);
    const design = job.editorialIllustration;
    if (!canBindIllustrations(job)) {
      fail(409, "ARTICLE_ILLUSTRATION_BINDING_NOT_READY", "当前 Job 没有可绑定的正文图文设计请求。");
    }
    if (design.receiptId === input.receiptId) return this.getJob(id);
    if (typeof this.articleIllustrationVerifier !== "function") {
      fail(503, "ARTICLE_ILLUSTRATION_VERIFIER_UNAVAILABLE", "原生视觉工位回执核验未配置。");
    }
    const draft = await this.#readIllustrationDraft(job);
    const verified = await this.articleIllustrationVerifier({
      jobId: id, requestId: design.requestId, draftHash: design.draftHash, article: draft.article, input,
    });
    const images = verified?.images;
    if (verified?.receiptId !== input.receiptId || !SHA256.test(verified?.receiptHash ?? "") ||
        !Array.isArray(images) || images.length < ARTICLE_MIN_ILLUSTRATIONS || new Set(images.map(row => row?.sha256)).size !== images.length) {
      fail(422, "ARTICLE_ILLUSTRATION_RECEIPT_INVALID", "原生回执没有提供足量、互异的实际配图。");
    }
    const sectionKeys = new Set(draft.article.sections.map(section => section.key));
    const checked = [];
    const decodedImages = [];
    for (const [index, image] of images.entries()) {
      if (!Buffer.isBuffer(image.bytes) || !["image/png", "image/jpeg"].includes(image.mime) ||
          bytesHash(image.bytes) !== image.sha256 || !sectionKeys.has(image.sectionKey) ||
          !isMeaningfulIllustrationText(image.alt) || !isMeaningfulIllustrationText(image.caption) ||
          !image.provenance || typeof image.provenance !== "object" || Array.isArray(image.provenance)) {
        fail(422, "ARTICLE_ILLUSTRATION_RECEIPT_INVALID", "配图字节、原生来源或关联正文段落未通过核验。");
      }
      const { title, alt, caption, sectionKey } = image;
      const provenance = summarizeIllustrationProvenance(image.provenance, image.sha256);
      const generated = provenance.source.type === "generated";
      const aiDisclosure = job.input.language === "en-US" ? "AI-generated illustration" : "AI 合成示意";
      const disclosure = generated ? aiDisclosure : "";
      const spec = {
        kind: EDITORIAL_ILLUSTRATION_KIND,
        title: boundedText(title, "配图标题", 200),
        alt: boundedText(alt, "配图替代文本", 1000),
        caption: boundedText(disclosure && !caption.includes(disclosure) ? caption + "（" + disclosure + "）" : caption, "配图说明", 2000),
        sectionKey,
      };
      const specHash = hashObject({ ...spec, provenance, sha256: image.sha256 });
      const visualId = stableVisualId(id, index, hashObject({ draftHash: design.draftHash, receiptHash: verified.receiptHash, specHash }));
      let metrics;
      try {
        metrics = await assertEditorialImageBytes(image.bytes, { mime: image.mime });
      } catch (error) {
        if (error?.code?.startsWith("ARTICLE_ILLUSTRATION_")) throw error;
        fail(422, "ARTICLE_ILLUSTRATION_IMAGE_INVALID", "配图字节未通过实际图片格式校验。");
      }
      if (decodedImages.some(previous => editorialImagesMatch(previous, metrics))) {
        fail(422, "ARTICLE_ILLUSTRATION_DUPLICATE", "配图解码后的画面必须互异。");
      }
      decodedImages.push(metrics);
      const rendered = { width: metrics.width, height: metrics.height, pixelHash: metrics.pixelHash };
      checked.push({ image, index, provenance, rendered, spec, specHash, visualId });
    }
    const rows = [];
    for (const { image, index, provenance, rendered, spec, specHash, visualId } of checked) {
      const mime = image.mime;
      const asset = await this.#writeArtifact(id, visualId + (mime === "image/png" ? ".png" : ".jpg"), image.bytes, mime);
      rows.push({
        id: visualId, schema: "pengmanager.article-illustration/v1", jobId: id, index, spec, specHash,
        sourceHash: design.draftHash, rendered, artifacts: [asset],
        production: { receiptId: verified.receiptId, receiptHash: verified.receiptHash, provenance },
        createdAt: this.clock().toISOString(),
      });
    }
    await this.#write(scope, input, ctx, state => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      if (!canBindIllustrations(row) || row.editorialIllustration?.requestId !== design.requestId) {
        fail(409, "ARTICLE_ILLUSTRATION_BINDING_NOT_READY", "正文快照或配图请求已变化，请刷新后核对。");
      }
      for (const visual of rows) {
        if (!state.visualSpecs.some(item => item.id === visual.id)) state.visualSpecs.push(visual);
        for (const artifact of visual.artifacts) {
          if (!row.artifacts.some(item => item.name === artifact.name)) row.artifacts.push(artifact);
        }
      }
      const visualIds = rows.map(visual => visual.id);
      const bindingHistory = [...(design.bindingHistory ?? [])];
      if (design.status === "bound") bindingHistory.push({
        receiptId: design.receiptId, receiptHash: design.receiptHash, visualIds: design.visualIds,
        resultRef: row.resultRef, resultHash: row.resultHash,
      });
      row.editorialIllustration = { ...design, status: "bound", receiptId: verified.receiptId, receiptHash: verified.receiptHash, visualIds,
        ...(bindingHistory.length ? { bindingHistory } : {}) };
      row.visualSpecIds = visualIds;
      row.resultRef = null;
      row.resultHash = null;
      row.findings = [];
      row.status = "queued";
      row.missing = row.missing.filter(value => value !== EDITORIAL_VISUAL_REQUIREMENT);
      row.error = null;
      row.currentStep = "article.illustration.bind";
      row.revision += 1;
      row.updatedAt = this.clock().toISOString();
      return contentDirectorEntity(row);
    });
    if (this.autoStart) this.#schedule(id);
    return this.getJob(id);
  }

  async startJob(id, ctx) {
    const actor = assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法启动内容任务。");
    const job = await this.#readJob(id);
    const scope = "article_illustration_upgrade:" + id;
    const keyHash = hashObject({ actor, scope, key: ctx.idempotencyKey });
    if (this.state().contentDirectorRequests.some(row => row.keyHash === keyHash)) return this.getJob(id);
    if (job.status === "needs_review" && editorialVisualGate(job)) return this.#stageHistoricalArticle(job, scope, ctx);
    if (job.missing.length) fail(409, "CONTENT_JOB_NEEDS_INPUT", "任务仍缺少必要输入。", { missing: job.missing });
    if (!["queued", "needs_resume", "blocked", "failed"].includes(job.status)) {
      fail(409, "CONTENT_JOB_NOT_STARTABLE", `当前状态 ${job.status} 不能启动。`);
    }
    await this.store.mutate({
      type: "content_director.job_started",
      actor: ctx.actor,
      payload: { jobId: id },
    }, state => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      delete row.awaitingExplicitStart;
      row.status = "queued";
      row.error = null;
      row.pauseRequested = false;
      row.revision += 1;
      row.updatedAt = this.clock().toISOString();
      return row;
    });
    if (this.autoStart) this.#schedule(id);
    return this.getJob(id);
  }

  async #stageHistoricalArticle(job, scope, ctx) {
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法冻结历史文章配图请求。");
    assertJobVersion(job, ctx.ifMatch);
    const original = job.result;
    const oldArticle = original?.article;
    const persona = job.persona ?? YAO_AYI_PERSONA_CONTRACT;
    if (!oldArticle || !Array.isArray(oldArticle.sections) || oldArticle.sections.length < 3 ||
        !Array.isArray(original.research?.sources) || !original.outline ||
        oldArticle.body !== composeArticleBody(oldArticle.sections) ||
        articleHash(oldArticle, persona) !== job.resultHash || original.contentHash !== job.resultHash ||
        !matchesArticleStyle(original, job.stylePolicy)) {
      fail(409, "ARTICLE_ILLUSTRATION_HISTORY_UNVERIFIED", "历史文章的全文、章节与冻结摘要无法准确核对。");
    }
    const article = { ...oldArticle, blocks: buildArticleBlocks(oldArticle.sections), visualSpecRefs: [] };
    delete article.visualBundleHash;
    const bareHash = articleHash(article, persona);
    const report = job.reports
      .filter(item => item.phase === "quality.review" && item.contentHash === bareHash &&
        confirmsArticleStyleAudit(item, job.stylePolicy))
      .sort((a, b) => (b.repairRound ?? 0) - (a.repairRound ?? 0))[0];
    const brief = await this.#briefContext(job);
    const deterministic = deterministicArticleFindings(article, {
      ...brief.targetLength,
      stylePolicy: job.stylePolicy,
      allowedUrls: [...original.research.sources.map(row => row.url), ...brief.claims.map(row => row.source)
        .filter(value => /^https?:\/\//iu.test(String(value)))],
      mustKeep: brief.mustKeep,
      mustAvoid: brief.mustAvoid,
      persona,
    });
    if (!report || !Array.isArray(report.findings) || !SHA256.test(report.reportHash ?? "") ||
        openArticleBlockers(report.findings, { preflight: true }).length ||
        deterministic.some(row => row.severity === "blocker" || row.severity === "major") ||
        hashObject(brief.claims) !== hashObject(original.research.claims ?? [])) {
      fail(409, "ARTICLE_ILLUSTRATION_HISTORY_UNVERIFIED", "历史文章没有可复用的同一正文、真实来源与通过初审的证据。");
    }
    const draft = { article, outline: original.outline, research: original.research, briefHash: hashObject(brief), preflightReportHash: report.reportHash };
    const design = await this.#writeIllustrationDraft(job, draft);
    await this.#write(scope, { resultHash: job.resultHash }, ctx, state => {
      const current = state.contentDirectorJobs.find(row => row.id === job.id);
      assertJobVersion(current, ctx.ifMatch);
      if (current.status !== "needs_review" || current.resultHash !== job.resultHash || current.editorialIllustration?.status === "bound") {
        fail(409, "ARTICLE_ILLUSTRATION_HISTORY_CHANGED", "历史文章状态或冻结结果已变化，请读取最新版本。");
      }
      if (!current.artifacts.some(item => item.name === design.draftArtifact.name)) current.artifacts.push(design.draftArtifact);
      current.editorialIllustration = {
        ...design, previousResultRef: current.resultRef, previousResultHash: current.resultHash,
      };
      current.status = "needs_input";
      current.missing = upsertMissing([...current.missing, EDITORIAL_VISUAL_REQUIREMENT]);
      current.currentStep = "article.illustration.request";
      current.resultRef = null;
      current.resultHash = null;
      current.visualSpecIds = [];
      current.findings = report.findings.filter(row => !isPrematureVisualFinding(row));
      current.review = null;
      current.error = null;
      current.revision += 1;
      current.updatedAt = this.clock().toISOString();
      return contentDirectorEntity(current);
    });
    return this.getJob(job.id);
  }

  async processJob(id) {
    if (this.#running.has(id)) fail(409, "CONTENT_JOB_BUSY", "此内容 Job 已在执行。");
    if (this.#running.size >= MAX_JOBS_RUNNING) {
      return this.getJob(id);
    }
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    if (!["queued", "needs_resume", "running"].includes(job.status)) return this.getJob(id);
    this.#running.add(id);
    try {
      if (job.status !== "running") {
        await this.store.mutate({
          type: "content_director.job_running",
          actor: "content-director-worker",
          payload: { jobId: id },
        }, state => {
          const row = state.contentDirectorJobs.find(item => item.id === id);
          row.status = "running";
          row.revision += 1;
          row.updatedAt = this.clock().toISOString();
          return row;
        });
      }
      return await this.#executeJob(id);
    } finally {
      this.#running.delete(id);
      this.#scheduleDrain();
    }
  }

  async #executeJob(id) {
    try {
      const job = this.state().contentDirectorJobs.find(row => row.id === id);
      if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
      if (!["running", "queued", "needs_resume"].includes(job.status)) return this.getJob(id);
      await this.#assertLive(id);
      if (job.artifactKind === "article" || job.artifactKind === "article_visual") {
        await this.#processArticle(id);
      } else if (job.artifactKind === "pure_visual") {
        await this.#processPureVisual(id);
      } else {
        await this.#processVideo(id);
      }
      return this.getJob(id);
    } catch (error) {
      await this.#markJobFailure(id, error);
      throw error;
    }
  }

  async pauseJob(id, ctx) {
    assertionAdmin(ctx);
    const current = await this.getJob(id);
    assertJobVersion(current, ctx.ifMatch);
    await this.store.mutate({ type: "content_director.job_pause_requested", actor: ctx.actor, payload: { jobId: id } }, state => {
      const job = state.contentDirectorJobs.find(row => row.id === id);
      if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
      if (!["queued", "running", "needs_resume"].includes(job.status)) fail(409, "CONTENT_JOB_NOT_PAUSABLE", "当前任务不能暂停。");
      assertJobVersion(job, ctx.ifMatch);
      job.pauseRequested = true;
      if (!this.#running.has(id)) job.status = "needs_resume";
      job.revision += 1;
      job.updatedAt = this.clock().toISOString();
      return job;
    });
    return this.getJob(id);
  }

  async resumeJob(id, ctx) {
    assertionAdmin(ctx);
    if (this.mode !== "enabled") fail(409, "CONTENT_DIRECTOR_READ_ONLY", "当前模式无法恢复执行内容任务。");
    const job = await this.getJob(id);
    assertJobVersion(job, ctx.ifMatch);
    if (!["needs_resume", "running"].includes(job.status) || job.pauseRequested !== true) {
      fail(409, "CONTENT_JOB_NOT_PAUSED", "只有已请求暂停的 Job 可以从暂停状态恢复。");
    }
    await this.store.mutate({ type: "content_director.job_resume_requested", actor: ctx.actor, payload: { jobId: id } }, state => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      row.pauseRequested = false;
      delete row.awaitingExplicitStart;
      row.status = "queued";
      row.revision += 1;
      row.updatedAt = this.clock().toISOString();
      return row;
    });
    if (this.autoStart) this.#schedule(id);
    return this.getJob(id);
  }

  async cancelJob(id, ctx) {
    assertionAdmin(ctx);
    const current = await this.getJob(id);
    assertJobVersion(current, ctx.ifMatch);
    await this.store.mutate({ type: "content_director.job_cancelled", actor: ctx.actor, payload: { jobId: id } }, state => {
      const job = state.contentDirectorJobs.find(row => row.id === id);
      if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
      assertJobVersion(job, ctx.ifMatch);
      if (TERMINAL.has(job.status) && job.status !== "failed") fail(409, "CONTENT_JOB_NOT_CANCELLABLE", "任务已经进入终态。");
      job.pauseRequested = false;
      job.status = "cancelled";
      job.cancelledAt = this.clock().toISOString();
      job.revision += 1;
      job.updatedAt = job.cancelledAt;
      return job;
    });
    return this.getJob(id);
  }

  async approveJob(id, input, ctx) {
    assertionAdmin(ctx);
    if (input?.reviewed !== true) fail(422, "EXACT_REVIEW_REQUIRED", "必须明确确认已阅读完整结果、审核问题和视觉附件。");
    const job = await this.#readJob(id);
    assertJobVersion(job, ctx.ifMatch);
    if (job.status !== "needs_review" || !job.result) fail(409, "CONTENT_JOB_NOT_REVIEWABLE", "只有待审且结果完整的 Job 可以批准。");
    await this.#assertArticleVisualsReady(job);
    const expectedResultHash = job.artifactKind === "pure_visual"
      ? job.result.contentHash
      : job.result.article
        ? articleHash(job.result.article, job.persona ?? YAO_AYI_PERSONA_CONTRACT)
        : job.result.contentHash;
    if (input.contentHash !== job.result.contentHash || input.contentHash !== expectedResultHash) {
      fail(409, "CONTENT_RESULT_CHANGED", "批准目标不是当前完整内容快照。");
    }
    if (["article", "article_visual"].includes(job.artifactKind) &&
        !job.reports.some(report => report.phase === "quality.final" && report.contentHash === input.contentHash)) {
      fail(409, "CONTENT_FINAL_AUDIT_REQUIRED", "当前内容快照没有绑定同一 hash 的最终独立审核报告。");
    }
    const openBlocking = (job.findings ?? []).filter(row => ["blocker", "major"].includes(row.severity) && row.status === "open");
    if (openBlocking.length) fail(422, "CONTENT_AUDIT_BLOCKED", "仍有 blocker 或 major 未解决。", { findings: openBlocking });
    await this.#write(`job_approved:${id}`, { contentHash: input.contentHash, note: input.note ?? "" }, ctx, (state, { actor, now }) => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      row.status = "approved";
      row.review = {
        reviewedBy: actor, reviewedAt: now.toISOString(), contentHash: input.contentHash,
        note: boundedText(input.note ?? "", "审核说明", 4000, { optional: true }),
        ...(job.stylePolicy ? { stylePolicy: job.stylePolicy, styleAuditReportHash: job.result.styleAuditReportHash } : {}),
      };
      row.revision += 1;
      row.updatedAt = now.toISOString();
      return contentDirectorEntity(row);
    });
    return this.getJob(id);
  }

  async materializeEdition(id, input, ctx) {
    assertionAdmin(ctx);
    if (!this.editorial) fail(503, "EDITORIAL_SERVICE_UNAVAILABLE", "编辑出版服务未配置。");
    const job = await this.#readJob(id);
    assertJobVersion(job, ctx.ifMatch);
    if (job.status !== "approved" || !job.result?.article) fail(409, "CONTENT_JOB_NOT_APPROVED", "只有已批准文章可以物化为 Edition。");
    await this.#assertArticleVisualsReady(job);
    if (input?.contentHash !== job.result.contentHash || job.review?.contentHash !== job.result.contentHash) {
      fail(409, "CONTENT_RESULT_CHANGED", "物化目标不是已批准快照。");
    }
    const assetRefs = [];
    if (job.result.visuals?.length) {
      if (!this.mediaAssets) fail(503, "MEDIA_SERVICE_UNAVAILABLE", "视觉包物化需要媒体服务。");
      if (input.visualRightsConfirmed !== true) fail(422, "VISUAL_RIGHTS_REVIEW_REQUIRED", "请核对每张图的内容、来源、版权与隐私后再物化。");
      const rightsNote = boundedText(input.visualRightsNote, "visualRightsNote", 2000);
      for (const visual of job.result.visuals) {
        const provenance = visual.production?.provenance;
        const illustrationSourceType = provenance?.source?.type ?? provenance?.sourceKind;
        if (isEditorialIllustration(visual) && !ARTICLE_ILLUSTRATION_SOURCE_TYPES.includes(illustrationSourceType)) {
          fail(409, "ARTICLE_ILLUSTRATION_SOURCE_UNVERIFIED", "文章配图缺少已核验的来源分类。");
        }
        const illustrationAttribution = illustrationSourceType === "licensed"
          ? normalizeOpenImageAttribution(provenance.source?.attribution)
          : null;
        const image = visual.artifacts.find(item => ["image/png", "image/jpeg"].includes(item.mime));
        if (!image) fail(409, "VISUAL_IMAGE_MISSING", "视觉包缺少已核验的 PNG 或 JPEG。");
        const bytes = (await this.readArtifact(id, image.name)).bytes;
        const uploadCtx = {
          ...ctx,
          idempotencyKey: hashObject({ jobId: id, visualId: visual.id, action: "upload" }).slice(0, 64),
        };
        // An internal hash can resemble a phone number. Preserve accepted display names for idempotent replays.
        const name = scanSensitiveText(image.name).length ? undefined : image.name;
        const asset = await this.mediaAssets.upload(Readable.from([bytes]), {
          contentType: image.mime,
          contentLength: bytes.length,
          name,
          expectedSha256: image.sha256,
        }, uploadCtx);
        const reviewed = await this.mediaAssets.review(asset.id, {
          sha256: asset.sha256,
          rightsConfirmed: true,
          privacyConfirmed: true,
          rightsNote,
          ...(isEditorialIllustration(visual) ? { illustrationSourceType } : {}),
          ...(illustrationAttribution ? { illustrationAttribution } : {}),
        }, {
          ...uploadCtx,
          ifMatch: asset.etag,
          idempotencyKey: hashObject({ jobId: id, visualId: visual.id, action: "review" }).slice(0, 64),
        });
        assetRefs.push({
          assetId: reviewed.id,
          sha256: reviewed.sha256,
          role: "image",
          alt: visual.spec.alt,
          caption: visual.spec.caption || "",
          locale: job.input.language,
        });
      }
    }
    const state = this.state();
    const claimIds = job.input.claimIds;
    claimRows(state, claimIds);
    const materializeStep = await this.#beginStep(id, "edition.materialize", `${job.result.contentHash}:${job.input.language}`, {
      contentHash: job.result.contentHash,
      storyId: job.editorialRef?.storyId ?? null,
      language: job.input.language,
    });
    let story = job.editorialRef?.storyId ? this.editorial.getStory(job.editorialRef.storyId) : null;
    if (!story) {
      story = await this.editorial.createStory({
        workingTitle: job.result.article.title,
        claimIds,
        topicIds: ["content-director", job.artifactKind, ...(job.result.article.tags ?? [])],
      }, ctx);
    }
    const currentStory = this.editorial.getStory(story.id);
    const imageBlocks = assetRefs.map((ref, index) => ({
      sectionKey: job.result.visuals[index].spec.sectionKey,
      block: { type: "image", assetId: ref.assetId, alt: ref.alt, caption: ref.caption },
    }));
    const pureVisual = job.artifactKind === "pure_visual";
    const visualBody = pureVisual
      ? job.result.visuals.map(visual => visual.spec.caption || visual.spec.alt).filter(Boolean).join("\n\n") || "视觉内容包"
      : job.result.article.body;
    const edition = await this.editorial.createEdition(story.id, {
      locale: job.input.language,
      format: pureVisual ? "image_text" : "article",
      title: job.result.article.title,
      summary: pureVisual ? (job.result.visuals[0]?.spec.caption || job.result.visuals[0]?.spec.alt || "") : job.result.article.summary,
      body: visualBody,
      blocks: pureVisual
        ? imageBlocks.map(row => row.block)
        : buildArticleBlocks(job.result.article.sections, imageBlocks),
      claimIds,
      assetRefs,
    }, { ...ctx, ifMatch: currentStory.etag });
    await this.#finishStep(id, materializeStep, {
      output: {
        storyId: story.id,
        editionId: edition.id,
        editionSnapshotHash: edition.snapshotHash,
        contentHash: job.result.contentHash,
      },
    });
    await this.store.mutate({
      type: "content_director.materialized",
      actor: ctx.actor,
      payload: { jobId: id, storyId: story.id, editionId: edition.id, contentHash: job.result.contentHash },
    }, next => {
      const row = next.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      row.editorialRef = { storyId: story.id, editionId: edition.id, materializedAt: this.clock().toISOString() };
      row.status = "completed";
      row.revision += 1;
      row.updatedAt = this.clock().toISOString();
      return row;
    });
    return {
      jobId: id,
      persona: YAO_AYI_PERSONA_CONTRACT,
      story,
      edition,
      visualArtifacts: job.result.visuals ?? [],
    };
  }

  async createContentOpsPlan(id, input, ctx) {
    assertionAdmin(ctx);
    if (!this.contentOps) fail(503, "CONTENT_OPS_UNAVAILABLE", "内容运营师服务未配置。");
    const job = await this.#readJob(id);
    assertJobVersion(job, ctx.ifMatch);
    if (job.status !== "completed" || !job.editorialRef?.editionId) {
      fail(409, "CONTENT_EDITION_REQUIRED", "先物化不可变 Edition，再创建平台适配计划。");
    }
    await this.#assertArticleVisualsReady(job);
    const planInput = {
      storyId: job.editorialRef.storyId,
      editionId: job.editorialRef.editionId,
      targets: input?.targets,
      goal: input?.goal ?? (job.input.goal || job.result.article?.title || job.input.intent),
      budgetAuthorizationId: input?.budgetAuthorizationId ?? null,
      sourceArtifactIds: input?.sourceArtifactIds ?? [],
      nativeInputs: input?.nativeInputs ?? [],
    };
    const generated = this.contentOps.planTemplate(planInput, ctx);
    const packageValue = {
      schema: "pengmanager.content-publish-package/v1",
      jobId: id,
      persona: YAO_AYI_PERSONA_CONTRACT,
      editionId: job.editorialRef.editionId,
      editionHash: this.editorial.getEdition(job.editorialRef.editionId).snapshotHash,
      plan: generated.plan,
      gaps: generated.gaps,
      sourceRefs: generated.sourceRefs,
      publicationAuthorized: false,
      generatedAt: this.clock().toISOString(),
    };
    packageValue.packageHash = hashObject(packageValue);
    const artifact = await this.#writeArtifact(id, `content-ops-plan-${packageValue.packageHash.slice(0, 12)}.json`, packageValue, "application/json");
    const result = await this.#write(`content_ops_plan:${id}`, input, ctx, (state, { actor, now }) => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      const record = {
        id: `CPP-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-publish-package/v1",
        jobId: id,
        type: "content_ops_plan",
        packageHash: packageValue.packageHash,
        artifact,
        editionId: job.editorialRef.editionId,
        editionHash: packageValue.editionHash,
        gaps: generated.gaps,
        publicationAuthorized: false,
        createdBy: actor,
        createdAt: now.toISOString(),
      };
      state.contentPublishPackages.push(record);
      if (!row.artifacts.some(item => item.name === artifact.name && item.sha256 === artifact.sha256)) row.artifacts.push(artifact);
      row.contentOpsPlan = { packageId: record.id, packageHash: record.packageHash, artifact, gaps: generated.gaps };
      row.revision += 1;
      row.updatedAt = now.toISOString();
      return { ...structuredClone(record), plan: packageValue.plan, sourceRefs: generated.sourceRefs, etag: contentDirectorEtag(record) };
    });
    const step = await this.#beginStep(id, "content_ops.plan", packageValue.packageHash, {
      editionId: job.editorialRef.editionId,
      targetCount: generated.plan.targets.length,
    });
    await this.#finishStep(id, step, {
      output: { packageHash: packageValue.packageHash, gaps: generated.gaps.length, targetCount: generated.plan.targets.length },
      artifact,
    });
    return result;
  }

  async reviseVisuals(id, input, ctx) {
    assertionAdmin(ctx);
    const job = await this.#readJob(id);
    assertJobVersion(job, ctx.ifMatch);
    if (!isArticleJob(job) && job.artifactKind !== "pure_visual") fail(409, "CONTENT_VISUAL_REVISION_NOT_APPLICABLE", "当前 Job 没有可修订的视觉包。");
    if (!["needs_review", "blocked", "approved"].includes(job.status) || !job.result) {
      fail(409, "CONTENT_VISUAL_REVISION_NOT_EDITABLE", "当前状态不能修订视觉包。");
    }
    await this.#assertArticleVisualsReady(job, { requireAudit: false });
    if (!Array.isArray(input?.orderedVisualIds) || input.orderedVisualIds.length !== job.visualSpecs.length ||
        new Set(input.orderedVisualIds).size !== input.orderedVisualIds.length ||
        input.orderedVisualIds.some(visualId => !job.visualSpecs.some(row => row.id === visualId))) {
      fail(400, "CONTENT_VISUAL_ORDER_INVALID", "视觉顺序必须完整包含当前全部图表且不得重复。");
    }
    const updates = Array.isArray(input.updates) ? input.updates : [];
    if (updates.length > 4 || updates.some(update => !update || typeof update !== "object" ||
        !job.visualSpecs.some(row => row.id === update.visualId))) {
      fail(400, "CONTENT_VISUAL_UPDATE_INVALID", "视觉更新必须绑定当前图表，最多 4 项。");
    }
    const sourceHash = job.editorialIllustration?.draftHash ?? null;
    const authorizedClaimIds = job.input.claimIds ?? [];
    const activeById = new Map(job.visualSpecs.map(row => [row.id, row]));
    const revisions = input.orderedVisualIds.map(visualId => {
      const source = activeById.get(visualId);
      const update = updates.find(row => row.visualId === visualId);
      if (update && isEditorialIllustration(source)) {
        fail(409, "ARTICLE_ILLUSTRATION_IMMUTABLE", "原生配图的字节、图注和段落归属随其已核验回执冻结。");
      }
      const spec = update?.spec
        ? normalizeVisualPlan({ visuals: [update.spec] }, { articleHash: sourceHash, authorizedClaimIds }).visuals[0]
        : structuredClone(source.spec);
      return { source, spec };
    });
    const visualForm = jobArticleVisualForm(job);
    assertTechnicalVisualKinds(visualForm, revisions.filter(row => !isEditorialIllustration(row.source)).map(row => row.spec), 409);
    const nextVisuals = [];
    for (const [index, { source, spec }] of revisions.entries()) {
      const specHash = isEditorialIllustration(source) ? source.specHash : hashObject(spec);
      if (specHash === source.specHash) {
        nextVisuals.push({ ...source, index });
        continue;
      }
      const nextId = `VIS-${hashObject({ jobId: id, supersedes: source.id, specHash }).slice(0, 20)}`;
      const existing = this.state().visualSpecs.find(row => row.id === nextId && row.jobId === id);
      if (existing) {
        nextVisuals.push({ ...existing, index });
        continue;
      }
      const svg = renderVisualSvg(spec);
      const png = await renderVisualPng(spec);
      const rendered = await inspectRenderedVisual(png.bytes);
      const artifacts = [
        await this.#writeArtifact(id, `${nextId}.json`, { ...spec, mermaidSource: mermaidSource(spec) }, "application/json"),
        await this.#writeArtifact(id, `${nextId}.svg`, svg.bytes, "image/svg+xml"),
        await this.#writeArtifact(id, `${nextId}.png`, png.bytes, "image/png"),
      ];
      nextVisuals.push({
        id: nextId,
        schema: "pengmanager.visual-spec-result/v1",
        jobId: id,
        index,
        spec,
        mermaidSource: mermaidSource(spec),
        specHash,
        sourceHash,
        rendered,
        ...(visualForm ? { production: { renderer: "content-director.visual-renderer", form: spec.kind } } : {}),
        supersedes: source.id,
        artifacts,
        createdAt: this.clock().toISOString(),
      });
    }
    const article = job.result.article ? withArticleVisuals(job.result.article, nextVisuals, job.editorialIllustration) : null;
    if (nextVisuals.length === job.result.visuals?.length && nextVisuals.every((row, index) => row.id === job.result.visuals[index].id)) return job;
    let findings = [];
    let report = null;
    if (isArticleJob(job)) {
      const allowedUrls = [
        ...(job.result.research?.sources ?? []).map(row => row.url),
        ...(job.input.claimIds ?? []).map(claimId => this.state().claims.find(claim => claim.id === claimId)?.source)
          .filter(value => /^https?:\/\//i.test(String(value))),
      ];
      const deterministicFindings = deterministicArticleFindings(article, {
        ...job.route.targetLength,
        stylePolicy: job.stylePolicy,
        allowedUrls,
        mustKeep: job.input.mustKeep,
        mustAvoid: job.input.mustAvoid,
        persona: YAO_AYI_PERSONA_CONTRACT,
      });
      report = await this.#auditArticle(id, {
        phase: "quality.final",
        article,
        brief: await this.#briefContext(job),
        research: job.result.research,
        deterministicFindings,
        visuals: nextVisuals,
        final: true,
      });
      findings = report.findings;
    }
    const blocking = findings.filter(row => ["blocker", "major"].includes(row.severity) && row.status === "open");
    const contentHash = job.artifactKind === "pure_visual"
      ? hashObject({ persona: job.persona ?? YAO_AYI_PERSONA_CONTRACT, visuals: nextVisuals.map(row => row.specHash) })
      : articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const result = {
      ...structuredClone(job.result),
      persona: YAO_AYI_PERSONA_CONTRACT,
      article,
      visuals: nextVisuals,
      findings,
      contentHash,
      ...(job.stylePolicy ? { styleAuditReportHash: report.reportHash } : {}),
      complete: blocking.length === 0,
      revisedAt: this.clock().toISOString(),
    };
    const packageArtifact = await this.#writeArtifact(id, `content-package-${contentHash.slice(0, 12)}.json`, result, "application/json");
    await this.#write(`visual_revision:${id}:${contentHash}`, input, ctx, (state, { actor, now }) => {
      const row = state.contentDirectorJobs.find(item => item.id === id);
      assertJobVersion(row, ctx.ifMatch);
      for (const visual of nextVisuals) {
        if (!state.visualSpecs.some(item => item.id === visual.id && item.jobId === id)) state.visualSpecs.push(visual);
        for (const artifact of visual.artifacts) {
          if (!row.artifacts.some(item => item.name === artifact.name && item.sha256 === artifact.sha256)) row.artifacts.push(artifact);
        }
      }
      state.contentDirectorRevisions.push({
        id: `CDV-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-director-revision/v1",
        jobId: id,
        kind: "visuals",
        revision: state.contentDirectorRevisions.filter(item => item.jobId === id && item.kind === "visuals").length + 1,
        hash: contentHash,
        artifact: packageArtifact,
        createdBy: actor,
        createdAt: now.toISOString(),
      });
      if (!row.artifacts.some(item => item.name === packageArtifact.name && item.sha256 === packageArtifact.sha256)) row.artifacts.push(packageArtifact);
      row.visualSpecIds = nextVisuals.map(visual => visual.id);
      row.resultRef = packageArtifact;
      row.resultHash = contentHash;
      row.findings = findings;
      row.review = null;
      row.status = blocking.length ? "blocked" : "needs_review";
      row.revision += 1;
      row.updatedAt = now.toISOString();
      return contentDirectorEntity(row);
    });
    return this.getJob(id);
  }

  getPublicationStatus(id) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    const statuses = {
      routed: true,
      generated: Boolean(job.resultRef),
      ...(isArticleJob(job) ? { articleIllustrationsBound: job.editorialIllustration?.status === "bound" } : {}),
      reviewed: Boolean(job.review),
      editionMaterialized: Boolean(job.editorialRef?.editionId),
      contentOpsPlanned: Boolean(job.contentOpsPlan),
      publicSitePublished: false,
      externalPlatformPublished: false,
    };
    let story = null;
    let edition = null;
    let releases = [];
    if (job.editorialRef?.storyId && this.editorial) {
      story = this.editorial.getStory(job.editorialRef.storyId);
      edition = job.editorialRef.editionId ? this.editorial.getEdition(job.editorialRef.editionId) : null;
      releases = story.releases ?? [];
      statuses.publicSitePublished = releases.some(release => release.status === "published" && release.receipt?.dataMode === "real");
      statuses.publicSiteLiveUnverified = releases.some(release => release.status === "live_unverified");
    }
    statuses.externalPlatformPublished = (job.externalReceipts ?? []).some(receipt => receipt.dataMode === "real" && receipt.verifiedAt);
    return {
      schema: "pengmanager.content-publication-status/v1",
      jobId: id,
      statuses,
      editorial: job.editorialRef ?? null,
      contentOpsPlan: job.contentOpsPlan ?? null,
      story,
      edition,
      releases,
      contentOpsJob: job.contentOpsPlan?.jobId && this.contentOps
        ? this.#safeContentOpsJob(job.contentOpsPlan.jobId)
        : null,
      publicationAuthorized: false,
      externalPublicationAuthorized: false,
    };
  }

  #safeContentOpsJob(jobId) {
    try { return this.contentOps.getJob(jobId, { method: "local", actor: "content-director-read" }); }
    catch (error) { return { unavailable: true, code: error?.code ?? "CONTENT_OPS_UNAVAILABLE" }; }
  }

  async readArtifact(jobIdValue, name) {
    if (!ARTIFACT_NAME.test(name ?? "")) fail(400, "CONTENT_ARTIFACT_INVALID", "附件名称无效。");
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === jobIdValue);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    const artifact = job.artifacts.find(row => row.name === name);
    if (!artifact) fail(404, "CONTENT_ARTIFACT_NOT_FOUND", "找不到任务附件。");
    const root = await this.#ensureArtifactRoot();
    const directory = join(root, job.id);
    const file = join(directory, name);
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== artifact.bytes) {
      fail(409, "CONTENT_ARTIFACT_CHANGED", "附件字节发生变化，停止读取。");
    }
    const bytes = await readFile(file);
    if (bytesHash(bytes) !== artifact.sha256) fail(409, "CONTENT_ARTIFACT_CHANGED", "附件摘要发生变化，停止读取。");
    return { ...artifact, bytes };
  }

  #resolveAttachmentInput(value, state, { allowPartial = false } = {}) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 200) fail(400, "CONTENT_ATTACHMENT_LIST_INVALID", "附件引用必须是有界数组。");
    return value.map((input, index) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) fail(400, "CONTENT_ATTACHMENT_INVALID", `附件引用 ${index + 1} 无效。`);
      if (input.kind === "url") return { kind: "url", id: input.id };
      if (!ATTACHMENT_ID.test(input.id ?? "")) {
        if (allowPartial && (input.id === undefined || input.id === null)) return input;
        fail(404, "CONTENT_ATTACHMENT_NOT_FOUND", `附件引用 ${index + 1} 不存在或尚未上传。`);
      }
      const row = state.contentDirectorAttachments.find(item => item.id === input.id);
      if (!row) fail(404, "CONTENT_ATTACHMENT_NOT_FOUND", `附件引用 ${index + 1} 不存在。`);
      return {
        kind: row.kind,
        id: row.id,
        mime: row.mime,
        name: row.name,
        size: row.size,
        sha256: row.sha256,
        speechLikely: input.speechLikely === true || row.speechLikely === true,
        durationSec: input.durationSec ?? row.durationSec,
        characters: row.characters,
      };
    });
  }

  #attachmentBindings(attachments, state) {
    return attachments.filter(row => row.kind !== "url").map(row => {
      const current = state.contentDirectorAttachments.find(item => item.id === row.id);
      if (!current || current.sha256 !== row.sha256 || current.mime !== row.mime || current.size !== row.size) {
        fail(409, "CONTENT_ATTACHMENT_CHANGED", "附件登记在创建任务前发生变化。");
      }
      return { id: current.id, mime: current.mime, size: current.size, sha256: current.sha256 };
    });
  }

  #assertAttachmentBindings(bindings, state) {
    for (const binding of bindings) {
      const row = state.contentDirectorAttachments.find(item => item.id === binding.id);
      if (!row || row.mime !== binding.mime || row.size !== binding.size || row.sha256 !== binding.sha256) {
        fail(409, "CONTENT_ATTACHMENT_CHANGED", "附件在任务创建期间发生变化。");
      }
    }
  }

  async #write(scope, input, ctx, handler) {
    const actor = assertionAdmin(ctx);
    const requestHash = hashObject(input);
    const keyHash = hashObject({ actor, scope, key: ctx.idempotencyKey });
    const { result } = await this.store.mutate({
      type: `content_director.${scope.split(":")[0]}`,
      actor,
      payload: { scope, requestHash },
    }, state => {
      const previous = state.contentDirectorRequests.find(row => row.keyHash === keyHash);
      if (previous) {
        if (previous.requestHash !== requestHash) fail(409, "IDEMPOTENCY_CONFLICT", "幂等键已用于不同请求。");
        return JsonStore.noChange(previous.result);
      }
      const result = handler(state, { actor, now: this.clock(), payload: {} });
      state.contentDirectorRequests.push({
        id: requestId(),
        keyHash,
        actor,
        scope,
        requestHash,
        result: structuredClone(result),
        at: this.clock().toISOString(),
      });
      return result;
    });
    return result;
  }

  async #updateJob(id, patch, type = "content_director.job_updated") {
    const { result } = await this.store.mutate({ type, actor: "content-director-worker", payload: { jobId: id } }, state => {
      const job = state.contentDirectorJobs.find(row => row.id === id);
      if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
      if (job.status === "cancelled") fail(409, "CONTENT_JOB_CANCELLED", "任务已取消。");
      Object.assign(job, patch, { revision: job.revision + 1, updatedAt: this.clock().toISOString() });
      return job;
    });
    return result;
  }

  async #assertLive(id) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job || job.status === "cancelled") fail(409, "CONTENT_JOB_CANCELLED", "任务已取消。");
    if (job.pauseRequested) fail(409, "CONTENT_JOB_PAUSED", "任务已请求暂停。");
    return job;
  }

  async #briefContext(job) {
    const state = this.state();
    const claims = claimRows(state, job.input.claimIds);
    const materials = [];
    let remaining = MAX_SOURCE_MATERIAL_CHARACTERS;
    for (const attachment of job.input.attachments ?? []) {
      if (attachment.kind === "url" || !["document", "transcript", "data", "code"].includes(attachment.kind)) continue;
      if (remaining <= 0) {
        materials.push({ id: attachment.id, name: attachment.name, mime: attachment.mime, sha256: attachment.sha256, text: null, truncated: true });
        continue;
      }
      if (!["text/plain", "text/markdown", "text/csv", "text/javascript", "text/x-python", "application/json"].includes(attachment.mime)) {
        materials.push({ id: attachment.id, name: attachment.name, mime: attachment.mime, sha256: attachment.sha256, text: null, truncated: false });
        continue;
      }
      const opened = await this.readAttachment(attachment.id);
      const full = new TextDecoder("utf-8", { fatal: true }).decode(opened.bytes);
      const text = full.slice(0, remaining);
      remaining -= text.length;
      materials.push({
        id: attachment.id,
        name: attachment.name,
        mime: attachment.mime,
        sha256: attachment.sha256,
        text,
        truncated: text.length !== full.length,
      });
    }
    return {
      topic: job.input.intent,
      thesis: job.input.authorThoughts[0] ?? job.input.intent,
      authorThoughts: job.input.authorThoughts,
      audience: job.input.audience,
      goal: job.input.goal,
      language: job.input.language,
      ...articleStyleFields(job.stylePolicy),
      platforms: job.input.platforms,
      targetLength: normalizeArticleLength(job.route.targetLength),
      mustKeep: job.input.mustKeep,
      mustAvoid: job.input.mustAvoid,
      claimIds: job.input.claimIds,
      claims: claims.map(claim => ({ id: claim.id, text: claim.text, type: claim.type, source: claim.source })),
      sourceMaterials: materials,
      ...(job.productKnowledge ? { productKnowledgeHash: hashObject(job.productKnowledge) } : {}),
    };
  }

  #schedule(id) {
    this.#scheduled.add(id);
    this.#scheduleDrain();
  }

  #scheduleDrain() {
    if (this.#draining) return;
    this.#draining = Promise.resolve().then(() => this.#drain()).finally(() => {
      this.#draining = null;
      try {
        const queued = this.store.snapshot().contentDirectorJobs.some(job => job.status === "queued" &&
          !job.awaitingExplicitStart && !job.pauseRequested && !this.#running.has(job.id));
        if (queued && this.#running.size < MAX_JOBS_RUNNING) this.#scheduleDrain();
      } catch (error) {
        if (error?.code !== "STATE_STORE_CLOSED") this.#schedulerError = error;
      }
    });
  }

  async #drain() {
    while (this.#running.size < MAX_JOBS_RUNNING) {
      const state = this.state();
      const candidate = [...state.contentDirectorJobs]
        .filter(job => job.status === "queued" && !job.awaitingExplicitStart && !job.pauseRequested && !this.#running.has(job.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
      if (!candidate) return;
      this.#scheduled.delete(candidate.id);
      this.#running.add(candidate.id);
      try {
        await this.store.mutate({
          type: "content_director.job_running",
          actor: "content-director-worker",
          payload: { jobId: candidate.id },
        }, next => {
          const row = next.contentDirectorJobs.find(item => item.id === candidate.id);
          if (!row || row.status !== "queued" || row.pauseRequested) return JsonStore.noChange(row);
          row.status = "running";
          row.revision += 1;
          row.updatedAt = this.clock().toISOString();
          return row;
        });
      } catch (error) {
        this.#running.delete(candidate.id);
        throw error;
      }
      void this.#executeJob(candidate.id)
        .catch(() => undefined)
        .finally(() => {
          this.#running.delete(candidate.id);
          this.#scheduleDrain();
        });
    }
  }

  #successfulStep(id, kind, key) {
    return this.state().contentDirectorSteps.find(step =>
      step.jobId === id && step.kind === kind && step.key === key && step.status === "succeeded");
  }

  async #stepJsonArtifact(id, step) {
    if (!step?.artifact?.name) return null;
    const artifact = await this.readArtifact(id, step.artifact.name);
    return JSON.parse(artifact.bytes.toString("utf8"));
  }

  async #beginStep(id, kind, key, input) {
    const state = this.state();
    const existing = state.contentDirectorSteps.find(step => step.jobId === id && step.kind === kind && step.key === key);
    if (existing?.status === "succeeded") {
      if (existing.inputHash !== hashObject(input)) fail(409, "CONTENT_STEP_INPUT_CHANGED", "已成功阶段的实际输入发生变化，不能复用旧输出。");
      return existing;
    }
    const row = existing ?? {
      id: stepId(),
      schema: "pengmanager.content-director-step/v1",
      jobId: id,
      kind,
      key,
      status: "running",
      inputHash: hashObject(input),
      output: null,
      artifact: null,
      receipt: null,
      error: null,
      attempts: 0,
      startedAt: this.clock().toISOString(),
      finishedAt: null,
      createdAt: this.clock().toISOString(),
      updatedAt: this.clock().toISOString(),
    };
    await this.store.mutate({ type: "content_director.step_started", actor: "content-director-worker", payload: { jobId: id, stepId: row.id, kind, key } }, next => {
      const job = next.contentDirectorJobs.find(item => item.id === id);
      if (job.status === "cancelled") fail(409, "CONTENT_JOB_CANCELLED", "任务已取消。");
      if (!existing) next.contentDirectorSteps.push(row);
      const current = next.contentDirectorSteps.find(step => step.jobId === id && step.kind === kind && step.key === key);
      Object.assign(current, {
        status: "running",
        inputHash: hashObject(input),
        error: null,
        attempts: (current.attempts ?? 0) + 1,
        startedAt: this.clock().toISOString(),
        updatedAt: this.clock().toISOString(),
      });
      if (!job.stepRefs.includes(current.id)) job.stepRefs.push(current.id);
      job.currentStep = kind;
      job.updatedAt = this.clock().toISOString();
      return current;
    });
    return this.state().contentDirectorSteps.find(step => step.jobId === id && step.kind === kind && step.key === key);
  }

  async #finishStep(id, stepValue, { output = null, artifact = null, receipt = null } = {}) {
    await this.store.mutate({ type: "content_director.step_succeeded", actor: "content-director-worker", payload: { jobId: id, stepId: stepValue.id, kind: stepValue.kind } }, state => {
      const step = state.contentDirectorSteps.find(row => row.id === stepValue.id);
      const job = state.contentDirectorJobs.find(row => row.id === id);
      Object.assign(step, {
        status: "succeeded",
        output,
        artifact,
        receipt,
        error: null,
        finishedAt: this.clock().toISOString(),
        updatedAt: this.clock().toISOString(),
      });
      if (artifact && !job.artifacts.some(row => row.name === artifact.name && row.sha256 === artifact.sha256)) job.artifacts.push(artifact);
      job.updatedAt = this.clock().toISOString();
      return step;
    });
    return this.state().contentDirectorSteps.find(row => row.id === stepValue.id);
  }

  async #markJobFailure(id, error) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!job || job.status === "cancelled") return;
    const status = error?.unknown === true ? "unknown" : ["CONTENT_JOB_PAUSED"].includes(error?.code) ? "needs_resume" : "failed";
    await this.store.mutate({ type: "content_director.job_failed", actor: "content-director-worker", payload: { jobId: id, code: error?.code ?? "CONTENT_DIRECTOR_FAILED" } }, next => {
      const row = next.contentDirectorJobs.find(item => item.id === id);
      row.status = status;
      row.error = {
        code: typeof error?.code === "string" ? error.code : "CONTENT_DIRECTOR_FAILED",
        message: typeof error?.message === "string" ? error.message.slice(0, 1000) : "内容任务失败。",
        unknown: error?.unknown === true,
      };
      row.revision += 1;
      row.updatedAt = this.clock().toISOString();
      const running = next.contentDirectorSteps.find(step => step.jobId === id && step.status === "running");
      if (running) {
        running.status = "failed";
        running.error = row.error;
        running.finishedAt = row.updatedAt;
        running.updatedAt = row.updatedAt;
      }
      return row;
    });
  }

  async #recordResearchBundle(job, briefHash, research) {
    const id = job.id;
    const bundleHash = hashObject(research);
    if (this.state().contentResearchBundles.some(row => row.jobId === id &&
        row.briefHash === briefHash && row.bundleHash === bundleHash && row.briefRevision === (job.briefRevision ?? 1))) return;
    const artifact = await this.#writeArtifact(id, `research-sources-${bundleHash.slice(0, 12)}.json`, research, "application/json");
    await this.store.mutate({
      type: "content_director.research_bundle_recorded",
      actor: "content-director-worker",
      payload: { jobId: id, sourceCount: research.sources.length, bundleHash },
    }, state => {
      const current = state.contentDirectorJobs.find(row => row.id === id);
      if (current.status === "cancelled" || current.pauseRequested) {
        fail(409, current.status === "cancelled" ? "CONTENT_JOB_CANCELLED" : "CONTENT_JOB_PAUSED", "内容任务已取消或暂停。");
      }
      const at = this.clock().toISOString();
      const briefRevision = job.briefRevision ?? 1;
      const existing = state.contentResearchBundles.find(row => row.jobId === id &&
        row.briefHash === briefHash && (row.briefRevision ?? 1) === briefRevision);
      const fields = {
        plan: research.plan,
        sources: research.sources,
        ...(research.productKnowledge ? { productKnowledge: research.productKnowledge } : {}),
        artifact,
        briefRevision,
        bundleHash,
        updatedAt: at,
      };
      if (existing) Object.assign(existing, fields);
      else state.contentResearchBundles.push({
        id: `CRB-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-research-bundle/v1",
        jobId: id,
        briefHash,
        ...fields,
        createdAt: at,
      });
      if (!current.artifacts.some(row => row.name === artifact.name)) current.artifacts.push(artifact);
      return null;
    });
  }

  async #processArticle(id) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    if (!this.model) fail(503, "CONTENT_MODEL_UNAVAILABLE", "文章生产线需要当前授权模型。");
    const brief = await this.#briefContext(job);
    const briefHash = hashObject(brief);
    if (job.editorialIllustration?.status === "waiting_for_images") {
      await this.#updateJob(id, { status: "needs_input", missing: upsertMissing([...job.missing, EDITORIAL_VISUAL_REQUIREMENT]) },
        "content_director.visual_design_required");
      return;
    }
    if (job.editorialIllustration?.status === "bound") {
      const draft = await this.#readIllustrationDraft(job);
      const preflight = state.contentAuditReports.find(row => row.jobId === id && row.phase === "quality.review" &&
        row.contentHash === job.editorialIllustration.draftHash && row.reportHash === draft.preflightReportHash &&
        confirmsArticleStyleAudit(row, job.stylePolicy));
      if (draft.briefHash !== briefHash || !preflight || openArticleBlockers(preflight.findings, { preflight: true }).length) {
        fail(409, "ARTICLE_ILLUSTRATION_DRAFT_CHANGED", "正文简报、事实 Claim 或初审快照已变化，请重新生产后绑定实际配图。");
      }
      await this.#finalizeArticle(id, { job, article: draft.article, outline: draft.outline, research: draft.research, brief, retainedFindings: [] });
      return;
    }
    let step = await this.#beginStep(id, "brief.compile", `brief:${briefHash}`, brief);
    const briefArtifact = await this.#writeArtifact(id, `brief-${briefHash.slice(0, 12)}.json`, brief, "application/json");
    await this.#finishStep(id, step, { output: { briefHash }, artifact: briefArtifact });
    await this.#assertLive(id);

    const productKnowledge = job.productKnowledge;
    let research = {
      plan: null,
      sources: productSourceRows(productKnowledge),
      claims: brief.claims,
      ...(productKnowledge ? { productKnowledge } : {}),
    };
    if (job.input.allowWebResearch) {
      const planKey = `plan:${briefHash}`;
      const cachedPlan = this.#successfulStep(id, "research.plan", planKey);
      if (cachedPlan?.artifact?.name) {
        research.plan = validateResearchPlan(await this.#stepJsonArtifact(id, cachedPlan));
      } else {
        step = await this.#beginStep(id, "research.plan", planKey, brief);
        const planned = await this.model.planResearch(productKnowledge ? { ...brief, productKnowledge } : brief);
        research.plan = validateResearchPlan(planned.value);
        const planArtifact = await this.#writeArtifact(id, `research-plan-${hashObject(research.plan).slice(0, 12)}.json`, research.plan, "application/json");
        await this.#finishStep(id, step, { output: { questions: research.plan.questions.length }, artifact: planArtifact, receipt: planned.receipt });
      }
      const allSources = [];
      for (const question of research.plan.questions.slice(0, 8)) {
        await this.#assertLive(id);
        const sourceKey = `question:${briefHash}:${question.id}`;
        const cachedSources = this.#successfulStep(id, "research.collect", sourceKey);
        if (cachedSources?.artifact?.name) {
          allSources.push(...(await this.#stepJsonArtifact(id, cachedSources)).sources);
        } else {
          step = await this.#beginStep(id, "research.collect", sourceKey, question);
          const result = await this.model.search(question.question, { count: 5 });
          const fetchedAt = this.clock().toISOString();
          const rows = [];
          for (const source of result.results ?? []) {
            const url = requirePublicUrl(String(source.url ?? ""), "research.source.url");
            const title = String(source.title ?? "").trim().slice(0, 500) || url;
            const snippet = String(source.snippet ?? "").trim().slice(0, 2000);
            rows.push({
              questionId: question.id,
              title,
              url,
              domain: String(source.domain ?? new URL(url).hostname).slice(0, 240),
              snippet,
              fetchedAt,
              snippetHash: hashObject({ url, title, snippet }),
              searchReceiptHash: result.responseHash ?? null,
            });
          }
          const sourceArtifact = await this.#writeArtifact(id, `research-${question.id}-${hashObject(rows).slice(0, 12)}.json`, { question, sources: rows }, "application/json");
          await this.#finishStep(id, step, { output: { sourceCount: rows.length, questionId: question.id }, artifact: sourceArtifact });
          allSources.push(...rows);
        }
      }
      const sources = [...research.sources, ...allSources];
      research.sources = [...new Map(sources.map(source => [`${source.url}:${source.snippetHash}`, source])).values()].slice(0, 24);
    } else {
      const claimsKey = `claims-only:${briefHash}`;
      const cachedResearch = this.#successfulStep(id, "research.plan", claimsKey);
      if (cachedResearch?.artifact?.name) {
        research = await this.#stepJsonArtifact(id, cachedResearch);
      } else {
        step = await this.#beginStep(id, "research.plan", claimsKey, brief);
        const planArtifact = await this.#writeArtifact(id, `research-claims-${briefHash.slice(0, 12)}.json`, research, "application/json");
        await this.#finishStep(id, step, {
          output: { mode: productKnowledge ? "built-in-and-claims" : "claims-only", sourceCount: brief.claims.length + research.sources.length },
          artifact: planArtifact,
        });
      }
    }
    if (job.input.allowWebResearch || productKnowledge) {
      await this.#recordResearchBundle(job, briefHash, research);
    }

    let outline;
    if (job.outlineRef?.artifact?.name) {
      outline = validateOutline(await this.#stepJsonArtifact(id, job.outlineRef), brief);
    } else {
      const outlineKey = `outline:${briefHash}:${hashObject(research.sources)}`;
      const cachedOutline = this.#successfulStep(id, "outline.generate", outlineKey);
      if (cachedOutline?.artifact?.name) {
        outline = validateOutline(await this.#stepJsonArtifact(id, cachedOutline), brief);
      } else {
        const input = { brief, research, ...articleStyleFields(job.stylePolicy) };
        step = await this.#beginStep(id, "outline.generate", outlineKey, input);
        const outlineResult = await this.model.generateOutline(input);
        outline = validateOutline(outlineResult.value, brief);
        const outlineArtifact = await this.#writeArtifact(id, `outline-${hashObject(outline).slice(0, 12)}.json`, outline, "application/json");
        await this.#finishStep(id, step, { output: { sectionCount: outline.sections.length, outlineHash: hashObject(outline) }, artifact: outlineArtifact, receipt: outlineResult.receipt });
      }
    }
    const outlineHash = hashObject(outline);
    const freezeKey = `frozen:${outlineHash}`;
    if (!this.#successfulStep(id, "outline.freeze", freezeKey)) {
      step = await this.#beginStep(id, "outline.freeze", freezeKey, outline);
      const outlineArtifact = await this.#writeArtifact(id, `outline-${hashObject(outline).slice(0, 12)}.json`, outline, "application/json");
      await this.#finishStep(id, step, { output: { outlineHash }, artifact: outlineArtifact });
    }

    const authorizedClaimIds = new Set(job.input.claimIds);
    const sections = [];
    for (const [index, section] of outline.sections.entries()) {
      await this.#assertLive(id);
      const evidence = {
        claims: brief.claims.filter(claim => section.claimIds.includes(claim.id)),
        sources: sourcesForSection(research.sources, section),
      };
      const researchKey = `${outlineHash}:${section.key}`;
      const researchStep = await this.#beginStep(id, "section.research", researchKey, { section, evidence });
      const evidenceArtifact = await this.#writeArtifact(id, `section-research-${section.key}-${hashObject(evidence).slice(0, 10)}.json`, evidence, "application/json");
      await this.#finishStep(id, researchStep, { output: { claimCount: evidence.claims.length, sourceCount: evidence.sources.length }, artifact: evidenceArtifact });
      const input = {
        brief,
        ...articleStyleFields(job.stylePolicy),
        research: { sources: evidence.sources, claims: evidence.claims, ...(productKnowledge ? { productKnowledge } : {}) },
        outline,
        section,
        previousSections: sections.map(row => ({ title: row.title, summary: row.body.slice(0, 500) })),
        nextSection: outline.sections[index + 1] ?? null,
      };
      const drafted = await this.#draftSection(id, input, section, authorizedClaimIds, outlineHash);
      sections.push(drafted);
    }

    let title = outline.title;
    const buildArticle = rows => ({
      title,
      summary: outline.summary,
      body: composeArticleBody(rows),
      sections: rows,
      blocks: buildArticleBlocks(rows),
      tags: deriveTags(brief),
      language: brief.language,
      claimIds: brief.claimIds,
      visualSpecRefs: [],
    });
    let article = buildArticle(sections);
    const assembleKey = hashObject({ outlineHash, sections: sections.map(section => hashObject(section)) });
    step = await this.#beginStep(id, "article.assemble", assembleKey, { sectionCount: sections.length, outlineHash });
    const assembledHash = articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const assembledArtifact = await this.#writeArtifact(id, `article-${assembledHash.slice(0, 12)}.md`, article.body, "text/markdown");
    const lengthOptions = { ...brief.targetLength, stylePolicy: job.stylePolicy };
    await this.#finishStep(id, step, {
      output: { articleHash: assembledHash, characters: articleTextLength(article.body, lengthOptions).characters },
      artifact: assembledArtifact,
    });

    const allowedUrls = [...research.sources.map(row => row.url), ...brief.claims.map(row => row.source).filter(value => /^https?:\/\//i.test(String(value)))];
    let deterministicFindings = deterministicArticleFindings(article, {
      ...brief.targetLength,
      stylePolicy: job.stylePolicy,
      allowedUrls,
      mustKeep: brief.mustKeep,
      mustAvoid: brief.mustAvoid,
      persona: YAO_AYI_PERSONA_CONTRACT,
    });
    let report = await this.#auditArticle(id, {
      phase: "quality.review",
      article,
      brief,
      research,
      deterministicFindings,
    });
    let blocking = openArticleBlockers(report.findings, { preflight: true });
    for (let round = 1; round <= 2 && blocking.length; round += 1) {
      const assignments = new Map();
      const titleFindings = [];
      const unassigned = [];
      for (const finding of blocking) {
        if (canRepairArticleTitle(finding, job.stylePolicy)) {
          titleFindings.push(finding);
          continue;
        }
        const scopedRepairs = assignSectionRepairs(finding, sections, outline);
        if (!scopedRepairs.length) unassigned.push(finding);
        for (const [index, scoped] of scopedRepairs) {
          if (!assignments.has(index)) assignments.set(index, []);
          assignments.get(index).push(scoped);
        }
      }

      if (!assignments.size && !titleFindings.length) break;

      for (const [index, findings] of assignments) {
        await this.#assertLive(id);
        sections[index] = await this.#repairSection(id, {
          brief,
          ...articleStyleFields(job.stylePolicy),
          research: {
            sources: research.sources,
            claims: brief.claims,
            ...(productKnowledge ? { productKnowledge } : {}),
          },
          outline,
          section: outline.sections[index],
          currentSection: sections[index],
          findings,
          round,
        }, outline.sections[index], index, authorizedClaimIds, hashObject(sections[index]));
      }

      if (titleFindings.length) {
        await this.#assertLive(id);
        title = await this.#repairArticleTitle(id, {
          brief,
          ...articleStyleFields(job.stylePolicy),
          article: buildArticle(sections),
          currentTitle: title,
          findings: titleFindings,
          round,
        });
      }

      article = buildArticle(sections);
      deterministicFindings = deterministicArticleFindings(article, {
        ...brief.targetLength,
        stylePolicy: job.stylePolicy,
        allowedUrls,
        mustKeep: brief.mustKeep,
        mustAvoid: brief.mustAvoid,
        persona: YAO_AYI_PERSONA_CONTRACT,
      });
      report = await this.#auditArticle(id, {
        phase: "quality.review",
        article,
        brief,
        research,
        deterministicFindings,
        retainedFindings: unassigned,
        repairRound: round,
      });
      blocking = openArticleBlockers(report.findings, { preflight: true });
    }

    if (title !== outline.title) outline = { ...outline, title };
    if (!blocking.length) {
      const draft = { article, outline, research, briefHash, preflightReportHash: report.reportHash };
      const design = await this.#writeIllustrationDraft(job, draft);
      await this.#assertLive(id);
      await this.store.mutate({
        type: "content_director.article_draft_frozen",
        actor: "content-director-worker",
        payload: { jobId: id, requestId: design.requestId, draftHash: design.draftHash, preflightReportHash: report.reportHash },
      }, state => {
        const row = state.contentDirectorJobs.find(item => item.id === id);
        if (row.status === "cancelled") fail(409, "CONTENT_JOB_CANCELLED", "任务已取消。");
        if (row.pauseRequested) fail(409, "CONTENT_JOB_PAUSED", "任务已请求暂停。");
        if (!row.artifacts.some(item => item.name === design.draftArtifact.name)) row.artifacts.push(design.draftArtifact);
        row.editorialIllustration = design;
        row.status = "needs_input";
        row.missing = upsertMissing([...row.missing, EDITORIAL_VISUAL_REQUIREMENT]);
        row.currentStep = "article.illustration.request";
        row.revision += 1;
        row.updatedAt = this.clock().toISOString();
        return row;
      });
      return;
    }
    await this.#finalizeArticle(id, { job, article, outline, research, brief, retainedFindings: blocking });
  }

  async #writeIllustrationDraft(job, draft) {
    draft = { ...draft, ...articleStyleFields(job.stylePolicy) };
    const draftHash = articleHash(draft.article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const draftIdentity = hashObject(draft);
    const requestId = "CDI-" + hashObject({ id: job.id, draftIdentity }).slice(0, 24);
    const draftArtifact = await this.#writeArtifact(job.id, "article-draft-" + draftIdentity.slice(0, 24) + ".json", draft, "application/json");
    return { status: "waiting_for_images", requestId, draftHash, draftArtifact, minImages: ARTICLE_MIN_ILLUSTRATIONS };
  }

  async #readIllustrationDraft(job) {
    const design = job.editorialIllustration;
    const draft = await this.#stepJsonArtifact(job.id, { artifact: design?.draftArtifact });
    if (!draft?.article || !Array.isArray(draft.article.sections) || !matchesArticleStyle(draft, job.stylePolicy) ||
        articleHash(draft.article, job.persona ?? YAO_AYI_PERSONA_CONTRACT) !== design.draftHash ||
        "CDI-" + hashObject({ id: job.id, draftIdentity: hashObject(draft) }).slice(0, 24) !== design.requestId) {
      fail(409, "ARTICLE_ILLUSTRATION_DRAFT_CHANGED", "绑定的正文和图文设计请求不是当前冻结快照。");
    }
    return draft;
  }

  async #readBoundIllustrations(job) {
    const binding = job.editorialIllustration;
    if (binding?.status !== "bound" || !Array.isArray(binding.visualIds) || binding.visualIds.length < ARTICLE_MIN_ILLUSTRATIONS ||
        !SHA256.test(binding.receiptHash ?? "")) {
      fail(409, "EDITORIAL_VISUAL_DESIGN_REQUIRED", EDITORIAL_VISUAL_REQUIREMENT);
    }
    const visuals = this.state().visualSpecs;
    const hashes = new Set();
    const rows = [];
    for (const id of binding.visualIds) {
      const row = visuals.find(visual => visual.id === id && visual.jobId === job.id);
      const artifact = row?.artifacts?.[0];
      if (!row || !isEditorialIllustration(row) || row.sourceHash !== binding.draftHash ||
          row.production?.receiptId !== binding.receiptId || row.production?.receiptHash !== binding.receiptHash ||
          row.artifacts.length !== 1 || !["image/png", "image/jpeg"].includes(artifact?.mime) || hashes.has(artifact.sha256) ||
          hashObject({ ...row.spec, provenance: row.production.provenance, sha256: artifact.sha256 }) !== row.specHash) {
        fail(409, "ARTICLE_ILLUSTRATION_BINDING_CHANGED", "配图来源、字节摘要或设计回执与原绑定不一致。");
      }
      const stored = await this.readArtifact(job.id, artifact.name);
      if (artifact.sha256 !== stored.sha256 || artifact.mime !== stored.mime || artifact.bytes !== stored.bytes.length) {
        fail(409, "ARTICLE_ILLUSTRATION_BINDING_CHANGED", "配图存储文件与核验回执不一致。");
      }
      hashes.add(artifact.sha256);
      rows.push(row);
    }
    return rows;
  }

  async #assertArticleVisualsReady(job, { requireAudit = true } = {}) {
    if (!isArticleJob(job)) return;
    const editorial = await this.#readBoundIllustrations(job);
    const { article, visuals } = job.result ?? {};
    if (!article || !Array.isArray(visuals)) fail(409, "ARTICLE_ILLUSTRATION_BINDING_CHANGED", "当前文章缺少完整配图快照。");
    if (!matchesArticleStyle(job.result, job.stylePolicy)) {
      fail(409, "CONTENT_STYLE_SNAPSHOT_CHANGED", "冻结文章的文风规则与任务不一致。");
    }
    const rowHash = ({ index, ...row }) => hashObject(row);
    const expected = new Map(editorial.map(row => [row.id, rowHash(row)]));
    const actual = visuals.filter(isEditorialIllustration);
    const expectedArticle = withArticleVisuals(article, visuals, job.editorialIllustration);
    if (actual.length !== expected.size || actual.some(row => expected.get(row.id) !== rowHash(row)) ||
        new Set(actual.map(row => row.id)).size !== expected.size ||
        articleHash({ ...article, visualSpecRefs: [], visualBundleHash: null }, job.persona ?? YAO_AYI_PERSONA_CONTRACT) !== job.editorialIllustration.draftHash ||
        articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT) !== job.result.contentHash ||
        hashObject(article.visualSpecRefs) !== hashObject(visuals.map(row => row.id)) ||
        article.visualBundleHash !== expectedArticle.visualBundleHash || hashObject(article.blocks) !== hashObject(expectedArticle.blocks)) {
      fail(409, "ARTICLE_ILLUSTRATION_BINDING_CHANGED", "正文与配图内容已变化，需要重新冻结并完成终审。");
    }
    assertTechnicalVisualKinds(jobArticleVisualForm(job), visuals.filter(row => !isEditorialIllustration(row)).map(row => row.spec), 409);
    if (requireAudit && !job.reports.some(report => report.phase === "quality.final" && report.contentHash === job.result.contentHash &&
        confirmsArticleStyleAudit(report, job.stylePolicy) &&
        (!job.stylePolicy || report.reportHash === job.result.styleAuditReportHash) &&
        openArticleBlockers(report.findings).length === 0)) {
      fail(409, "CONTENT_FINAL_AUDIT_REQUIRED", "当前配图快照没有通过最终独立审核。");
    }
    if (requireAudit && job.stylePolicy && ["approved", "completed"].includes(job.status) &&
        (!matchesArticleStyle(job.review, job.stylePolicy) || job.review.styleAuditReportHash !== job.result.styleAuditReportHash)) {
      fail(409, "CONTENT_STYLE_SNAPSHOT_CHANGED", "人工签收所依据的文风规则或终审报告已变化。");
    }
  }

  async #finalizeArticle(id, { job, article, outline, research, brief, retainedFindings }) {
    const binding = job.editorialIllustration;
    const visuals = binding?.status === "bound" ? await this.#readBoundIllustrations(job) : [];
    if (!retainedFindings.length && jobArticleVisualForm(job).kinds.length) {
      await this.#assertLive(id);
      visuals.push(...await this.#createVisuals(id, article, brief));
    }
    article = withArticleVisuals(article, visuals, binding);
    const allowedUrls = [...research.sources.map(row => row.url), ...brief.claims.map(row => row.source).filter(value => /^https?:\/\//i.test(String(value)))];
    const deterministicFindings = deterministicArticleFindings(article, {
      ...brief.targetLength,
      stylePolicy: job.stylePolicy,
      allowedUrls,
      mustKeep: brief.mustKeep,
      mustAvoid: brief.mustAvoid,
      persona: YAO_AYI_PERSONA_CONTRACT,
    });
    if (visuals.filter(isEditorialIllustration).length < ARTICLE_MIN_ILLUSTRATIONS) {
      deterministicFindings.push({
        severity: "blocker",
        dimension: "technical",
        code: "REQUIRED_VISUAL_PACKAGE_MISSING",
        location: "visualSpecRefs",
        message: EDITORIAL_VISUAL_REQUIREMENT,
      });
    }
    const report = await this.#auditArticle(id, {
      phase: "quality.final",
      article,
      brief,
      research,
      deterministicFindings,
      retainedFindings,
      visuals,
      final: true,
    });
    const blocking = openArticleBlockers(report.findings);
    await this.#assertLive(id);

    const findings = report.findings;
    const contentHash = articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const result = {
      schema: "pengmanager.content-director-result/v1",
      jobId: id,
      artifactKind: job.artifactKind,
      persona: YAO_AYI_PERSONA_CONTRACT,
      article,
      research,
      outline,
      findings,
      visuals,
      contentHash,
      ...(job.stylePolicy ? { stylePolicy: job.stylePolicy, styleAuditReportHash: report.reportHash } : {}),
      complete: blocking.length === 0,
      frozenAt: report.generatedAt,
    };
    const freezeStep = await this.#beginStep(id, "package.freeze", `package:${report.reportHash}`, { contentHash });
    const packageArtifact = freezeStep.status === "succeeded"
      ? freezeStep.artifact
      : await this.#writeArtifact(id, `content-package-${contentHash.slice(0, 12)}-${report.reportHash.slice(0, 12)}.json`, result, "application/json");
    if (freezeStep.status !== "succeeded") {
      await this.#finishStep(id, freezeStep, { output: { contentHash, blockerCount: blocking.length, visualCount: visuals.length }, artifact: packageArtifact });
    }
    await this.#updateJob(id, {
      status: blocking.length ? "blocked" : "needs_review",
      resultRef: packageArtifact,
      resultHash: contentHash,
      findings,
      visualSpecIds: visuals.map(row => row.id),
      missing: [],
      currentStep: "package.freeze",
    }, "content_director.job_result_frozen");
  }

  async #repairArticleTitle(id, input) {
    const beforeHash = hashObject(input.currentTitle);
    const key = `article-title:round-${input.round}:${hashObject(input)}`;
    const cached = this.#successfulStep(id, "article.repair", key);
    if (cached?.artifact?.name) return validateRepairedArticleTitle(await this.#stepJsonArtifact(id, cached));
    if (typeof this.model.repairArticleTitle !== "function") {
      fail(503, "CONTENT_REPAIR_UNAVAILABLE", "当前模型适配器不支持定点主标题修复。");
    }

    const step = await this.#beginStep(id, "article.repair", key, input);
    const result = await this.model.repairArticleTitle(input);
    const title = validateRepairedArticleTitle(result.value);
    const afterHash = hashObject(title);
    const output = { location: "title", round: input.round, beforeHash, afterHash, findingIds: input.findings.map(finding => finding.id) };
    const artifact = await this.#writeArtifact(id, `repair-article-title-r${input.round}-${afterHash.slice(0, 10)}.json`, { title }, "application/json");
    await this.#finishStep(id, step, { output, artifact, receipt: result.receipt });
    await this.#recordArticleRepair(id, { ...output, artifact });
    return title;
  }

  async #repairSection(id, input, section, sectionIndex, authorizedClaimIds, beforeHash) {
    const allowedChanges = input.findings.flatMap(finding => finding.allowedChanges ?? []);
    const allowsWholeSection = allowedChanges.some(value => value === section.key
      || Number(/^section[:-](\d+)$/iu.exec(value)?.[1]) === sectionIndex);
    const allowedParagraphs = new Set(allowedChanges
      .map(value => Number(/^paragraph[-: ](\d+)$/iu.exec(value)?.[1]))
      .filter(index => index > 0 && index <= input.currentSection.paragraphs.length));
    if (!allowsWholeSection && !allowedParagraphs.size) {
      fail(422, "REPAIR_SCOPE_REQUIRED", "finding 没有声明允许修改的当前章节或段落，停止定点修复。");
    }
    const originalKey = `${section.key}:round-${input.round}:${beforeHash}`;
    const legacy = this.#successfulStep(id, "article.repair", originalKey);
    const inputHash = hashObject(input);
    const key = legacy?.inputHash === inputHash ? originalKey : `${originalKey}:${inputHash}`;
    const cached = this.#successfulStep(id, "article.repair", key);
    if (cached?.artifact?.name) {
      const markdown = (await this.readArtifact(id, cached.artifact.name)).bytes.toString("utf8").trim();
      const lines = markdown.split("\n");
      const first = lines.shift() ?? "";
      const title = /^##\s+(.+)$/.test(first) ? first.replace(/^##\s+/, "") : section.title;
      return validateSectionDraft({ title, body: lines.join("\n").trim(), paragraphs: lines.join("\n").trim().split(/\n\s*\n/), claimIds: cached.output?.claimIds ?? [] }, section, authorizedClaimIds);
    }
    if (typeof this.model.repairSection !== "function") {
      fail(503, "CONTENT_REPAIR_UNAVAILABLE", "当前模型适配器不支持定点章节修复。");
    }
    const step = await this.#beginStep(id, "article.repair", key, input);
    const result = await this.model.repairSection(input);
    const repaired = validateSectionDraft(result.value, section, authorizedClaimIds);
    if (!allowsWholeSection) {
      if (repaired.paragraphs.length !== input.currentSection.paragraphs.length || repaired.title !== input.currentSection.title) {
        fail(422, "REPAIR_SCOPE_VIOLATION", "定点修复改变了章节标题或段落数量，超出允许范围。");
      }
      const changed = repaired.paragraphs
        .map((value, index) => value === input.currentSection.paragraphs[index] ? null : index)
        .filter(index => index !== null);
      if (changed.some(index => !allowedParagraphs.has(index + 1))) {
        fail(422, "REPAIR_SCOPE_VIOLATION", "定点修复修改了未授权段落。");
      }
    }
    const artifact = await this.#writeArtifact(id, `repair-${section.key}-r${input.round}-${hashObject(repaired).slice(0, 10)}.md`, `## ${repaired.title}\n\n${repaired.body}\n`, "text/markdown");
    await this.#finishStep(id, step, {
      output: {
        sectionKey: section.key,
        round: input.round,
        beforeHash,
        afterHash: hashObject(repaired),
        findingIds: input.findings.map(finding => finding.id),
        claimIds: repaired.claimIds,
      },
      artifact,
      receipt: result.receipt,
    });
    await this.#recordArticleRepair(id, {
      sectionKey: section.key,
      round: input.round,
      findingIds: input.findings.map(finding => finding.id),
      beforeHash,
      afterHash: hashObject(repaired),
      artifact,
    });
    return repaired;
  }

  async #recordArticleRepair(id, { sectionKey, location, round, findingIds, beforeHash, afterHash, artifact }) {
    const target = location ? { location } : { sectionKey };
    await this.store.mutate({ type: "content_director.repair_recorded", actor: "content-director-worker", payload: { jobId: id, ...target, round } }, state => {
      state.contentRepairAttempts.push({
        id: `CRP-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-repair-attempt/v1",
        jobId: id,
        ...target,
        round,
        findingIds,
        beforeHash,
        afterHash,
        artifact,
        createdAt: this.clock().toISOString(),
      });
      return null;
    });
  }

  async #auditArticle(id, { phase, article, brief, research, deterministicFindings, retainedFindings = [], visuals = [], repairRound = 0, final = false }) {
    const job = this.state().contentDirectorJobs.find(row => row.id === id);
    if (!job) fail(404, "CONTENT_JOB_NOT_FOUND", "找不到内容 Job。");
    const contentHash = articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const deterministic = deterministicFindings.map((row, index) => ({ id: `D-${String(index + 1).padStart(3, "0")}`, ...row, status: "open" }));
    const signature = ({ severity, dimension, code, location, message }) => hashObject({ severity, dimension, code, location, message });
    const deterministicSignatures = new Set(deterministic.map(signature));
    const retained = retainedFindings.filter(row => !deterministicSignatures.has(signature(row)))
      .map(row => ({ ...row, id: `P-${row.id}` }));
    const visualContract = final ? {
      policy: "article-photo-review/v2",
      attributionPresentation: "Each image block attribution and creditLine are displayed below that figure with original source and license links.",
      minEditorialImages: ARTICLE_MIN_ILLUSTRATIONS,
      requiredDiagramKinds: jobArticleVisualForm(job)?.kinds ?? [],
    } : null;
    const visualContractHash = visualContract ? hashObject(visualContract) : null;
    const styleAuditContextHash = job.stylePolicy ? hashObject({ brief, research, visuals, visualContract }) : null;
    const styleKey = styleAuditContextHash ? `:${styleAuditContextHash}` : "";
    const reports = this.state().contentAuditReports.filter(report =>
      report.jobId === id && report.phase === phase && report.contentHash === contentHash && (report.repairRound ?? 0) === repairRound &&
      (!visualContractHash || report.visualContractHash === visualContractHash) &&
      (!styleAuditContextHash || report.styleAuditContextHash === styleAuditContextHash));
    const mustRetain = [...deterministic, ...retained];
    const existing = reports.find(report => {
      if (!confirmsArticleStyleAudit(report, job.stylePolicy)) return false;
      const previous = new Set(report.findings.map(signature));
      return mustRetain.every(finding => previous.has(signature(finding)));
    });
    if (existing) return existing;
    const deterministicKey = `${contentHash}:round-${repairRound}${styleKey}`;
    let deterministicStep = await this.#beginStep(id, "quality.deterministic", deterministicKey, { contentHash, repairRound });
    const deterministicArtifact = await this.#writeArtifact(id, `quality-deterministic-${contentHash.slice(0, 10)}-r${repairRound}-${hashObject(deterministicFindings).slice(0, 8)}.json`, deterministicFindings, "application/json");
    await this.#finishStep(id, deterministicStep, {
      output: {
        findingCount: deterministicFindings.length,
        blockers: deterministicFindings.filter(row => row.severity === "blocker").length,
        majors: deterministicFindings.filter(row => row.severity === "major").length,
      },
      artifact: deterministicArtifact,
    });
    const auditKey = `${contentHash}:round-${repairRound}:${final ? "final" : "review"}${styleKey}${visualContractHash ? `:${visualContractHash.slice(0, 12)}` : ""}${reports.length ? `:${hashObject(mustRetain)}` : ""}`;
    const auditInput = { article, brief, research, visuals,
      ...articleStyleFields(job.stylePolicy), ...(visualContract ? { visualContract } : {}) };
    const step = await this.#beginStep(id, final ? "quality.final" : "quality.review", auditKey, auditInput);
    const method = final ? (this.model.finalAuditArticle ?? this.model.auditArticle) : this.model.auditArticle;
    if (typeof method !== "function") fail(503, "CONTENT_AUDIT_UNAVAILABLE", "当前模型适配器不支持独立审核。");
    await this.#assertLive(id);
    let result;
    let report;
    try {
      const visualReviewInput = visuals.map(row => isEditorialIllustration(row) ? {
        id: row.id,
        spec: row.spec,
        rendered: row.rendered,
        visualReview: {
          receiptHash: row.production.receiptHash,
          sourceType: row.production.provenance.source?.type ?? null,
          mediaSource: row.production.provenance.source?.type === "licensed" ? "open_licensed_photo_reference"
            : row.production.provenance.source?.type === "generated" ? "AI_generated_illustration" : "owner_supplied_image",
          publicAttribution: row.production.provenance.source?.attribution
            ? { credit: row.production.provenance.source.attribution.credit, license: row.production.provenance.source.attribution.licenseId, title: row.production.provenance.source.attribution.title }
            : null,
          relevanceReviewed: row.production.provenance.relevance?.approved === true,
          rightsReviewed: row.production.provenance.rights?.approved === true,
          privacyReviewed: row.production.provenance.privacy?.approved === true,
        },
      } : row);
      const reviewerBrief = final && job.editorialIllustration?.previousResultRef
        ? { ...brief, authorThoughts: brief.authorThoughts.filter(note => !/\bVisualSpec\b.*"visuals"\s*:/iu.test(note)) }
        : brief;
      result = await method.call(this.model, {
        ...auditInput, brief: reviewerBrief, visuals: visualReviewInput, deterministicFindings, retainedFindings,
      });
      const coverage = result.value?.coverage;
      if (job.stylePolicy && coverage?.expression !== "checked") {
        fail(502, "CONTENT_STYLE_COVERAGE_INVALID", "独立审核未核对当前文章的文风，不能沿用这份报告。");
      }
      if (final && (!coverage || typeof coverage !== "object" || Array.isArray(coverage) ||
          ["facts", "structure", "expression", "policy", "technical", "visual"].some(key => !Object.hasOwn(coverage, key)))) {
        fail(502, "CONTENT_FINAL_COVERAGE_INVALID", "最终审核报告缺少事实、结构、表达、政策、技术或视觉覆盖。");
      }
      const modelFindings = normalizeFindings(result.value?.findings).filter(row => final || !isPrematureVisualFinding(row));
      report = {
        id: `CAR-${randomBytes(10).toString("hex")}`,
        schema: "pengmanager.content-audit-report/v1",
        jobId: id,
        phase,
        repairRound,
        contentHash,
        ...(visualContractHash ? { visualContractHash } : {}),
        ...(job.stylePolicy ? { stylePolicy: job.stylePolicy, styleAuditContextHash } : {}),
        assessment: boundedText(String(result.value.assessment ?? ""), "审核结论", 20_000, { optional: true }),
        coverage: coverage && typeof coverage === "object" && !Array.isArray(coverage) ? coverage : {},
        findings: [...mustRetain, ...modelFindings],
        modelReceipt: result.receipt,
        usage: aggregateReceiptUsage(result.receipt),
        generatedAt: this.clock().toISOString(),
      };
    } catch (error) {
      const receipt = result?.receipt ?? error?.modelReceipt ?? null;
      const usage = aggregateReceiptUsage(receipt);
      await this.store.mutate({
        type: "content_director.audit_failed",
        actor: "content-director-worker",
        payload: { jobId: id, stepId: step.id, phase, usageStatus: usage.status },
      }, state => {
        const current = state.contentDirectorSteps.find(row => row.id === step.id);
        current.receipt = receipt;
        current.auditUsage = usage;
        current.auditFailures = [...(current.auditFailures ?? []), { receipt, usage }];
        current.status = "failed";
        current.error = { code: error?.code ?? "CONTENT_AUDIT_FAILED" };
        current.finishedAt = this.clock().toISOString();
        current.updatedAt = current.finishedAt;
        return null;
      });
      throw error;
    }
    report.reportHash = hashObject(report);
    const reportArtifact = await this.#writeArtifact(id, `audit-${phase}-${report.reportHash.slice(0, 12)}.json`, report, "application/json");
    await this.store.mutate({ type: "content_director.audit_recorded", actor: "content-director-worker", payload: { jobId: id, reportHash: report.reportHash, phase } }, state => {
      state.contentAuditReports.push(report);
      const current = state.contentDirectorJobs.find(row => row.id === id);
      current.findings = report.findings;
      current.updatedAt = this.clock().toISOString();
      return report;
    });
    await this.#finishStep(id, step, {
      output: {
        reportHash: report.reportHash,
        phase,
        blockers: report.findings.filter(row => row.severity === "blocker").length,
        majors: report.findings.filter(row => row.severity === "major").length,
      },
      artifact: reportArtifact,
      receipt: result.receipt,
    });
    return report;
  }

  async #draftSection(id, input, section, authorizedClaimIds, suffix = "draft") {
    const contextKey = input.stylePolicy ? `:${hashObject(input)}` : "";
    const stepKey = `${section.key}:${suffix}${contextKey}`;
    const cached = this.#successfulStep(id, "section.draft", stepKey);
    if (cached?.artifact?.name) {
      const markdown = (await this.readArtifact(id, cached.artifact.name)).bytes.toString("utf8").trim();
      const lines = markdown.split("\n");
      const first = lines.shift() ?? "";
      const title = /^##\s+(.+)$/.test(first) ? first.replace(/^##\s+/, "") : section.title;
      const body = lines.join("\n").trim();
      return validateSectionDraft({ title, body, paragraphs: body.split(/\n\s*\n/), claimIds: cached.output?.claimIds ?? [] }, section, authorizedClaimIds);
    }
    const step = await this.#beginStep(id, "section.draft", stepKey, input);
    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = await this.model.draftSection({ ...input, attempt });
        const drafted = validateSectionDraft(result.value, section, authorizedClaimIds);
        const artifact = await this.#writeArtifact(id, `section-${section.key}-${hashObject(drafted).slice(0, 10)}.md`, `## ${drafted.title}\n\n${drafted.body}\n`, "text/markdown");
        await this.#finishStep(id, step, {
          output: { sectionKey: section.key, title: drafted.title, characters: drafted.body.replace(/\s+/g, "").length, claimIds: drafted.claimIds },
          artifact,
          receipt: result.receipt,
        });
        return drafted;
      } catch (error) {
        lastError = error;
        if (attempt === 2) break;
      }
    }
    throw lastError ?? fail(502, "CONTENT_SECTION_FAILED", "章节生成失败。");
  }

  async #createVisuals(id, article, brief) {
    const state = this.state();
    const job = state.contentDirectorJobs.find(row => row.id === id);
    const visualForm = jobArticleVisualForm(job);
    const sourceHash = articleHash(article, job.persona ?? YAO_AYI_PERSONA_CONTRACT);
    const planKey = `visuals:${sourceHash}${brief.productKnowledgeHash ? ":" + brief.productKnowledgeHash : ""}`;
    const cachedPlan = this.#successfulStep(id, "visual.plan", planKey);
    let plan = await this.#stepJsonArtifact(id, cachedPlan);
    if (plan) {
      assertTechnicalVisualKinds(visualForm, plan.visuals);
    } else {
      const research = job.productKnowledge ? { productKnowledge: job.productKnowledge, sources: productSourceRows(job.productKnowledge) } : null;
      const planStep = await this.#beginStep(id, "visual.plan", planKey, { article: sourceHash, brief, requestedKinds: visualForm.kinds });
      const result = await this.model.planVisuals({
        article,
        brief,
        requestedKinds: visualForm.kinds,
        contract: "architecture|flow nodes+edges; chart data; infographic items",
        ...(research ? { research } : {}),
      });
      plan = normalizeVisualPlan(result.value, { articleHash: sourceHash, authorizedClaimIds: brief.claimIds });
      assertTechnicalVisualKinds(visualForm, plan.visuals);
      const planArtifact = await this.#writeArtifact(id, `visual-plan-${hashObject(plan).slice(0, 12)}.json`, plan, "application/json");
      await this.#finishStep(id, planStep, {
        output: { visualCount: plan.visuals.length, requestedKinds: visualForm.kinds },
        artifact: planArtifact,
        receipt: result.receipt,
      });
    }
    const rows = [];
    for (const [index, spec] of plan.visuals.entries()) {
      await this.#assertLive(id);
      const renderStep = await this.#beginStep(id, "visual.render", `visual:${sourceHash}:${index + 1}`, spec);
      const visualId = stableVisualId(id, index, hashObject(spec));
      const existing = state.visualSpecs.find(row => row.id === visualId && row.jobId === id && row.sourceHash === sourceHash);
      if (existing) {
        const svg = existing.artifacts.find(artifact => artifact.mime === "image/svg+xml");
        const png = existing.artifacts.find(artifact => artifact.mime === "image/png");
        if (!svg || !png) fail(409, "VISUAL_ARTIFACT_MISSING", "已生成的视觉项缺少真实 SVG 或 PNG。");
        await this.readArtifact(id, svg.name);
        await this.readArtifact(id, png.name);
        if (renderStep.status !== "succeeded") {
          await this.#finishStep(id, renderStep, {
            output: { visualId, mime: png.mime, sha256: png.sha256, specHash: existing.specHash },
            artifact: png,
          });
        }
        rows.push(existing);
        continue;
      }
      const svg = renderVisualSvg(spec);
      const png = await renderVisualPng(spec);
      const rendered = await inspectRenderedVisual(png.bytes);
      const specArtifact = await this.#writeArtifact(id, `${visualId}.json`, { ...spec, mermaidSource: mermaidSource(spec) }, "application/json");
      const svgArtifact = await this.#writeArtifact(id, `${visualId}.svg`, svg.bytes, "image/svg+xml");
      const pngArtifact = await this.#writeArtifact(id, `${visualId}.png`, png.bytes, "image/png");
      const row = {
        id: visualId,
        schema: "pengmanager.visual-spec-result/v1",
        jobId: id,
        index,
        spec,
        mermaidSource: mermaidSource(spec),
        specHash: png.specHash,
        sourceHash,
        rendered,
        production: { renderer: "content-director.visual-renderer", form: spec.kind },
        artifacts: [specArtifact, svgArtifact, pngArtifact],
        createdAt: this.clock().toISOString(),
      };
      await this.store.mutate({ type: "content_director.visual_created", actor: "content-director-worker", payload: { jobId: id, visualId, specHash: row.specHash } }, state => {
        if (!state.visualSpecs.some(item => item.id === visualId)) state.visualSpecs.push(row);
        const job = state.contentDirectorJobs.find(item => item.id === id);
        for (const artifact of row.artifacts) if (!job.artifacts.some(item => item.name === artifact.name && item.sha256 === artifact.sha256)) job.artifacts.push(artifact);
        job.visualSpecIds = [...new Set([...(job.visualSpecIds ?? []), visualId])];
        job.updatedAt = this.clock().toISOString();
        return row;
      });
      await this.#finishStep(id, renderStep, {
        output: { visualId, mime: "image/png", sha256: png.sha256, specHash: row.specHash },
        artifact: pngArtifact,
      });
      rows.push(row);
    }
    return rows;
  }

  async #processPureVisual(id) {
    if (!this.model) fail(503, "CONTENT_MODEL_UNAVAILABLE", "视觉生产线需要当前授权模型。");
    const job = this.state().contentDirectorJobs.find(row => row.id === id);
    const input = job.productKnowledge ? {
      ...job.input,
      research: { productKnowledge: job.productKnowledge, sources: productSourceRows(job.productKnowledge) },
    } : job.input;
    const inputHash = hashObject(input);
    const step = await this.#beginStep(id, "visual.plan", `pure-visual:${inputHash}`, input);
    const result = await this.model.planVisuals(input);
    const plan = normalizeVisualPlan(result.value, { authorizedClaimIds: job.input.claimIds });
    const planArtifact = await this.#writeArtifact(id, `visual-plan-${hashObject(plan).slice(0, 12)}.json`, plan, "application/json");
    await this.#finishStep(id, step, { output: { visualCount: plan.visuals.length }, artifact: planArtifact, receipt: result.receipt });
    const visuals = [];
    for (const [index, spec] of plan.visuals.entries()) {
      const visualId = stableVisualId(id, index, hashObject(spec));
      const svg = renderVisualSvg(spec);
      const png = await renderVisualPng(spec);
      const rendered = await inspectRenderedVisual(png.bytes);
      const artifacts = [
        await this.#writeArtifact(id, `${visualId}.json`, { ...spec, mermaidSource: mermaidSource(spec) }, "application/json"),
        await this.#writeArtifact(id, `${visualId}.svg`, svg.bytes, "image/svg+xml"),
        await this.#writeArtifact(id, `${visualId}.png`, png.bytes, "image/png"),
      ];
      const visual = {
        id: visualId,
        jobId: id,
        index,
        spec,
        specHash: png.specHash,
        sourceHash: null,
        rendered,
        artifacts,
        createdAt: this.clock().toISOString(),
      };
      const persisted = this.state().visualSpecs.find(row => row.id === visualId && row.jobId === id);
      if (persisted) {
        visuals.push(persisted);
        continue;
      }
      await this.store.mutate({ type: "content_director.visual_created", actor: "content-director-worker", payload: { jobId: id, visualId, specHash: visual.specHash } }, state => {
        if (!state.visualSpecs.some(row => row.id === visualId)) state.visualSpecs.push(visual);
        return visual;
      });
      visuals.push(visual);
    }
    const resultPackage = {
      schema: "pengmanager.content-director-result/v1",
      jobId: id,
      artifactKind: "pure_visual",
      persona: YAO_AYI_PERSONA_CONTRACT,
      article: {
        title: plan.visuals[0]?.title ?? "视觉内容",
        summary: "",
        body: "",
        sections: [],
        blocks: [],
        claimIds: job.input.claimIds,
        language: job.input.language,
      },
      findings: [],
      visuals,
      contentHash: hashObject({
        persona: YAO_AYI_PERSONA_CONTRACT,
        visuals: visuals.map(row => ({ specHash: row.specHash, sourceHash: row.sourceHash })),
      }),
      complete: true,
      frozenAt: this.clock().toISOString(),
    };
    const packageArtifact = await this.#writeArtifact(id, `content-package-${resultPackage.contentHash.slice(0, 12)}.json`, resultPackage, "application/json");
    const allArtifacts = [...visuals.flatMap(row => row.artifacts), packageArtifact];
    await this.store.mutate({ type: "content_director.visual_created", actor: "content-director-worker", payload: { jobId: id, visualIds: visuals.map(row => row.id) } }, next => {
      for (const visual of visuals) {
        if (!next.visualSpecs.some(row => row.id === visual.id)) next.visualSpecs.push(visual);
      }
      return null;
    });
    await this.#updateJob(id, {
      status: "needs_review",
      resultRef: packageArtifact,
      resultHash: resultPackage.contentHash,
      visualSpecIds: visuals.map(row => row.id),
      artifacts: allArtifacts,
      currentStep: "package.freeze",
    }, "content_director.visual_package_frozen");
  }

  async #processVideo(id) {
    const job = this.state().contentDirectorJobs.find(row => row.id === id);
    const step = await this.#beginStep(id, "video.plan", "video", job.input);
    let capabilities = null;
    let capabilityError = null;
    if (this.videoRuntime?.capabilities) {
      try {
        capabilities = await this.videoRuntime.capabilities();
      } catch (error) {
        capabilityError = error?.code ?? "VIDEO_CAPABILITIES_UNAVAILABLE";
      }
    }
    const nativeHandoff = createContentVideoHandoff(job, { capabilities });
    const handoff = job.productKnowledge ? {
      ...nativeHandoff,
      productKnowledge: job.productKnowledge,
      handoffHash: hashObject({ nativeHandoffHash: nativeHandoff.handoffHash, productKnowledge: job.productKnowledge }),
    } : nativeHandoff;
    const plan = {
      schema: "pengmanager.content-video-plan/v1",
      artifactKind: job.artifactKind,
      persona: YAO_AYI_PERSONA_CONTRACT,
      durationSec: job.input.durationSec,
      platforms: job.input.platforms,
      route: job.route.videoSubroute ?? job.artifactKind.replace(/^video_/, ""),
      sourceAssets: job.input.attachments.filter(row => row.kind === "video"),
      handoff,
      nextActions: videoNextActions(job.artifactKind),
      capabilityError,
      productionVerified: false,
      generatedAt: this.clock().toISOString(),
    };
    const planArtifact = await this.#writeArtifact(id, `video-plan-${hashObject(plan).slice(0, 12)}.json`, plan, "application/json");
    await this.#finishStep(id, step, { output: plan, artifact: planArtifact });
    const handoffStep = await this.#beginStep(id, "video.handoff", handoff.handoffHash, handoff);
    const handoffArtifact = await this.#writeArtifact(id, `video-handoff-${handoff.handoffHash.slice(0, 12)}.json`, handoff, "application/json");
    await this.#finishStep(id, handoffStep, {
      output: {
        executorId: handoff.route.executorId,
        productionVerified: false,
        capabilityReady: handoff.capabilityState.ready,
      },
      artifact: handoffArtifact,
    });
    const result = {
      schema: "pengmanager.content-director-result/v1",
      jobId: id,
      artifactKind: job.artifactKind,
      persona: YAO_AYI_PERSONA_CONTRACT,
      article: null,
      videoPlan: plan,
      findings: [],
      visuals: [],
      contentHash: hashObject({ persona: YAO_AYI_PERSONA_CONTRACT, plan }),
      complete: false,
      frozenAt: this.clock().toISOString(),
    };
    const packageArtifact = await this.#writeArtifact(id, `content-package-${result.contentHash.slice(0, 12)}.json`, result, "application/json");
    const knownArtifacts = [
      ...job.artifacts,
      planArtifact,
      handoffArtifact,
      packageArtifact,
    ].filter((row, index, rows) => rows.findIndex(item => item.name === row.name && item.sha256 === row.sha256) === index);
    await this.#updateJob(id, {
      status: "needs_input",
      resultRef: packageArtifact,
      resultHash: result.contentHash,
      artifacts: knownArtifacts,
      missing: upsertMissing([
        ...(handoff.capabilityState.ready ? [] : ["本机视频运行时、模型与工具未就绪或未核实"]),
        "本机正式视频执行与单次预算授权",
        ...(job.artifactKind === "video_mixed" ? [] : []),
      ]),
      currentStep: "video.handoff",
    }, "content_director.video_planned");
  }

  async #writeArtifact(jobIdValue, name, value, mime) {
    if (!/^CDJ-[a-f0-9]{20}$/.test(jobIdValue)) fail(400, "CONTENT_ARTIFACT_INVALID", "Job 标识无效。");
    if (!ARTIFACT_NAME.test(name)) fail(400, "CONTENT_ARTIFACT_INVALID", "附件名称无效。");
    const root = await this.#ensureArtifactRoot();
    const directory = join(root, jobIdValue);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const realDirectory = await realpath(directory);
    if (!(realDirectory === join(root, jobIdValue)) || !realDirectory.startsWith(`${root}${sep}`)) {
      fail(500, "CONTENT_ARTIFACT_PATH_INVALID", "内容附件目录越界。");
    }
    const bytes = Buffer.isBuffer(value)
      ? value
      : typeof value === "string" && !mime.endsWith("json")
        ? Buffer.from(value, "utf8")
        : Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    const sha256 = bytesHash(bytes);
    const file = join(realDirectory, name);
    let handle;
    try {
      handle = await open(file, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existing = await readFile(file);
      if (bytesHash(existing) !== sha256) fail(409, "CONTENT_ARTIFACT_CONFLICT", "同名附件已存在且字节不同。");
    } finally {
      await handle?.close();
    }
    return {
      id: `CDA-${sha256.slice(0, 24)}`,
      name,
      mime,
      bytes: bytes.length,
      sha256,
      createdAt: this.clock().toISOString(),
    };
  }

  async #ensureArtifactRoot() {
    if (this.#artifactRootReal) return this.#artifactRootReal;
    await mkdir(this.#artifactRoot, { recursive: true, mode: 0o700 });
    const info = await lstat(this.#artifactRoot);
    if (!info.isDirectory() || info.isSymbolicLink()) fail(500, "CONTENT_ARTIFACT_ROOT_INVALID", "内容附件根目录不安全。");
    this.#artifactRootReal = await realpath(this.#artifactRoot);
    return this.#artifactRootReal;
  }

  async #ensureAttachmentRoot() {
    if (this.#attachmentRootReal) return this.#attachmentRootReal;
    const artifactRoot = await this.#ensureArtifactRoot();
    const root = join(artifactRoot, "attachments");
    const objects = join(root, "objects");
    const staging = join(root, "staging");
    for (const path of [root, objects, staging]) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
        fail(503, "CONTENT_ATTACHMENT_STORAGE_UNSAFE", "内容附件目录不是当前用户私有的普通目录。");
      }
    }
    const real = await realpath(root);
    if (!real.startsWith(`${artifactRoot}${sep}`)) fail(503, "CONTENT_ATTACHMENT_STORAGE_UNSAFE", "内容附件目录越界。");
    this.#attachmentRootReal = real;
    return real;
  }
}

function buildArticleBlocks(sections, images = []) {
  const blocks = [];
  for (const section of sections) {
    blocks.push({ type: "heading", level: 2, text: section.title });
    for (const paragraph of section.paragraphs) blocks.push({ type: "paragraph", text: paragraph });
    blocks.push(...images.filter(row => row.sectionKey === section.key).map(row => row.block));
  }
  blocks.push(...images.filter(row => !row.sectionKey).map(row => row.block));
  return blocks;
}

function deriveTags(brief) {
  const values = [brief.audience, brief.goal, ...brief.platforms];
  return [...new Set(values.map(value => String(value ?? "").trim()).filter(Boolean))].slice(0, 12);
}

function videoNextActions(kind) {
  if (kind === "video_ai") return [
    "使用本机 owner 标准视频 CLI 生成正式预览与项目",
    "按当前项目预算、审批和围栏提交逐镜渲染",
    "完成正式后期、媒体验证和交付回读",
  ];
  if (kind === "video_talking_head") return [
    "本机运行 ASR 与词级时间轴",
    "运行口播精剪和后期",
    "完整解码并人工试看",
  ];
  if (kind === "video_edit") return [
    "本机 probe 真实素材",
    "运行自动排片、时间轴校验和正式后期",
    "完整解码并人工试看",
  ];
  return [
    "建立逐镜头来源清单：AI、实拍、口播、图文卡",
    "在本机正式时间轴统一编排",
    "逐段核对来源、授权、时长和成片连续性",
  ];
}
