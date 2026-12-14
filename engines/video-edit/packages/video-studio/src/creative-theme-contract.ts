import { CreativeContractError, type CreativeContract } from "./constraint-compiler.js";

type RecordValue = Record<string, unknown>;
type ThemeMethod = (this: RecordValue, ...args: unknown[]) => unknown;

export interface CreativeThemeAuthority {
  filmTitle?: string;
  namedStyleReferences: string[];
}

export interface CreativeThemeNormalization {
  result: RecordValue;
  applied: boolean;
  changes: string[];
}

const isRecord = (value: unknown): value is RecordValue =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** Read only the original customer inputs already bound to the current contract hash. */
export function creativeThemeAuthority(contract: CreativeContract): CreativeThemeAuthority {
  const { rawIntent, sourceMetadata } = contract;
  const brief = isRecord(sourceMetadata.brief) ? sourceMetadata.brief : {};
  const titles = new Set([text(sourceMetadata.filmTitle), text(brief.filmTitle), text(brief.title)].filter(Boolean));
  const declarations = /(?:制作|拍摄|拍|创作|生成)(?:(?!参考|借鉴|致敬)[^，。；！？\r\n《》]){0,48}(?:短片|影片|广告片|宣传片|视频|广告)\s*(?:名为|题为|叫作|叫)?\s*《([^《》\r\n]{1,120})》|(?:^|[，。；！？\r\n])\s*(?:片名|作品名(?:称)?)\s*(?:定为|名为|为|是|叫作|叫|[:：])?\s*《([^《》\r\n]{1,120})》/gu;
  for (const match of rawIntent.matchAll(declarations)) titles.add(text(match[1] ?? match[2]));
  titles.delete("");
  if (titles.size > 1 || [...titles].some(title => /[\r\n]/u.test(title) || Array.from(title).length > 120)) {
    throw new CreativeContractError("CREATIVE_FILM_TITLE_CONFLICT", "明确片名有冲突或超出有效长度");
  }
  const referenceFields = ["namedStyleReferences", "references", "visualReferences", "referenceCases"];
  const namedStyleReferences = new Set<string>();
  for (const fields of [brief, sourceMetadata]) {
    for (const key of referenceFields) {
      const value = fields[key];
      const entries = isRecord(value)
        ? [value.director, ...list(value.directors), ...list(value.filmReferences), ...list(value.styleReferences)]
        : Array.isArray(value) ? value : [value];
      for (const entry of entries.map(text).filter(Boolean)) namedStyleReferences.add(entry);
    }
  }
  const referenceText = /(?:^|[，。；！？\r\n])\s*(?:(?:视觉|风格|摄影)(?:可)?)?(?:参考|借鉴|致敬)\s*(《[^《》\r\n]{1,120}》|导演\s*[^，。；！？\r\n]{1,80})/gu;
  for (const match of rawIntent.matchAll(referenceText)) namedStyleReferences.add(match[1]!.trim());
  const filmTitle = [...titles][0];
  return { ...(filmTitle ? { filmTitle } : {}), namedStyleReferences: [...namedStyleReferences] };
}

/** Replace the pinned native instructions before the complete user input starts. */
export function creativeThemeAuthorityPrompt(prompt: string, authority: CreativeThemeAuthority): string {
  const inputStart = prompt.indexOf("\n用户输入：\n");
  const instructions = prompt.slice(0, inputStart);
  const style = /^5\. visual_style 必须点名可参考的影片\/导演美学\+光线策略，禁止'唯美''震撼'这类无效词。$/mu;
  const title = /^1\. theme（≤10字）是"提炼"不是"摘抄"：[^\r\n]+$/mu;
  if (inputStart < 0 || !style.test(instructions) || (authority.filmTitle && !title.test(instructions))) {
    throw new CreativeContractError("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE", "原生主题模型提示词的受控结构发生变化");
  }
  const properties = { theme: { type: "string", ...(authority.filmTitle ? { const: authority.filmTitle } : {}) },
    visual_style: { type: "string", minLength: 1 } };
  const references = JSON.stringify(authority.namedStyleReferences);
  const revised = instructions.replace(style, () => "5. visual_style 写可执行的光线、机位、运镜、景别、构图与质感。"
    + `只有当前客户明确提供的参考项 ${references} 可按原文引用；不得补充导演、人名、影片或作品名。名单为空时仅用无署名的影像技法。`);
  const exact = authority.filmTitle ? revised.replace(title, () => `1. theme 必须逐字使用客户明确片名 ${JSON.stringify(authority.filmTitle)}，包括完整文字；其他字段继续围绕客户内容创作。`) : revised;
  return exact + `\n本次主题 JSON 字段约束（其余原生字段照常返回）：${JSON.stringify({ type: "object", required: ["theme", "visual_style"], properties })}\n`
    + prompt.slice(inputStart);
}

/** Only the native field-extraction request is wrapped; the generator retains its own instance state. */
export function bindCreativeThemeModelAuthority(generator: RecordValue, current: () => CreativeThemeAuthority | undefined): void {
  const extract = generator._extractFieldsWithLLM;
  if (typeof extract !== "function") {
    throw new CreativeContractError("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE", "原生主题字段提取入口缺失");
  }
  generator._extractFieldsWithLLM = function (this: RecordValue, ...args: unknown[]) {
    const authority = current();
    if (!authority) return Reflect.apply(extract as ThemeMethod, this, args);
    const engine = this.llmEngine;
    if (!isRecord(engine) || typeof engine.generate !== "function") {
      throw new CreativeContractError("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE", "原生主题模型引擎缺少真实 generate");
    }
    const receiver = Object.create(this) as RecordValue;
    const originalGenerate = engine.generate as ThemeMethod;
    const extractJson = engine._extractJsonObject;
    receiver.llmEngine = {
      generate(prompt: unknown, ...options: unknown[]) {
        if (typeof prompt !== "string") throw new CreativeContractError("CREATIVE_THEME_CONTRACT_BRIDGE_UNAVAILABLE", "原生主题请求必须为文本");
        return Reflect.apply(originalGenerate, engine, [creativeThemeAuthorityPrompt(prompt, authority), ...options]);
      },
      ...(typeof extractJson === "function" ? { _extractJsonObject: extractJson.bind(engine) } : {}),
    };
    return Reflect.apply(extract as ThemeMethod, receiver, args);
  };
}

function explicitAudience(intent: string, brief: RecordValue): string {
  const fromBrief = text(brief.audience);
  if (fromBrief) return fromBrief;
  const match = /面向\s*([^，。；\n]{1,24}?)(?:的|做|拍|，|。|；|\n|$)/u.exec(intent);
  return match?.[1]?.trim() ?? "";
}

function marketingTone(value: unknown): string {
  const current = text(value);
  const allowed = ["温暖治愈", "轻快明朗", "冷酷精密", "诗意哀伤"];
  return allowed.find((tone) => current.includes(tone)) ?? "轻快明朗";
}

function safeDescription(theme: string, intent: string, noPerson: boolean): string {
  if (!noPerson) return "";
  const explicitVisuals = /(?:仅使用|只用|只拍)([^，。；\n]+)/u.exec(intent)?.[1]?.trim();
  const visuals = explicitVisuals || "抽象界面、材质细节与环境光影";
  return `全片无人物，以${visuals}呈现「${theme}」；不出现人物、人体局部或人物动作，`
    + "不把未核实的使用痛点、操作命令或实际效果写成既有事实。";
}

function stripUnrequestedTitles(style: string, intent: string): string {
  const titles = [...style.matchAll(/《[^》]+》/gu)].map((match) => match[0]);
  if (titles.length === 0 || titles.every((title) => intent.includes(title))) return style;
  return style
    .replace(/参考[^；。]*(?:[；。]|$)/gu, "视觉方向采用受控影像语法；")
    .replace(/《[^》]+》/gu, "受控影像语法")
    .replace(/受控影像语法(?:\s*的)?(?=受控影像语法)/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function officialClaims(metadata: RecordValue): string[] {
  const dossier = isRecord(metadata._dataDossier) ? metadata._dataDossier : {};
  const identity = isRecord(dossier.identity) ? dossier.identity : {};
  return list(identity.official_selling_points)
    .map((item) => isRecord(item) ? text(item.point) : "")
    .filter(Boolean)
    .slice(0, 4);
}

function normalizeDisplayPlaceholders(value: unknown): boolean {
  let changed = false;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!isRecord(node)) return;
    for (const [key, item] of Object.entries(node)) {
      if (typeof item === "string") {
        const next = item
          .replace(/\bundefined\b/giu, "未定义值（未提供）")
          .replace(/\bnull\b/giu, "空值（未提供）")
          .replace(/\bNaN\b/gu, "非数值（未提供）")
          .replace(/\[object Object\]/gu, "对象数据（未展开）");
        if (next !== item) {
          node[key] = next;
          changed = true;
        }
      } else {
        walk(item);
      }
    }
  };
  walk(value);
  return changed;
}

/**
 * The vendor theme model receives the frozen brief, but it can still invent a
 * person, unverified pain point, conflicting tone, or external film title.
 * Normalize only host-authoritative fields before G2; creative subjects remain
 * the model's when they do not violate the current contract.
 */
export function normalizeCreativeThemeContract(
  resultValue: RecordValue,
  metadataValue: unknown,
  authority?: CreativeThemeAuthority,
): CreativeThemeNormalization {
  if (!isRecord(metadataValue)) return { result: resultValue, applied: false, changes: [] };
  const tasks = list(resultValue.tasks).filter(isRecord);
  if (tasks.length === 0) return { result: resultValue, applied: false, changes: [] };

  const result = structuredClone(resultValue);
  const metadata = metadataValue;
  const brief = isRecord(metadata.brief) ? metadata.brief : {};
  const route = isRecord(metadata.pipelineRoute) ? text(metadata.pipelineRoute.kind) : "";
  const selection = isRecord(metadata.builtinCharacterSelection) ? metadata.builtinCharacterSelection : {};
  const noPerson = text(selection.mode) === "none"
    || metadata.hasPerson === false
    || metadata.noCharacters === true;
  const intent = text(metadata.customerOriginalIntent) || text(result._originalStoryText);
  const audience = explicitAudience(intent, brief);
  const claims = officialClaims(metadata);
  const changes: string[] = [];

  for (const task of list(result.tasks).filter(isRecord)) {
    // The theme summary and the discovery worksheet consume creative_style
    // before the script engine reads the explicit per-project override.
    const intensity = metadata.creativeIntensity;
    if (typeof intensity === "number" && Number.isFinite(intensity) && intensity >= 0 && intensity <= 1
      && task.creative_style !== intensity) {
      task.creative_style = intensity;
      changes.push("explicit-creative-intensity-bound");
    }
    const duration = Number(brief.duration);
    if (Number.isFinite(duration) && duration > 0) {
      if (task.duration_sec !== duration || task.duration !== duration) {
        task.duration_sec = duration;
        task.duration = duration;
        delete task.brief_duration_source;
        changes.push("brief-duration-authority-normalized");
      }
    }
    if (typeof brief.aspectRatio === "string" && task.aspect_ratio !== brief.aspectRatio) {
      task.aspect_ratio = brief.aspectRatio;
      changes.push("brief-aspect-authority-normalized");
    }
    if (typeof brief.platform === "string" && task.platform !== brief.platform) {
      task.platform = brief.platform;
      changes.push("brief-platform-authority-normalized");
    }

    if (route === "marketing" && noPerson) {
      const product = text(brief.product)
        || (isRecord(metadata.dataMining) ? text(metadata.dataMining.name) : "")
        || "本次商品";
      const anchoredTheme = claims[0]
        ? `${product}｜官方自述：${claims[0]}`
        : `${product}｜官方仓库可核实能力`;
      if (task.theme !== anchoredTheme) {
        task.theme = anchoredTheme;
        changes.push("marketing-theme-bound-to-g1");
      }
      const visualAnchors = /(?:仅使用|只用|只拍)([^，。；\n]+)/u.exec(intent)?.[1]?.trim()
        || "抽象界面、材质细节与环境光影";
      task.description = `全片无人，以${visualAnchors}呈现本次 G1 的官方自述能力；`
        + "只使用有来源归属的原文事实，不把官方自述扩展成守护、安全、性能、使用效果或收益承诺。";
      changes.push("marketing-description-bound-to-g1");
    }

    if (noPerson) {
      if (task.protagonist !== null || task.protagonist !== undefined) {
        task.protagonist = null;
        changes.push("no-person-protagonist-removed");
      }
      if (task.character_consistency !== null || task.character_consistency !== undefined) {
        task.character_consistency = null;
        changes.push("no-person-consistency-removed");
      }
      if (list(task.shots).length > 0) {
        task.shots = [];
        changes.push("no-person-draft-shots-cleared");
      }
      const description = text(task.description);
      if (!description || /你|他|她|开发者|用户|人物|角色|主角|屏幕前|身影|手指|手部|转身|走向|敲下|抬头|蹲/u.test(description)) {
        task.description = safeDescription(text(task.theme) || text(brief.product) || "本次主题", intent, true);
        changes.push("no-person-description-normalized");
      }
      const dialogue = "全片无人物对白、无口播、无拟人旁白；不新增人物声音。";
      if (task.dialogue_requirement !== dialogue) {
        task.dialogue_requirement = dialogue;
        changes.push("no-person-dialogue-contract-normalized");
      }
    }

    if (route === "marketing") {
      const tone = marketingTone(task.tone);
      if (task.tone !== tone) {
        task.tone = tone;
        changes.push("marketing-tone-normalized");
      }
    }
    if (authority?.filmTitle && task.theme !== authority.filmTitle) {
      task.theme = authority.filmTitle;
      changes.push("explicit-film-title-bound");
    }

    const expectedAudience = audience
      ? `${audience}（客户原文明确）`
      : "客户未明确指定；任何人群假设均为待审核";
    if (task.target_audience !== expectedAudience) {
      task.target_audience = expectedAudience;
      changes.push("audience-authority-normalized");
    }

    const style = text(task.visual_style);
    const normalizedStyle = authority ? style : stripUnrequestedTitles(style, intent);
    if (normalizedStyle !== style) {
      task.visual_style = normalizedStyle;
      changes.push("unrequested-external-title-removed");
    }

    const contract = [
      noPerson ? "本片明确无人，不出现人物、人体局部或人物动作" : "",
      authority ? "仅可按原文引用当前客户明确提供的导演、影片或作品参考" : "不得新增客户原文未提供的导演、影片或作品名",
      "不得把未经 G1 核验的用户痛点、操作命令、使用效果或收益承诺写成既有事实",
      claims.length ? `本次 G1 核验官方主张（以“官方仓库/官方主张”归属）：${claims.join("；")}` : "",
      route === "marketing" ? "客户 Brief 中的品类仅作检索归类，不是已核验来源原文" : "",
    ].filter(Boolean);
    const notes = text(task.special_notes);
    const contractLine = `宿主创意合同：${contract.join("；")}。`;
    if (contract.length > 0 && !notes.includes(contractLine)) {
      task.special_notes = [notes, contractLine].filter(Boolean).join("\n");
      changes.push("theme-authority-contract-injected");
    }
    task._workloomThemeContractNormalization = {
      schemaVersion: "workloom.creative-theme-normalization/v1",
      noPerson,
      audienceSource: audience ? "customer-or-brief" : "not-specified",
      changes: [...new Set(changes)],
    };
  }

  if (normalizeDisplayPlaceholders(result)) changes.push("display-placeholders-normalized");
  return { result, applied: changes.length > 0, changes: [...new Set(changes)] };
}
