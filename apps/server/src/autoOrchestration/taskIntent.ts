import type { AutoOrchestrationTaskType } from "@t3tools/contracts";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";

export interface TaskIntentAnalysis {
  readonly needsCodeEdit: boolean;
  readonly needsDesign: boolean;
  readonly needsTest: boolean;
  readonly needsReview: boolean;
  readonly needsResearch: boolean;
  readonly needsRefactor: boolean;
  readonly needsDebug: boolean;
  readonly isOps: boolean;
  readonly readOnlyCue: boolean;
  readonly taskType: AutoOrchestrationTaskType;
  readonly complex: boolean;
  readonly uncertain: boolean;
}

interface TextRange {
  readonly start: number;
  readonly end: number;
}

const composerContextLinkPattern = /!?\[[^[\]\r\n]{0,512}\]\((t3-context:\/\/v1\/[^\s)]{1,200})\)/g;
const composerContextMarkerPattern =
  /\[([A-Z][a-z0-9 ]{0,39}): (?:[^[\];&\r\n]|&lt;|&(?!lt;)){0,512}; ref=([A-Za-z0-9_-]{1,128})\]/g;
const composerContextEntryOpenTagPattern =
  /<context kind="([a-z][a-z0-9-]{0,39})" id="([A-Za-z0-9_-]{1,128})"( unavailable="true"\/)?>/y;
const COMPOSER_CONTEXT_ENVELOPE_OPEN = '<t3_context version="1">';
const COMPOSER_CONTEXT_ENVELOPE_CLOSE = "</t3_context>";
const COMPOSER_CONTEXT_ENTRY_CLOSE = "</context>";
const COMPOSER_CONTEXT_FORBIDDEN_INNER_TAG_PATTERN = /<\/?(?:t3_context|context)\b/i;

function isWhitespaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function endsLineAt(text: string, index: number, end: number): boolean {
  if (index >= end) return false;
  if (text[index] === "\n") return true;
  return text[index] === "\r" && index + 1 < end && text[index + 1] === "\n";
}

const fenceLinePattern = /^\uFEFF?[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)/gm;

function findClosedFencedCodeRanges(text: string): ReadonlyArray<TextRange> {
  if (!text.includes("```") && !text.includes("~~~")) return [];
  const ranges: TextRange[] = [];
  let openStart = -1;
  let openChar = "";
  let openLen = 0;
  for (const match of text.matchAll(fenceLinePattern)) {
    const marker = match[1]!;
    const rest = match[2]!;
    if (openStart !== -1) {
      if (marker[0] === openChar && marker.length >= openLen && /^[ \t]*$/.test(rest)) {
        ranges.push({ start: openStart, end: match.index + match[0].length });
        openStart = -1;
      }
    } else if (marker[0] === "~" || !rest.includes("`")) {
      openStart = match.index;
      openChar = marker[0]!;
      openLen = marker.length;
    }
  }
  return ranges;
}

function isValidComposerContextEnvelopeBody(envelopeBody: string): boolean {
  const end = envelopeBody.length;
  let pos = 0;
  let entryCount = 0;
  while (pos < end) {
    while (pos < end && isWhitespaceChar(envelopeBody, pos)) {
      pos += 1;
    }
    if (pos >= end) break;
    composerContextEntryOpenTagPattern.lastIndex = pos;
    const openMatch = composerContextEntryOpenTagPattern.exec(envelopeBody);
    if (!openMatch) return false;
    if (parseComposerContextHref(`t3-context://v1/${openMatch[1]!}/${openMatch[2]!}`) === null) {
      return false;
    }
    const afterTag = composerContextEntryOpenTagPattern.lastIndex;
    if (!endsLineAt(envelopeBody, afterTag, end)) return false;
    if (openMatch[3] !== undefined) {
      entryCount += 1;
      pos = afterTag;
      continue;
    }
    const bodyStart = envelopeBody[afterTag] === "\r" ? afterTag + 2 : afterTag + 1;
    // Bounded to envelopeBody so missing closers cannot scan past </t3_context>.
    const closeIdx = envelopeBody.indexOf(COMPOSER_CONTEXT_ENTRY_CLOSE, bodyStart);
    if (closeIdx === -1 || envelopeBody[closeIdx - 1] !== "\n") return false;
    if (
      COMPOSER_CONTEXT_FORBIDDEN_INNER_TAG_PATTERN.test(envelopeBody.slice(bodyStart, closeIdx))
    ) {
      return false;
    }
    const afterClose = closeIdx + COMPOSER_CONTEXT_ENTRY_CLOSE.length;
    if (!endsLineAt(envelopeBody, afterClose, end)) return false;
    entryCount += 1;
    pos = afterClose;
  }
  return entryCount > 0;
}

function stripComposerContextEnvelopes(
  text: string,
  closedFences?: ReadonlyArray<TextRange>,
): string {
  if (!text.includes(COMPOSER_CONTEXT_ENVELOPE_OPEN)) return text;
  const fences = closedFences ?? findClosedFencedCodeRanges(text);
  const parts: string[] = [];
  let cursor = 0;
  let searchFrom = 0;
  let cachedCloseIdx = -2;
  let fenceIdx = 0;
  let closeFenceIdx = 0;
  while (searchFrom < text.length) {
    const openIdx = text.indexOf(COMPOSER_CONTEXT_ENVELOPE_OPEN, searchFrom);
    if (openIdx === -1) break;
    while (fenceIdx < fences.length && fences[fenceIdx]!.end <= openIdx) fenceIdx += 1;
    if (fenceIdx < fences.length && openIdx >= fences[fenceIdx]!.start) {
      searchFrom = fences[fenceIdx]!.end;
      continue;
    }
    let afterOpen = openIdx + COMPOSER_CONTEXT_ENVELOPE_OPEN.length;
    if (text[afterOpen] === "\r") afterOpen += 1;
    if (text[afterOpen] === "\n") {
      afterOpen += 1;
    } else {
      searchFrom = openIdx + COMPOSER_CONTEXT_ENVELOPE_OPEN.length;
      continue;
    }
    while (afterOpen < text.length && (text[afterOpen] === " " || text[afterOpen] === "\t")) {
      afterOpen += 1;
    }
    if (!text.startsWith('<context kind="', afterOpen)) {
      searchFrom = afterOpen;
      continue;
    }
    if (cachedCloseIdx !== -1 && cachedCloseIdx < afterOpen) {
      let closeSearchFrom = afterOpen;
      for (;;) {
        const candidate = text.indexOf(COMPOSER_CONTEXT_ENVELOPE_CLOSE, closeSearchFrom);
        if (candidate === -1) {
          cachedCloseIdx = -1;
          break;
        }
        while (closeFenceIdx < fences.length && fences[closeFenceIdx]!.end <= candidate) {
          closeFenceIdx += 1;
        }
        if (closeFenceIdx < fences.length && candidate >= fences[closeFenceIdx]!.start) {
          closeSearchFrom = fences[closeFenceIdx]!.end;
          continue;
        }
        cachedCloseIdx = candidate;
        break;
      }
    }
    if (cachedCloseIdx === -1) break;
    const nextOpenIdx = text.indexOf(COMPOSER_CONTEXT_ENVELOPE_OPEN, afterOpen);
    if (nextOpenIdx !== -1 && nextOpenIdx < cachedCloseIdx) {
      searchFrom = nextOpenIdx;
      continue;
    }
    if (!isValidComposerContextEnvelopeBody(text.slice(afterOpen, cachedCloseIdx))) {
      if (nextOpenIdx === -1) break;
      searchFrom = nextOpenIdx;
      continue;
    }
    const endIdx = cachedCloseIdx + COMPOSER_CONTEXT_ENVELOPE_CLOSE.length;
    if (openIdx > cursor) parts.push(text.slice(cursor, openIdx));
    parts.push(" ");
    cursor = endIdx;
    if (nextOpenIdx === -1) break;
    searchFrom = nextOpenIdx;
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
}

function stripMatchesOutsideFences(
  text: string,
  pattern: RegExp,
  fences: ReadonlyArray<TextRange>,
  shouldStrip: (match: RegExpExecArray) => boolean,
): string {
  const parts: string[] = [];
  let cursor = 0;
  let fenceIdx = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    while (fenceIdx < fences.length && fences[fenceIdx]!.end <= start) fenceIdx += 1;
    if (fenceIdx < fences.length && end > fences[fenceIdx]!.start) continue;
    if (!shouldStrip(match)) continue;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(" ");
    cursor = end;
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
}

export function stripComposerContextMetadata(text: string): string {
  const rawFences = findClosedFencedCodeRanges(text);
  const withoutEnvelopes = stripComposerContextEnvelopes(text, rawFences);
  const envFences = withoutEnvelopes === text ? rawFences : null;
  let linkFences = envFences;
  let withoutContextLinks = withoutEnvelopes;
  if (withoutEnvelopes.includes("](t3-context://v1/")) {
    linkFences = envFences ?? findClosedFencedCodeRanges(withoutEnvelopes);
    withoutContextLinks = stripMatchesOutsideFences(
      withoutEnvelopes,
      composerContextLinkPattern,
      linkFences,
      (match) => parseComposerContextHref(match[1]!) !== null,
    );
  }
  let withoutMarkers = withoutContextLinks;
  if (withoutContextLinks.includes("; ref=")) {
    const markerFences =
      withoutContextLinks === withoutEnvelopes && linkFences !== null
        ? linkFences
        : findClosedFencedCodeRanges(withoutContextLinks);
    withoutMarkers = stripMatchesOutsideFences(
      withoutContextLinks,
      composerContextMarkerPattern,
      markerFences,
      (match) =>
        parseComposerContextHref(
          `t3-context://v1/${match[1]!.toLowerCase().replace(/ /g, "-")}/${match[2]!}`,
        ) !== null,
    );
  }
  if (withoutMarkers === text) return text;
  return withoutMarkers
    .split(/\r\n|\r|\n/)
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

const negatedEnEditVerb =
  /(?:edit(?:ing|s)?|modif(?:y|ying)|chang(?:e|ing|es)|(?:re)?writ(?:e|ing)|updat(?:e|ing)|creat(?:e|ing)|delet(?:e|ing)|remov(?:e|ing)|add(?:ing)?|implement(?:ing)?|build(?:ing)?|wir(?:e|ing)|integrat(?:e|ing)|refactor(?:ing)?|restructur(?:e|ing)|reorganiz(?:e|ing)|clean(?:ing)?\s+up|fix(?:ing)?|touch(?:ing)?)/
    .source;
const enNegationIntroducerPattern = new RegExp(
  `\\b(?:do\\s+not|don't|dont|never|without|no\\s+need\\s+to|avoid)\\s+(?:make\\s+any\\s+|making\\s+any\\s+)?${negatedEnEditVerb}(?:(?:\\s*,\\s*(?:or\\s+|and\\s+)?|\\s+(?:or|and)\\s+)${negatedEnEditVerb}){0,4}\\b`,
  "gi",
);
const enNegationStopPattern =
  /[.!?\n;]|\b(?:but|however|instead|except|yet)\b|(?:,\s*|\band\s+)(?:(?:also|then|please|just|instead|first|next|now)\s+){0,2}(?:implement|add|create|edit|modify|rewrite|wire|integrate|write|remove|delete|refactor|restructure|reorganize|clean\s+up|extract|diagnose|investigate|fix|architect|propose|review|inspect|critique|research|verify|migrate|deploy|release|rollback|provision|run|re-?run|execute|check|test|explain|describe|summarize|update)\b(?!-)/i;
const negatedZhEditPattern =
  /(?:不要|别|勿|无需|不用|避免)[^。！？!?\n，,；;）)]{0,24}(?:修改|改动|编辑|更改|重写|更新|新建|创建|删除|移除|添加|新增|实现|重构|修复|动|改)[^。！？!?\n，,；;）)]{0,24}/g;

const enQuestionStartPattern =
  /^(?:what|how|why|where|when|who|which|does|do|did|is|are|was|were|has|have|can|could|would|should)\b/i;
const enModalActionRequestPattern =
  /^(?:can|could|would|should)\s+you\s+(?:please\s+)?(?:implement|add|create|edit|modify|rewrite|wire|integrate|write|remove|delete|update|build|refactor|restructure|reorganize|clean\s+up|extract|debug|diagnose|investigate|fix|architect|design|propose|review|audit|inspect|critique|research|verify|migrate|deploy|release|rollback|provision|run|re-?run|execute|test)\b/i;
const enModalFollowupActionPattern =
  /\b(?:and|then)\s+(?:please\s+)?(?:fix|implement|add|create|edit|modify|rewrite|update|refactor|remove|delete|run|deploy|rollback)\b/i;
const enQuestionFollowupActionPattern =
  /\b(?:and\s+(?:then|please)|please)\s+(?:fix|implement|add|create|edit|modify|rewrite|update|refactor|remove|delete|run|deploy|rollback)\b/i;
const readOnlyQaCuePattern =
  /^\s*(?:explain|describe|summarize|clarify|what|how|why|where|when|who|which|does|do|did|is|are|was|were|has|have|can\s+you\s+explain|could\s+you\s+explain|please\s+explain|tell\s+me)\b|^\s*(?:解释|说明|总结|什么是|为什么|怎么|如何|请问)/i;

const callIdentifierPattern = /(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$]*(?=\()/g;
const memberIdentifierPattern = /(?<=\.)[A-Za-z_$][A-Za-z0-9_$]*\b/g;
const inlineCodeIdentifierPattern = /`[A-Za-z_$][A-Za-z0-9_$]*`/g;

function stripNegatedEnEditClauses(text: string): string {
  const parts: string[] = [];
  let cursor = 0;
  enNegationIntroducerPattern.lastIndex = 0;
  while (cursor < text.length) {
    enNegationIntroducerPattern.lastIndex = cursor;
    const match = enNegationIntroducerPattern.exec(text);
    if (!match) break;
    if (match.index > cursor) parts.push(text.slice(cursor, match.index));
    const afterIntro = match.index + match[0].length;
    const tail = text.slice(afterIntro, Math.min(text.length, afterIntro + 240));
    const stop = enNegationStopPattern.exec(tail);
    parts.push(" ");
    cursor = afterIntro + (stop ? stop.index : tail.length);
  }
  if (cursor === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts.join("");
}

function stripInformationalEnQuestions(text: string): string {
  if (!text.includes("?") && !text.includes("？")) return text;
  const spans = text.split(/(?<=[.!?。！？\n])/);
  let changed = false;
  const kept = spans.map((span) => {
    const trimmed = span.trim();
    if (!trimmed.endsWith("?") && !trimmed.endsWith("？")) return span;
    if (!enQuestionStartPattern.test(trimmed)) return span;
    if (enModalActionRequestPattern.test(trimmed)) return span;
    const followupPattern = /^(?:can|could|would|should)\b/i.test(trimmed)
      ? enModalFollowupActionPattern
      : enQuestionFollowupActionPattern;
    if (followupPattern.test(trimmed)) return span;
    changed = true;
    return " ";
  });
  return changed ? kept.join("") : text;
}

const explicitEditTestPattern =
  /\b(?:add|write|create|update|fix|implement|expand|improve)\b[^.!?\n]{0,40}\b(?:unit\s+|integration\s+|e2e\s+)?tests?\b|(?:添加|补充|编写|新增|修改|更新|修复)[^。！？\n]{0,20}(?:单元|集成|端到端)?测试/i;
const enBuildCompoundNoun =
  /(?:scripts?|files?|configs?|configurations?|pipelines?|steps?|tools?|outputs?|artifacts?|targets?|logs?|settings?|manifests?|jobs?|workflows?|rules?|caches?|folders?|dirs?|directories|flags?|systems?|instructions?|guides?|metadata|docs?|documents?)/
    .source;
const enBuildDeterminers =
  /(?:the|this|that|these|those|a|an|our|my|your|its|how|what|why|where|when|which|whether|about|in|of|from|with|into|for|does|did|are|is|were|was|explain|describe|summarize|understand(?:ing)?)/
    .source;
const codeEditVerbPattern = new RegExp(
  [
    /(?<!-)\b(?:implement|add|create|edit|modify|rewrite|wire|integrate|write|remove|delete|support)\b(?!-)/
      .source,
    /(?<!\b(?:the|this|that|these|those|a|an|our|my|your|its)\s+)(?<!-)\b(?:change|update)\b(?!-)/
      .source,
    `(?<!\\b${enBuildDeterminers}\\s+)(?<!-)\\bbuild\\b(?!-)(?!\\s+${enBuildCompoundNoun}\\b)`,
    /实现|添加|新增|改动|修改|更新|编写|补充|集成|接入|支持/.source,
  ].join("|"),
  "i",
);
const refactorPattern = /\b(?:refactor|restructure|reorganize|clean\s+up|extract)\b|重构|整理结构/i;
const debugPattern =
  /\b(?:debug|diagnose|investigate)\b|(?<!\b(?:the|this|that|these|those|a|an|our|my|your|its)\s+)\bfix\b|排查|调试|修复/i;
const designPattern =
  /\b(?:architect(?:ure)?|design|spec(?:ification)?|rfc|proposal)\b|架构|设计|技术方案/i;
const reviewPattern = /\b(?:review|audit|inspect|critique)\b|审查|评审|代码检查/i;
const researchPattern =
  /\b(?:research|look\s+up|search\s+the\s+web|compare\s+options)\b|调研|查资料|对比方案/i;
const testPattern =
  /\b(?:tests?|testing|verify|verification|vitest|jest|playwright|pytest)\b|测试|验证|单测/i;
const opsPattern = /\b(?:deploy|release|migrate|rollback|provision)\b|部署|发布|上线|迁移/i;

export function analyzeTaskIntent(text: string): TaskIntentAnalysis {
  const withoutContextMetadata = stripComposerContextMetadata(text);
  const withoutEnNegated = stripNegatedEnEditClauses(withoutContextMetadata);
  const withoutZhNegated = withoutEnNegated.replace(negatedZhEditPattern, " ");
  const withoutQuestions = stripInformationalEnQuestions(withoutZhNegated);
  const hasNegatedEdit =
    withoutEnNegated !== withoutContextMetadata || withoutZhNegated !== withoutEnNegated;
  const hasInformationalQuestion = withoutQuestions !== withoutZhNegated;
  const normalized = withoutQuestions
    .replace(callIdentifierPattern, " ")
    .replace(memberIdentifierPattern, " ")
    .replace(inlineCodeIdentifierPattern, " ");

  const explicitEditTest = explicitEditTestPattern.test(normalized);
  const hasCodeEditVerb = codeEditVerbPattern.test(normalized);
  const needsRefactor = refactorPattern.test(normalized);
  const needsDebug = debugPattern.test(normalized);
  const needsDesign = designPattern.test(normalized);
  const needsReview = reviewPattern.test(normalized);
  const needsResearch = researchPattern.test(normalized);
  const needsTest = explicitEditTest || testPattern.test(normalized);
  const isOps = opsPattern.test(normalized);
  const needsCodeEdit = explicitEditTest || hasCodeEditVerb || needsRefactor || needsDebug;
  const readOnlyCue =
    !needsCodeEdit &&
    !needsTest &&
    !isOps &&
    (hasNegatedEdit ||
      hasInformationalQuestion ||
      readOnlyQaCuePattern.test(normalized) ||
      /[?？]\s*$/.test(normalized));

  const matchedCount = [
    needsReview,
    needsDesign,
    needsRefactor,
    needsDebug,
    needsResearch,
    needsTest,
    isOps,
    hasCodeEditVerb && !explicitEditTest,
  ].filter(Boolean).length;

  let taskType: AutoOrchestrationTaskType;
  if (needsCodeEdit) {
    taskType = needsRefactor ? "refactor" : needsDebug ? "debug" : "code_edit";
  } else if (isOps) {
    taskType = "ops";
  } else if (needsReview) {
    taskType = "review";
  } else if (needsDesign) {
    taskType = "architecture";
  } else if (needsResearch) {
    taskType = "research";
  } else if (needsTest) {
    taskType = "test";
  } else {
    taskType = "qa";
  }

  const complex =
    withoutContextMetadata.trim().length > 700 ||
    taskType === "architecture" ||
    taskType === "refactor" ||
    (needsDesign && needsCodeEdit) ||
    (needsCodeEdit && (needsTest || needsReview || needsResearch));

  // Treat "add/write tests" without other mixed signals as a clear implementation+test request.
  const uncertain =
    matchedCount === 0 || (matchedCount > 1 && !(explicitEditTest && matchedCount === 1));

  return {
    needsCodeEdit,
    needsDesign,
    needsTest,
    needsReview,
    needsResearch,
    needsRefactor,
    needsDebug,
    isOps,
    readOnlyCue,
    taskType,
    complex,
    uncertain,
  };
}
