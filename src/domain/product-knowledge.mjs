import { hashText } from "./hash.mjs";
import { requirePublicUrl } from "./public-url.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const PRODUCT_ID = "yimeng-goat";
const INDEX_VERSION = "yaoayi-product-knowledge/v1";
const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 8;
// Content Director jobs supply the full brief. The standalone HTTP search has its own shorter limit.
const MAX_QUERY_CHARS = 20_000;
const MAX_DATA_BYTES = 1_000_000;
const MAX_RECORDS = 500;
const MAX_RETURNED_SOURCES = 5;

const LIMITATIONS = [
  "官方事实卡只适用于卡片所写的对象、时间和范围；带适用条件的规则须保留条件。",
  "参考段落与地方机构描述供研究或编辑核对，来源可能只对应段落或章节，不能升级为已核实的单条事实。",
  "商品批次、来源、库存、价格、用标资格、检测与售后需要当期证据和人工审核。待核记录仅说明需要补哪些材料。",
];

// A breed, a historical product designation, and the separate Yiyuan designation
// share search vocabulary without becoming aliases for one another.
const ENTITY_ALIASES = new Map([
  ["沂蒙山山羊", "topic"], ["沂蒙山黑山羊", "topic"], ["沂蒙山羊", "topic"],
  ["沂蒙山羊肉", "topic"], ["沂蒙山黑羊", "topic"], ["yimengshangoat", "topic"],
  ["沂蒙黑山羊", "breed"], ["yimengblackgoat", "breed"],
  ["蒙山黑山羊", "mengshan"], ["蒙山黑羊", "mengshan"],
  ["沂源黑山羊", "yiyuan"], ["沂源黑羊", "yiyuan"],
  ["蒙山全羊", "cuisine"], ["蒙山羊汤", "cuisine"], ["蒙山全羊汤", "cuisine"],
]);
const ALIAS_RE = new RegExp([...ENTITY_ALIASES.keys()].sort((a, b) => b.length - a.length).join("|"), "gu");

const TOPICS = [
  { queries: /品种|种质|遗传|保护名录|什么羊|是不是山羊|山羊绵羊|绵羊山羊/u, terms: ["地方品种", "遗传资源", "品种分类", "品种名录", "保护名录", "绵羊"] },
  { queries: /长什么样|长相|毛色|全黑|外貌|羊角|掉色/u, terms: ["外貌", "黑色", "毛色", "二花脸", "青灰", "棕红"] },
  { queries: /体重|体尺|生产性能|等级评定|母羊|公羊/u, terms: ["体重", "体尺", "等级评定", "体高", "胸围"] },
  { queries: /公告|地标|地理标志|地标登记|登记历史|哪年登记|证书编号|规范编号|agi[0-9]|1763/u, terms: ["地理标志", "历史地标登记", "农业部第1763号公告", "质量控制技术规范", "保护范围"] },
  { queries: /现行用标|谁能用|谁可用|用标|商标|注册人|有没有授权|地标授权|证书|转换认定|谁登记|申请人/u, terms: ["用标", "证明商标", "申请人", "使用管理规则", "注册人", "转换认定"] },
  { queries: /产地|产区|哪几个县|哪五县|第[五5]个?县|哪儿养|哪里养|哪里产|产自|来自哪里|哪里来的|保护范围|经纬度|四至|地图|费县|沂源/u, terms: ["中心产区", "自然地理", "产地范围", "品种来源", "第五县", "历史保护范围"] },
  { queries: /标准|规范|现行|4943|2850|标准号|哪天实施|什么时候实施|标准实施/u, terms: ["行业标准", "标准范围", "品种鉴定", "ny/t4943-2025", "等级评定"] },
  { queries: /山地牧养|全程放养|放牧|放养|散养|圈养|舍饲|补饲|山草|百草|饲料|日粮|喂什么|吃什么|怎么养|饮水/u, terms: ["放牧", "补饲", "舍饲", "场次档案", "饲草", "日粮", "饲喂记录"] },
  { queries: /繁殖|羔羊|产羔|妊娠|断奶|配种|保种|原种场|系谱/u, terms: ["保种", "繁殖", "原种场", "羔羊", "系谱"] },
  { queries: /检疫|屠宰|检验|出厂|合格证|证码|检验报告|检测/u, terms: ["动物检疫", "肉品品质检验", "出厂", "检验报告", "检疫证明", "屠宰"] },
  { queries: /冷鲜|冷冻|解冻|冷链|温控|配送|到货|怎么存|贮存|储存|保存|运输/u, terms: ["冷鲜", "冷冻", "冷链", "到货", "解冻", "仓配", "温控"] },
  { queries: /部位|口感|营养|切块|羊排|羊腿|膻味|带骨|净肉|前腿|后腿/u, terms: ["羊肉部位", "口感", "营养", "带骨", "净肉", "风味"] },
  { queries: /羊汤|伏羊|喝汤|特色菜|地方饮食|做菜|烹饪|炖羊肉|怎么炖|怎么吃|怎样做/u, terms: ["地方饮食", "烹饪", "蒙山全羊", "羊汤", "伏羊"] },
  { queries: /出栏|存栏|产量|产值|数据|统计|产业|补贴|政策/u, terms: ["年度数据", "全市羊", "出栏", "产业", "地方规划"] },
  { queries: /食品标签|商品标签|标签|包装|标签内容|上架|净含量/u, terms: ["包装", "商品页", "真实标识", "标签", "净含量"] },
  { queries: /召回|来货异常|退货|批次异常|食品安全异常/u, terms: ["召回", "风险沟通", "异常处置"] },
  { queries: /在售|售价|卖多少钱|多少钱|货价|价格|库存|供货|现货|售后|今天能卖吗/u, terms: ["在售批次", "实际在售", "供应商", "库存", "售后"] },
  { queries: /批次|追溯|哪一批|这批货/u, terms: ["批次追溯", "批次档案", "采购验收", "证据留存", "场次档案"] },
  { queries: /食品直播|广告|导购|带货|生成合成|人工智能|合成内容|ai视频|ai制作/u, terms: ["直播", "广告", "标识", "生成内容", "生成合成"] },
];

const OVERVIEW_WORDS = /但(?:只|请|要|需|还|重点)|而是|(?:转而|改为|而)(?:要|需|请)?|用ai生成|用ai|ai生成|ai|(?:[0-9]{1,3}|[一二两三四五六七八九十百零]{1,4})(?:秒钟?|分钟)|抖音|小红书|公众号|微信视频号|视频号|短视频|视频|真人口播稿|真人口播|口播稿|口播|长图文|专题|简介|介绍|科普|了解|说说|讲讲|看一下|查一查|概况|背后|背景|是什么|是啥|有哪些|情况|选题|资料库|知识库|资料|帮我|给我|关于|相关|基本|入门|详细|简单|具体|一篇|一份|一条|一个|写|做|拍|制作|文章|图文|的|请/u;
const PRODUCTION_WORDS = /请|帮我|给我|姚阿姨|文章|小红书|抖音|公众号|视频号|短视频|口播稿|写一篇|做一条|图文|知识库|资料库|介绍一下|多介绍|详细说明|想知道|是什么|怎么样|怎么|有哪些|的|了|呢|是|吗/u;
const CARD_STATUSES = new Set(["official_fact", "conditional_rule", "official_description", "pending_record"]);
const FACT_STATUSES = new Set(["official_fact", "conditional_rule"]);
const PASSAGE_SCOPES = new Set(["passage", "section", "not_attached"]);
const ALLOWED_USES = new Set(["research", "editorial_reference"]);
const OTHER_SCOPE = /支付配置|微信支付|二维码配置|账号密码|证书续期|网线接法|电脑重装|经营后台登录/u;
const USE_MARK = /用标|证明商标|谁能用|谁可用|商标|当前授权|地标授权|注册人|转换认定|商用资格/u;
const OFFER = /在售|售价|卖多少钱|多少钱|货价|价格|库存|供货|现货|售后|今天能卖吗|这批货.*(?:规格|哪里来|来源|产地|检验)/u;
const KNOWN_OTHER_PRODUCTS = /蒙阴蜜桃|八宝豆豉|沂蒙煎饼|孙祖小米|蒙山板栗|会泽黑山羊|莱芜黑山羊|大别山黑山羊|贵州黑山羊/u;
const EXCLUSION_START = /不要|别再?(?:把|提|讲|谈|写|说|用|涉及|介绍)|不(?:提及?|介绍|讨论|谈|写|讲|说|涉及|包含|纳入|引用)|(?:不用|不必|无需|无须|不需要)(?:再)?(?:提|讲|谈|写|说|用|涉及|介绍|引用)|避免(?:提|介绍|涉及|讨论|谈|讲|写|使用|引用)/u;
const CLAUSE_BOUNDARY = /[,，。！？!?；;()（）\n]+|(?=但(?:只|请|要|需|还|重点)|而是|(?:转而|改为|而)(?:要|需|请|写|介绍|讲))/u;
const EXCLUDED_TOPICS = [
  { query: /地标|地理标志/u, entry: /地理标志|地标|用标|第1763号|agi2012/u },
  { query: /价格|售价|报价/u, entry: /价格|售价|报价|货价|多少钱/u },
];
const BASIS = "requires_batch_evidence_and_review";
const CREDENTIAL_WORD = /(?:^|[?&#])(?:[a-z0-9_-]*)(?:token|password|api[_-]?key|session|credential|authorization|auth|signature|secret)=/iu;

export class ProductKnowledgeError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "ProductKnowledgeError";
    this.code = code;
    this.details = details;
  }
}

function requireData(condition, line, field) {
  if (!condition) throw new ProductKnowledgeError("INVALID_PRODUCT_KNOWLEDGE", "产品知识记录结构或证据元数据无效。", { line, field });
}

function validText(value, max) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max &&
    !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value);
}

function exactFields(object, required, optional = []) {
  return object !== null && typeof object === "object" && !Array.isArray(object) &&
    required.every(key => Object.hasOwn(object, key)) &&
    Object.keys(object).every(key => required.includes(key) || optional.includes(key));
}

function validDate(value) {
  if (typeof value !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function safeSource(source, line) {
  requireData(exactFields(source, ["title", "url"], ["organization", "locator"]), line, "sources");
  for (const field of ["title", "organization", "locator"]) {
    if (Object.hasOwn(source, field)) requireData(validText(source[field], 280), line, "source." + field);
  }
  requireData(validText(source.url, 2_000), line, "source.url");
  let url;
  try { url = requirePublicUrl(source.url, "source.url"); }
  catch { requireData(false, line, "source.url"); }
  requireData(!CREDENTIAL_WORD.test(url), line, "source.url");
  return { ...source, url };
}

function sourceIsOfficial(source) {
  const host = new URL(source.url).hostname.toLowerCase();
  return host.endsWith(".gov.cn") || ["www.nahs.org.cn", "www.agri.cn", "hbba.sacinfo.org.cn", "dbba.sacinfo.org.cn"].includes(host);
}

function parseRecord(row, line) {
  const common = ["id", "type", "as_of", "topic_path", "text", "sources", "evidence_scope", "status", "uses", "product_claim_approval"];
  requireData(exactFields(row, common, ["scope"]), line, "record");
  const card = row.type === "fact_card";
  requireData(card || row.type === "knowledge_passage", line, "type");
  const idPattern = card ? /^YMG-F-[0-9]{3}$/u : /^YMG-[A-E]-[0-9]{3}$/u;
  requireData(typeof row.id === "string" && idPattern.test(row.id), line, "id");
  requireData(validDate(row.as_of), line, "as_of");
  requireData(Array.isArray(row.topic_path) && row.topic_path.length > 0 && row.topic_path.length <= 8 &&
    row.topic_path.every(label => validText(label, 100)), line, "topic_path");
  requireData(validText(row.text, card ? 500 : 1_100), line, "text");
  requireData(row.product_claim_approval === BASIS, line, "product_claim_approval");
  requireData(Array.isArray(row.uses) && row.uses.length > 0 && row.uses.length <= 2 &&
    row.uses.every(use => ALLOWED_USES.has(use)) && new Set(row.uses).size === row.uses.length, line, "uses");
  requireData(Array.isArray(row.sources) && row.sources.length <= 25, line, "sources");
  const sources = row.sources.map(source => safeSource(source, line));
  if (card) {
    requireData(CARD_STATUSES.has(row.status) && row.evidence_scope === "fact" && validText(row.scope, 450), line, "scope/status");
    requireData(sources.length > 0 && sources.length <= MAX_RETURNED_SOURCES, line, "sources");
    if (row.status !== "pending_record") {
      requireData(sources.every(source => sourceIsOfficial(source) && source.organization && source.locator), line, "official sources");
    }
  } else {
    requireData(!Object.hasOwn(row, "scope") && row.status === "reference_context" && PASSAGE_SCOPES.has(row.evidence_scope), line, "scope/status");
    requireData((row.evidence_scope === "not_attached") === (sources.length === 0), line, "evidence_scope");
  }
  return { ...row, sources };
}

function positiveQuery(value) {
  const active = [];
  const excluded = [];
  for (const clause of value.split(CLAUSE_BOUNDARY)) {
    const exclusion = clause.search(EXCLUSION_START);
    if (exclusion < 0) {
      active.push(clause);
      continue;
    }
    active.push(clause.slice(0, exclusion));
    excluded.push(clause.slice(exclusion));
  }
  return { active: active.join(" "), excluded: excluded.join(" ") };
}

function normalize(value) {
  return value.normalize("NFKC").toLowerCase().replace(/[^a-z0-9/\-\p{Script=Han}]+/gu, "");
}

function requestedEntities(query) {
  const aliases = [...query.matchAll(ALIAS_RE)].map(match => match[0]);
  const entities = new Set(aliases.map(alias => ENTITY_ALIASES.get(alias)));
  if (entities.size === 0 && /沂蒙山.{0,16}(?:山羊|黑羊|羊肉)/u.test(query)) entities.add("topic");
  return { aliases, entities };
}

function termIndex(rest) {
  const terms = new Map();
  let topical = false;
  for (const item of TOPICS) {
    if (item.queries.test(rest)) {
      topical = true;
      for (const term of item.terms) terms.set(normalize(term), 3);
    }
  }
  const parts = rest.split(new RegExp(PRODUCTION_WORDS.source, "u"))
    .flatMap(piece => piece.match(/[a-z0-9][a-z0-9/\-]{3,25}|\p{Script=Han}+/gu) ?? []);
  for (const part of parts) {
    if (/^[a-z0-9]/u.test(part)) {
      terms.set(part, 8);
      continue;
    }
    for (const width of [2, 3, 4]) {
      for (let start = 0; start + width <= part.length; start++) {
        const term = part.slice(start, start + width);
        if (terms.size < 120 && !terms.has(term) && !/^(?:一下|推荐|资料|详细|三万|查找|制作|方面|想问|查查|知道|内容|背景|情况)$/u.test(term)) {
          terms.set(term, width === 4 ? 5 : width === 3 ? 3 : 1);
        }
      }
    }
  }
  return { terms, topical };
}

function resultRecord(row) {
  const sources = row.sources.slice(0, MAX_RETURNED_SOURCES).map(source => ({
    title: source.title, url: source.url, organization: source.organization ?? null, locator: source.locator ?? null,
  }));
  let permittedUse = "context_only";
  if (row.status === "official_fact") permittedUse = "general_fact_with_scope";
  else if (row.status === "conditional_rule") permittedUse = "conditional_reference";
  else if (row.status === "official_description") permittedUse = "attributed_context_only";
  else if (row.status === "pending_record") permittedUse = "follow_up_only";
  return {
    id: row.id,
    type: row.type,
    asOf: row.as_of,
    topicPath: [...row.topic_path],
    text: row.text,
    scope: row.scope ?? "段落或章节参考，包括研究线索、示例和证据边界，请回读适用来源。",
    status: row.status,
    evidenceScope: row.evidence_scope,
    permittedUse,
    sources,
    sourceCount: row.sources.length,
    additionalSources: row.sources.length - sources.length,
    productClaimApproval: row.product_claim_approval,
  };
}

function emptyResult(corpusDigest, matched = false) {
  return {
    version: INDEX_VERSION,
    corpusDigest,
    productId: matched ? PRODUCT_ID : null,
    matched,
    factCards: [],
    referencePassages: [],
    pendingRecords: [],
    limitations: matched ? [...LIMITATIONS] : [],
  };
}

function prepareQuery(input) {
  if (input === undefined) return null;
  const { query, productId, limit = DEFAULT_LIMIT } = input ?? {};
  if (typeof query !== "string" || !query.trim()) return null;
  if (productId !== undefined && productId !== PRODUCT_ID) return null;
  const clauses = positiveQuery(query.slice(0, MAX_QUERY_CHARS).normalize("NFKC"));
  const normalized = normalize(clauses.active);
  if (!normalized) return null;
  const { aliases, entities } = requestedEntities(normalized);
  const excluded = normalize(clauses.excluded);
  const negativeEntities = requestedEntities(excluded).entities;
  if (entities.size === 0 && (negativeEntities.size > 0 || productId !== PRODUCT_ID || KNOWN_OTHER_PRODUCTS.test(normalized))) return null;
  const excludedEntities = [...negativeEntities].filter(entity => !entities.has(entity));
  const excludedTopics = EXCLUDED_TOPICS.filter(topic => topic.query.test(excluded));
  const rest = normalized.replace(ALIAS_RE, "");
  const maximum = Number.isInteger(limit) ? Math.min(MAX_LIMIT, Math.max(0, limit)) : DEFAULT_LIMIT;
  const overview = aliases.length > 0 && (rest.length === 0 || rest.split(OVERVIEW_WORDS).join("").length === 0);
  const compare = entities.size > 1 && /区别|一样|同一|就是|等同|不是|不同|分别|各自|对照|区分/u.test(rest);
  const exactBreedStandard = /4943-2025/u.test(rest) || (entities.has("breed") && /(?:品种|行业)标准/u.test(rest));
  const { terms, topical } = termIndex(overview ? "" : compare ? rest + " 品种 地理标志" : rest);
  return { entities, overview, terms, topical, maximum, rest, compare, exactBreedStandard, excludedEntities, excludedTopics };
}

function scoreRow(entry, query) {
  const { row, headings, body } = entry;
  if (query.excludedEntities.some(entity => entry.entities.has(entity))) return 0;
  // Earlier headings can cover a whole chapter spanning unrelated subjects.
  if (query.excludedTopics.some(topic => topic.entry.test(body) || topic.entry.test(normalize(row.topic_path.at(-1))))) return 0;
  if (row.id === "YMG-F-009" && !USE_MARK.test(query.rest)) return 0;
  if (row.id === "YMG-F-020" && !OFFER.test(query.rest)) return 0;
  if (row.id === "YMG-F-006" && /商标|注册人/u.test(query.rest) && !/历史|2012|1763/u.test(query.rest)) return 0;
  const focused = [...query.entities].filter(entity => entity !== "topic");
  const exactEntity = focused.length > 0 && focused.some(entity => entry.entities.has(entity));
  if (focused.length > 0 && entry.entities.size > 0 && !exactEntity && !entry.entities.has("topic")) return 0;

  let lexicalScore = 0;
  let strongest = 0;
  let matchedTerms = 0;
  for (const [term, weight] of query.terms) {
    const multiplier = headings.includes(term) ? 3 : body.includes(term) ? 1 : 0;
    if (!multiplier) continue;
    lexicalScore += weight * multiplier;
    if (weight > 1) matchedTerms++;
    strongest = Math.max(strongest, weight * multiplier);
  }
  if (!query.overview && (strongest < 3 || matchedTerms === 0 || (!query.topical && matchedTerms < 2))) return 0;
  if (query.overview && lexicalScore === 0 && !exactEntity &&
    !["YMG-F-001", "YMG-F-002", "YMG-F-003", "YMG-F-005", "YMG-A-001", "YMG-A-003"].includes(row.id)) return 0;

  let score = Math.min(lexicalScore, 110) + strongest;
  if (exactEntity) score += 10;
  if (FACT_STATUSES.has(row.status)) score += 4;
  if (row.evidence_scope === "not_attached") score -= 4;
  if (row.status === "pending_record") score -= 2;
  return Math.max(1, score);
}

export function createProductKnowledgeIndex(jsonlText) {
  if (typeof jsonlText !== "string" || Buffer.byteLength(jsonlText) > MAX_DATA_BYTES) {
    throw new ProductKnowledgeError("INVALID_PRODUCT_KNOWLEDGE", "产品知识库必须是限长的 JSONL 文本。");
  }
  const lines = jsonlText.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const entries = [];
  const ids = new Set();
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index].trim()) continue;
    const line = index + 1;
    let decoded;
    try { decoded = parseStrictJson(lines[index], { maxBytes: 25_000, maxDepth: 6, maxArray: 40, maxString: 2_000 }); }
    catch { requireData(false, line, "json"); }
    const row = parseRecord(decoded, line);
    requireData(!ids.has(row.id) && ids.size < MAX_RECORDS, line, "id");
    ids.add(row.id);
    const headings = normalize(row.topic_path.join(" "));
    const body = normalize([row.text, row.scope ?? ""].join(" "));
    entries.push({ row, headings, body, entities: requestedEntities(headings + body).entities });
  }
  requireData(entries.length > 0, 0, "record");

  const corpusDigest = hashText(jsonlText);
  return Object.freeze({
    version: INDEX_VERSION,
    corpusDigest,
    search(input) {
      const query = prepareQuery(input);
      if (!query) return emptyResult(corpusDigest);
      const result = emptyResult(corpusDigest, true);
      if (query.maximum === 0) return result;
      if (OTHER_SCOPE.test(query.rest)) {
        result.limitations.push("当前专题没有检索到足以回答该问题的直接条目。");
        return result;
      }

      const ranked = entries.map(entry => ({ row: entry.row, entities: entry.entities, score: scoreRow(entry, query) }))
        .filter(entry => entry.score > 0)
        .sort((a, b) => b.score - a.score || (a.row.id < b.row.id ? -1 : 1));

      // Keep passages useful without crowding out scoped factual cards. A pending
      // result is a question for the owner, never a fact used to draft sales copy.
      const floor = (ranked[0]?.score ?? 0) * 0.30;
      const usable = ranked.filter(({ score }) => query.overview || score >= floor);
      const anchoredStandard = query.exactBreedStandard ? ranked.find(({ row }) => row.id === "YMG-F-003") : null;
      const bestFact = usable.find(({ row }) => FACT_STATUSES.has(row.status));
      const pairedFacts = query.compare ? [...query.entities].filter(entity => entity !== "topic")
        .map(entity => ranked.find(({ row, entities }) => FACT_STATUSES.has(row.status) && entities.has(entity))) : [];
      const bestReference = ranked.find(({ row }) => row.status !== "pending_record" && !FACT_STATUSES.has(row.status));
      const bestPending = ranked.find(({ row }) => row.status === "pending_record");
      const priority = [anchoredStandard, ranked[0], ...pairedFacts, bestFact, bestReference, bestPending, ...usable];
      const selected = new Set();
      for (const item of priority) {
        if (!item || selected.has(item.row.id)) continue;
        if (selected.size >= query.maximum) break;
        const row = item.row;
        const group = FACT_STATUSES.has(row.status) ? result.factCards : row.status === "pending_record" ? result.pendingRecords : result.referencePassages;
        group.push(resultRecord(row));
        selected.add(row.id);
      }
      if (selected.size === 0) result.limitations.push("当前专题没有检索到足以回答该问题的直接条目。");
      return result;
    },
  });
}
