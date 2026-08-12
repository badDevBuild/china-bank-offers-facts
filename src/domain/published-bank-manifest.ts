export const PUBLISHED_BANK_CODES = [
  "ABC",
  "BOCOM",
  "BOS",
  "CCB",
  "CEB",
  "CGB",
  "CIB",
  "CITIC",
  "CMB",
  "CMBC",
  "CZB",
  "HXB",
  "ICBC",
  "NBCB",
  "PAB",
  "PSBC",
  "SPDB"
] as const;

export const PUBLISHED_BANK_CODES_CSV = PUBLISHED_BANK_CODES.join(",");

export const SOURCE_FIRST_MAX_DATA_AGE_HOURS = 72;
