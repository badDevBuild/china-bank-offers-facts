function normalizeLiteral(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("und").replace(/\s+/gu, "");
}

export class MerchantNormalizer {
  readonly #aliases: ReadonlyMap<string, string>;

  constructor(aliases: Readonly<Record<string, string>> = {}) {
    this.#aliases = new Map(
      Object.entries(aliases).map(([alias, canonical]) => [
        normalizeLiteral(alias),
        normalizeLiteral(canonical)
      ])
    );
  }

  normalize(value: string): string {
    const normalized = normalizeLiteral(value);

    if (normalized.length === 0) {
      throw new Error("merchant must not be empty");
    }

    return this.#aliases.get(normalized) ?? normalized;
  }
}
