import type { AutoOrchestrationTaskType } from "@t3tools/contracts";

export interface TaskIntentAnalysis {
  readonly needsCodeEdit: boolean;
  readonly needsDesign: boolean;
  readonly needsTest: boolean;
  readonly needsReview: boolean;
  readonly needsResearch: boolean;
  readonly needsRefactor: boolean;
  readonly needsDebug: boolean;
  readonly isOps: boolean;
  readonly taskType: AutoOrchestrationTaskType;
  readonly complex: boolean;
  readonly uncertain: boolean;
}

const explicitEditTestPattern =
  /\b(?:add|write|create|update|fix|implement|expand|improve)\b[^.!?\n]{0,40}\b(?:unit\s+|integration\s+|e2e\s+)?tests?\b|(?:添加|补充|编写|新增|修改|更新|修复)[^。！？\n]{0,20}(?:单元|集成|端到端)?测试/i;
const codeEditVerbPattern =
  /\b(?:implement|add|create|edit|modify|rewrite|wire|integrate|write|remove|delete|support)\b|(?<!\b(?:the|this|that|these|those|a|an|our|my|your|its)\s+)\b(?:change|update|build)\b|实现|添加|新增|改动|修改|更新|编写|补充|集成|接入|支持/i;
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
  const explicitEditTest = explicitEditTestPattern.test(text);
  const hasCodeEditVerb = codeEditVerbPattern.test(text);
  const needsRefactor = refactorPattern.test(text);
  const needsDebug = debugPattern.test(text);
  const needsDesign = designPattern.test(text);
  const needsReview = reviewPattern.test(text);
  const needsResearch = researchPattern.test(text);
  const needsTest = explicitEditTest || testPattern.test(text);
  const isOps = opsPattern.test(text);
  const needsCodeEdit = explicitEditTest || hasCodeEditVerb || needsRefactor || needsDebug;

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
    text.length > 700 ||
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
    taskType,
    complex,
    uncertain,
  };
}
