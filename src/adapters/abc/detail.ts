import { createHash } from "node:crypto";

import { load } from "cheerio";

import {
  reviewedRuleSplits,
  type ReviewedRuleSplitDefinition
} from "./reviewed-rule-splits.js";

export type AbcReviewedRuleSplitProvenance = {
  readonly review_id: string;
  readonly source_url: string;
  readonly evidence_hash: `sha256:${string}`;
  readonly evidence_fragments: readonly string[];
};

export type AbcAtomicRuleCandidate = {
  readonly source_rule_key: string | null;
  readonly heading: string | null;
  readonly text: string;
  readonly access_mode:
    | "public_deterministic"
    | "public_holder_state"
    | "personalized_unobservable";
  readonly personalization_reason:
    | "invitation_sms"
    | "platform_display_only"
    | "pregranted_reward"
    | "none";
  readonly disposition: "candidate" | "excluded_personalized" | "quarantined";
  readonly review_split?: AbcReviewedRuleSplitProvenance;
};

export type AbcDetailParseResult = {
  readonly source_url: string;
  readonly evidence_hash: string;
  readonly title: string;
  readonly activity_period: {
    readonly start_at: string;
    readonly end_at: string;
  } | null;
  readonly eligibility_text: string;
  readonly rules: readonly AbcAtomicRuleCandidate[];
  readonly parse_warnings: readonly string[];
};

export type AbcDetailEvidence = {
  readonly source_url?: string;
  readonly evidence_hash?: string;
};

type RuleSection = {
  readonly heading: string;
  readonly paragraphs: string[];
  readonly eligibilityText?: string;
};

type EditorNode = {
  readonly tagName: string;
  readonly text: string;
};

type SectionKind = "time" | "eligibility" | "content" | "details";

type SectionMarker = {
  readonly kind: SectionKind;
  readonly remainder: string;
};

type ParsedSections = {
  readonly activityTimeText: string;
  readonly eligibilityText: string;
  readonly commonActivityParagraphs: readonly string[];
  readonly ruleSections: readonly RuleSection[];
};

type CandidateSection = {
  readonly heading: string | null;
  readonly paragraphs: readonly string[];
  readonly eligibilityText: string;
  readonly identity:
    | { readonly kind: "generic" }
    | {
      readonly kind: "reviewed_split";
      readonly source_rule_key: string;
      readonly provenance: AbcReviewedRuleSplitProvenance;
    };
};

type ReviewedSplitResolution =
  | {
    readonly status: "not_applicable";
    readonly sections: readonly CandidateSection[];
  }
  | {
    readonly status: "applied";
    readonly sections: readonly CandidateSection[];
  }
  | {
    readonly status: "blocked";
    readonly sections: readonly CandidateSection[];
    readonly warning:
      | "reviewed_atomic_rule_split_evidence_mismatch"
      | "reviewed_atomic_rule_split_evidence_missing";
  };

const activityNumberPattern = "[一二三四五六七八九十百0-9]+";
const activityHeadingPattern = new RegExp(
  `^活动\\s*${activityNumberPattern}(?:\\s*[:、.]|\\s|$)`,
  "u"
);

function normalizedText(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function twoDigits(value: string): string {
  return value.padStart(2, "0");
}

function isValidDate(year: string, month: string, day: string): boolean {
  const yearNumber = Number(year);
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  const date = new Date(Date.UTC(yearNumber, monthNumber - 1, dayNumber));
  return date.getUTCFullYear() === yearNumber &&
    date.getUTCMonth() === monthNumber - 1 &&
    date.getUTCDate() === dayNumber;
}

function normalizeClock(
  hour: string | undefined,
  minute: string | undefined,
  second: string | undefined,
  fallback: "00:00:00" | "23:59:59"
): string | null {
  if (hour === undefined) {
    return fallback;
  }
  const hourNumber = Number(hour);
  const minuteNumber = Number(minute ?? "0");
  const secondNumber = Number(second ?? "0");
  if (hourNumber > 23 || minuteNumber > 59 || secondNumber > 59) {
    return null;
  }
  return `${twoDigits(hour)}:${twoDigits(minute ?? "0")}:${twoDigits(second ?? "0")}`;
}

type DateRangeParts = {
  readonly startYear: string;
  readonly startMonth: string;
  readonly startDay: string;
  readonly startHour?: string;
  readonly startMinute?: string;
  readonly startSecond?: string;
  readonly endYear?: string;
  readonly endMonth?: string;
  readonly endDay: string;
  readonly endHour?: string;
  readonly endMinute?: string;
  readonly endSecond?: string;
};

function periodFromParts(
  parts: DateRangeParts
): AbcDetailParseResult["activity_period"] {
  const endYear = parts.endYear ?? parts.startYear;
  const endMonth = parts.endMonth ?? parts.startMonth;
  if (!isValidDate(parts.startYear, parts.startMonth, parts.startDay) ||
    !isValidDate(endYear, endMonth, parts.endDay)) {
    return null;
  }
  const startClock = normalizeClock(
    parts.startHour,
    parts.startMinute,
    parts.startSecond,
    "00:00:00"
  );
  const endClock = normalizeClock(
    parts.endHour,
    parts.endMinute,
    parts.endSecond,
    "23:59:59"
  );
  if (startClock === null || endClock === null) {
    return null;
  }
  const startDate = `${parts.startYear}-${twoDigits(parts.startMonth)}-${twoDigits(parts.startDay)}`;
  const endDate = `${endYear}-${twoDigits(endMonth)}-${twoDigits(parts.endDay)}`;
  if (`${startDate}T${startClock}` > `${endDate}T${endClock}`) {
    return null;
  }
  return {
    start_at: `${startDate}T${startClock}+08:00`,
    end_at: `${endDate}T${endClock}+08:00`
  };
}

function chineseDateParts(text: string): DateRangeParts | null {
  const match = /(?<startYear>\d{4})\s*年\s*(?<startMonth>\d{1,2})\s*月\s*(?<startDay>\d{1,2})\s*日(?:\s*(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::(?<startSecond>\d{2}))?)?\s*(?:至|—|–|-|~)\s*(?:(?<endYear>\d{4})\s*年\s*)?(?:(?<endMonth>\d{1,2})\s*月\s*)?(?<endDay>\d{1,2})\s*日(?:\s*(?<endHour>\d{1,2}):(?<endMinute>\d{2})(?::(?<endSecond>\d{2}))?)?/u.exec(text);
  return match?.groups as DateRangeParts | undefined ?? null;
}

function dottedDateParts(text: string): DateRangeParts | null {
  const match = /(?<startYear>\d{4})\s*[./]\s*(?<startMonth>\d{1,2})\s*[./]\s*(?<startDay>\d{1,2})(?:\s+(?<startHour>\d{1,2}):(?<startMinute>\d{2})(?::(?<startSecond>\d{2}))?)?\s*(?:至|—|–|-|~)\s*(?<endYear>\d{4})\s*[./]\s*(?<endMonth>\d{1,2})\s*[./]\s*(?<endDay>\d{1,2})(?:\s+(?<endHour>\d{1,2}):(?<endMinute>\d{2})(?::(?<endSecond>\d{2}))?)?/u.exec(text);
  return match?.groups as DateRangeParts | undefined ?? null;
}

function parseChineseDateRange(text: string): AbcDetailParseResult["activity_period"] {
  const parts = chineseDateParts(text) ?? dottedDateParts(text);
  return parts === null ? null : periodFromParts(parts);
}

function classifyAccess(text: string): Pick<
  AbcAtomicRuleCandidate,
  "access_mode" | "personalization_reason" | "disposition"
> {
  // A notification sent after an observable threshold is not an invitation.
  // Only explicit invitation/selection language is fail-closed here.
  if (/(?:受邀|邀约|邀请制|邀请客户|短信邀约|邀约短信)/u.test(text)) {
    return {
      access_mode: "personalized_unobservable",
      personalization_reason: "invitation_sms",
      disposition: "excluded_personalized"
    };
  }
  if (/(?:预先获券|预发权益)/u.test(text)) {
    return {
      access_mode: "personalized_unobservable",
      personalization_reason: "pregranted_reward",
      disposition: "excluded_personalized"
    };
  }
  if (/(?:新客|首绑|首单|会员等级|皇冠等级|指定.{0,12}(?:卡|产品)|(?:KIMI联名|运通尊然|银联尊然).{0,12}(?:卡|信用卡))/u.test(text)) {
    return {
      access_mode: "public_holder_state",
      personalization_reason: "none",
      disposition: "candidate"
    };
  }
  return {
    access_mode: "public_deterministic",
    personalization_reason: "none",
    disposition: "candidate"
  };
}

function keyForRule(index: number, heading: string): string {
  const headingHash = createHash("sha256")
    .update(normalizedText(heading))
    .digest("hex")
    .slice(0, 12);
  return `rule-${index + 1}-${headingHash}`;
}

function normalizedFragments(fragments: readonly string[]): readonly string[] {
  return fragments.map(normalizedText);
}

function reviewedSplitSections(
  definition: ReviewedRuleSplitDefinition,
  parent: CandidateSection
): readonly CandidateSection[] | null {
  const parentText = normalizedText(parent.paragraphs.join(" "));
  const leading = normalizedFragments(definition.leading_evidence_fragments);
  const trailing = normalizedFragments(definition.trailing_evidence_fragments);
  const children = definition.children.map((child) => ({
    child,
    evidence: normalizedFragments(child.evidence_fragments)
  }));
  const allFragments = [
    ...leading,
    ...children.flatMap(({ evidence }) => evidence),
    ...trailing
  ];
  if (allFragments.some((fragment) => !parentText.includes(fragment))) {
    return null;
  }

  return children.map(({ child, evidence }) => {
    const evidenceFragments = [...leading, ...evidence, ...trailing];
    return {
      heading: child.heading,
      paragraphs: evidenceFragments,
      eligibilityText: parent.eligibilityText,
      identity: {
        kind: "reviewed_split",
        source_rule_key: child.source_rule_key,
        provenance: {
          review_id: definition.review_id,
          source_url: definition.source_url,
          evidence_hash: definition.evidence_hash,
          evidence_fragments: evidenceFragments
        }
      }
    };
  });
}

function resolveReviewedRuleSplit(
  sourceUrl: string,
  evidenceHash: string,
  sections: readonly CandidateSection[]
): ReviewedSplitResolution {
  const sourceDefinitions = reviewedRuleSplits.filter(
    (definition) => definition.source_url === sourceUrl
  );
  if (sourceDefinitions.length === 0) {
    return { status: "not_applicable", sections };
  }
  const definition = sourceDefinitions.find(
    (candidate) => candidate.evidence_hash === evidenceHash
  );
  if (definition === undefined) {
    return {
      status: "blocked",
      sections,
      warning: "reviewed_atomic_rule_split_evidence_mismatch"
    };
  }
  if (sections.length !== 1 || sections[0]?.identity.kind !== "generic") {
    return {
      status: "blocked",
      sections,
      warning: "reviewed_atomic_rule_split_evidence_missing"
    };
  }
  const splitSections = reviewedSplitSections(definition, sections[0]);
  if (splitSections === null) {
    return {
      status: "blocked",
      sections,
      warning: "reviewed_atomic_rule_split_evidence_missing"
    };
  }
  return { status: "applied", sections: splitSections };
}

function parseSectionMarker(text: string): SectionMarker | null {
  const match = /^(?:(?<ordinal>[一二三四五六七八九十百0-9]+)[、.]\s*)?(?<label>活动时间|服务有效期|活动对象|服务对象|参与条件|活动内容|服务内容|活动规则|活动详情|活动细则|服务细则|其他说明)(?::\s*(?<colonRemainder>.*)|\s+(?<spaceRemainder>.*)|\s*$)/u.exec(text);
  if (match?.groups === undefined) {
    return null;
  }
  const { label, ordinal } = match.groups;
  const remainder = match.groups.colonRemainder ?? match.groups.spaceRemainder ?? "";
  if (label === "活动时间" || label === "服务有效期") {
    return { kind: "time", remainder };
  }
  if (label === "活动对象" || label === "服务对象" || label === "参与条件") {
    return { kind: "eligibility", remainder };
  }
  if (label === "活动细则" || label === "服务细则" || label === "其他说明" ||
    (label === "活动规则" && ordinal !== undefined && ordinal !== "三" && ordinal !== "3")) {
    return { kind: "details", remainder };
  }
  return { kind: "content", remainder };
}

function isActivityHeading(text: string): boolean {
  return activityHeadingPattern.test(text);
}

function headingAndInlineBody(text: string): { heading: string; inlineBody: string } {
  const prefixMatch = new RegExp(
    `^(?<prefix>活动\\s*${activityNumberPattern})\\s*[:、.]?\\s*(?<remainder>.*)$`,
    "u"
  ).exec(text);
  if (prefixMatch?.groups === undefined) {
    return { heading: text, inlineBody: "" };
  }
  const prefixGroup = prefixMatch.groups.prefix;
  const remainderGroup = prefixMatch.groups.remainder;
  if (prefixGroup === undefined || remainderGroup === undefined) {
    return { heading: text, inlineBody: "" };
  }
  const prefix = normalizedText(prefixGroup);
  const remainder = normalizedText(remainderGroup);
  const colonIndex = remainder.indexOf(":");
  const sentenceIndex = remainder.indexOf("。");
  const boundaryCandidates = [colonIndex, sentenceIndex].filter((index) => index > 0);
  const boundary = boundaryCandidates.length === 0
    ? remainder.length
    : Math.min(...boundaryCandidates);
  const label = normalizedText(remainder.slice(0, boundary));
  return {
    heading: label.length === 0 ? prefix : `${prefix}:${label}`,
    // A real page frequently puts both the heading and the complete rule in one p.
    inlineBody: remainder
  };
}

function parseSections(nodes: readonly EditorNode[]): ParsedSections {
  let currentSection: SectionKind | null = null;
  const activityTimeParts: string[] = [];
  const eligibilityParts: string[] = [];
  const commonActivityParagraphs: string[] = [];
  const ruleSections: RuleSection[] = [];
  let currentRule: RuleSection | null = null;

  for (const node of nodes) {
    const marker = parseSectionMarker(node.text);
    if (marker !== null) {
      currentSection = marker.kind;
      currentRule = null;
      if (marker.remainder.length > 0) {
        if (marker.kind === "time") {
          activityTimeParts.push(marker.remainder);
        } else if (marker.kind === "eligibility") {
          eligibilityParts.push(marker.remainder);
        } else if (marker.kind === "content") {
          commonActivityParagraphs.push(marker.remainder);
        }
      }
      continue;
    }
    if (currentSection === "time") {
      activityTimeParts.push(node.text);
      continue;
    }
    if (currentSection === "eligibility") {
      eligibilityParts.push(node.text);
      continue;
    }
    if (currentSection !== "content") {
      continue;
    }
    if (node.tagName === "h2" || isActivityHeading(node.text)) {
      const split = headingAndInlineBody(node.text);
      currentRule = {
        heading: split.heading,
        paragraphs: split.inlineBody.length === 0 ? [] : [split.inlineBody]
      };
      ruleSections.push(currentRule);
      continue;
    }
    if (currentRule === null) {
      commonActivityParagraphs.push(node.text);
    } else {
      currentRule.paragraphs.push(node.text);
    }
  }

  return {
    activityTimeText: normalizedText(activityTimeParts.join(" ")),
    eligibilityText: normalizedText(eligibilityParts.join(" ")),
    commonActivityParagraphs,
    ruleSections
  };
}

function auditedTitleBodyConflict(
  title: string,
  eligibilityText: string,
  ruleText: string
): boolean {
  const sourceClaimsKimi = /KIMI联名信用卡/u.test(`${title} ${eligibilityText}`);
  const bodyClaimsAmexZunran = /运通尊然白金信用卡/u.test(ruleText);
  return sourceClaimsKimi && bodyClaimsAmexZunran;
}

function editorNodes(html: string): {
  readonly nodes: readonly EditorNode[];
  readonly title: string;
  readonly sourceUrlFromMeta: string;
  readonly evidenceHashFromMeta: string;
} {
  const $ = load(html);
  const editor = $(".TRS_Editor").first();
  if (editor.length === 0) {
    throw new Error("ABC detail body container is missing");
  }
  const nodes: EditorNode[] = [];
  editor.children().each((_index, element) => {
    const text = normalizedText($(element).text());
    if (text.length > 0) {
      nodes.push({
        tagName: element.tagName.toLowerCase(),
        text
      });
    }
  });
  return {
    nodes,
    title: normalizedText($("title").first().text()),
    sourceUrlFromMeta: $('meta[name="source-url"]').attr("content") ?? "",
    evidenceHashFromMeta: $('meta[name="source-evidence-sha256"]').attr("content") ?? ""
  };
}

export function parseAbcDetailHtml(
  html: string,
  evidence: AbcDetailEvidence = {}
): AbcDetailParseResult {
  const document = editorNodes(html);
  const sourceUrl = evidence.source_url ?? document.sourceUrlFromMeta;
  const evidenceHash = evidence.evidence_hash ?? document.evidenceHashFromMeta;
  if (!/^https:\/\//u.test(sourceUrl)) {
    throw new Error("ABC detail source URL is missing");
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(evidenceHash)) {
    throw new Error("ABC detail evidence hash is missing");
  }

  const topLevelActivityIndexes = document.nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => node.tagName === "h1" && isActivityHeading(node.text))
    .map(({ index }) => index);

  let activityTimeText = "";
  let eligibilityText = "";
  let sections: readonly CandidateSection[];

  if (topLevelActivityIndexes.length > 0) {
    const topLevelSections = topLevelActivityIndexes.map((startIndex, activityIndex) => {
      const endIndex = topLevelActivityIndexes[activityIndex + 1] ?? document.nodes.length;
      const parsed = parseSections(document.nodes.slice(startIndex + 1, endIndex));
      activityTimeText = normalizedText(`${activityTimeText} ${parsed.activityTimeText}`);
      eligibilityText = normalizedText(`${eligibilityText} ${parsed.eligibilityText}`);
      const body = parsed.ruleSections.length === 0
        ? parsed.commonActivityParagraphs
        : parsed.ruleSections.flatMap((rule) => rule.paragraphs);
      return {
        heading: document.nodes[startIndex]!.text,
        paragraphs: body,
        eligibilityText: parsed.eligibilityText,
        identity: { kind: "generic" as const }
      };
    });
    sections = topLevelSections;
  } else {
    const parsed = parseSections(document.nodes);
    activityTimeText = parsed.activityTimeText;
    eligibilityText = parsed.eligibilityText;
    sections = parsed.ruleSections.length === 0
      ? [{
        heading: null,
        paragraphs: parsed.commonActivityParagraphs,
        eligibilityText,
        identity: { kind: "generic" as const }
      }]
      : parsed.ruleSections.map((rule) => ({
        heading: rule.heading,
        paragraphs: [...parsed.commonActivityParagraphs, ...rule.paragraphs],
        eligibilityText,
        identity: { kind: "generic" as const }
      }));
  }

  const warnings: string[] = [];
  const reviewedSplit = resolveReviewedRuleSplit(sourceUrl, evidenceHash, sections);
  sections = reviewedSplit.sections;
  if (reviewedSplit.status === "applied") {
    warnings.push("reviewed_atomic_rule_split_applied");
  } else if (reviewedSplit.status === "blocked") {
    warnings.push(reviewedSplit.warning);
  }
  const normalizedHeadings = sections
    .map((section) => section.heading)
    .filter((heading): heading is string => heading !== null)
    .map(normalizedText);
  const duplicateHeading = new Set(normalizedHeadings).size !== normalizedHeadings.length;
  if (duplicateHeading) {
    warnings.push("ambiguous_duplicate_rule_heading");
  }

  const provisionalRules = sections.map((section, index): AbcAtomicRuleCandidate => {
    const ruleText = normalizedText(section.paragraphs.join(" "));
    const access = classifyAccess(
      `${section.eligibilityText} ${section.heading ?? ""} ${ruleText}`
    );
    const sourceRuleKey = section.identity.kind === "reviewed_split"
      ? section.identity.source_rule_key
      : section.heading === null
        ? "single-rule"
        : duplicateHeading
          ? null
          : keyForRule(index, section.heading);
    return {
      source_rule_key: sourceRuleKey,
      heading: section.heading,
      text: ruleText,
      ...access,
      disposition: sourceRuleKey === null ? "quarantined" : access.disposition,
      ...(section.identity.kind === "reviewed_split"
        ? { review_split: section.identity.provenance }
        : {})
    };
  });

  const hasEmptyRule = provisionalRules.length === 0 ||
    provisionalRules.some((rule) => rule.text.length === 0);
  if (hasEmptyRule) {
    warnings.push("empty_atomic_rule");
  }
  const activityPeriod = parseChineseDateRange(activityTimeText);
  if (activityPeriod === null) {
    warnings.push("activity_period_unparsed");
  }
  const hasSourceConflict = provisionalRules.some((rule) =>
    auditedTitleBodyConflict(document.title, eligibilityText, rule.text)
  );
  if (hasSourceConflict) {
    warnings.push("source_title_body_conflict");
  }

  const mustQuarantine = hasEmptyRule || activityPeriod === null || hasSourceConflict ||
    reviewedSplit.status === "blocked";
  const rules = mustQuarantine
    ? provisionalRules.map((rule) => ({ ...rule, disposition: "quarantined" as const }))
    : provisionalRules;

  return {
    source_url: sourceUrl,
    evidence_hash: evidenceHash,
    title: document.title,
    activity_period: activityPeriod,
    eligibility_text: eligibilityText,
    rules,
    parse_warnings: warnings
  };
}
