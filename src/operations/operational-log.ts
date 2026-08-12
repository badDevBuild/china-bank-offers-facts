export type OperationalLogEntry = Readonly<{
  timestamp: string;
  level: "info" | "error";
  event: string;
  [field: string]: unknown;
}>;

export function operationalLogLine(entry: OperationalLogEntry): string {
  return `${JSON.stringify(entry)}\n`;
}
