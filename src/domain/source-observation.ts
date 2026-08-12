import { createHash } from "node:crypto";

export type SourceObservationItem = Readonly<{
  canonical_url: string;
  observed_title: string;
  observed_source_id: string | null;
  detail_hash: string | null;
}>;

export type SourceObservationComparison = Readonly<{
  baseline_semantic_list_hash: `sha256:${string}` | null;
  current_semantic_list_hash: `sha256:${string}`;
  semantic_list_hash_changed: boolean;
  added_items: readonly SourceObservationItem[];
  removed_items: readonly SourceObservationItem[];
  title_changes: readonly Readonly<{
    canonical_url: string;
    baseline_title: string;
    current_title: string;
  }>[];
  detail_hash_changes: readonly Readonly<{
    canonical_url: string;
    baseline_detail_hash: string;
    current_detail_hash: string;
  }>[];
  volatile_id_changes: readonly Readonly<{
    canonical_url: string;
    baseline_observed_source_id: string | null;
    current_observed_source_id: string | null;
  }>[];
  page_reuse_candidates: readonly string[];
  classification: "initial" | "unchanged" | "observed_change" | "review_required";
}>;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/u;

function validateItems(items: readonly SourceObservationItem[]): void {
  const urls = new Set<string>();
  for (const item of items) {
    let url: URL;
    try {
      url = new URL(item.canonical_url);
    } catch {
      throw new Error("source observation canonical URL is invalid");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("source observation canonical URL is invalid");
    }
    if (urls.has(item.canonical_url)) {
      throw new Error("source observation URLs must be unique");
    }
    urls.add(item.canonical_url);
    if (item.observed_title.trim().length === 0) {
      throw new Error("source observation title must not be blank");
    }
    if (item.detail_hash !== null && !SHA256_PATTERN.test(item.detail_hash)) {
      throw new Error("source observation detail hash is invalid");
    }
  }
}

function sortedItems(
  items: readonly SourceObservationItem[]
): readonly SourceObservationItem[] {
  return [...items].sort((left, right) =>
    left.canonical_url.localeCompare(right.canonical_url)
  );
}

export function sourceObservationSemanticHash(
  items: readonly SourceObservationItem[]
): `sha256:${string}` {
  validateItems(items);
  const semanticItems = sortedItems(items).map((item) => ({
    canonical_url: item.canonical_url,
    title: item.observed_title
  }));
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(semanticItems))
    .digest("hex")}`;
}

export function compareSourceObservationItems(
  baseline: readonly SourceObservationItem[] | null,
  current: readonly SourceObservationItem[]
): SourceObservationComparison {
  validateItems(current);
  if (baseline !== null) {
    validateItems(baseline);
  }

  const currentItems = sortedItems(current);
  const baselineItems = baseline === null ? [] : sortedItems(baseline);
  const currentByUrl = new Map(
    currentItems.map((item) => [item.canonical_url, item])
  );
  const baselineByUrl = new Map(
    baselineItems.map((item) => [item.canonical_url, item])
  );
  const addedItems = currentItems.filter(
    (item) => !baselineByUrl.has(item.canonical_url)
  );
  const removedItems = baselineItems.filter(
    (item) => !currentByUrl.has(item.canonical_url)
  );
  const titleChanges: SourceObservationComparison["title_changes"][number][] = [];
  const detailHashChanges:
    SourceObservationComparison["detail_hash_changes"][number][] = [];
  const volatileIdChanges:
    SourceObservationComparison["volatile_id_changes"][number][] = [];

  for (const currentItem of currentItems) {
    const baselineItem = baselineByUrl.get(currentItem.canonical_url);
    if (baselineItem === undefined) {
      continue;
    }
    if (baselineItem.observed_title !== currentItem.observed_title) {
      titleChanges.push({
        canonical_url: currentItem.canonical_url,
        baseline_title: baselineItem.observed_title,
        current_title: currentItem.observed_title
      });
    }
    if (
      baselineItem.detail_hash !== null &&
      currentItem.detail_hash !== null &&
      baselineItem.detail_hash !== currentItem.detail_hash
    ) {
      detailHashChanges.push({
        canonical_url: currentItem.canonical_url,
        baseline_detail_hash: baselineItem.detail_hash,
        current_detail_hash: currentItem.detail_hash
      });
    }
    if (baselineItem.observed_source_id !== currentItem.observed_source_id) {
      volatileIdChanges.push({
        canonical_url: currentItem.canonical_url,
        baseline_observed_source_id: baselineItem.observed_source_id,
        current_observed_source_id: currentItem.observed_source_id
      });
    }
  }

  const baselineHash = baseline === null
    ? null
    : sourceObservationSemanticHash(baselineItems);
  const currentHash = sourceObservationSemanticHash(currentItems);
  const semanticHashChanged = baselineHash !== null && baselineHash !== currentHash;
  const pageReuseCandidates = titleChanges.map((change) => change.canonical_url);
  const classification = baseline === null
    ? "initial"
    : pageReuseCandidates.length > 0
      ? "review_required"
      : semanticHashChanged || detailHashChanges.length > 0
        ? "observed_change"
        : "unchanged";

  return {
    baseline_semantic_list_hash: baselineHash,
    current_semantic_list_hash: currentHash,
    semantic_list_hash_changed: semanticHashChanged,
    added_items: addedItems,
    removed_items: removedItems,
    title_changes: titleChanges,
    detail_hash_changes: detailHashChanges,
    volatile_id_changes: volatileIdChanges,
    page_reuse_candidates: pageReuseCandidates,
    classification
  };
}
