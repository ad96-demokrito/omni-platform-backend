/**
 * CSV helpers shared by the exports (monthly GST package, contacts).
 *
 * One CSV cell. Text that starts with = + - @ (or a tab/CR) would be run as a formula by Excel and Google Sheets, and
 * names, emails and custom fields are typed by customers, so it is defused with a leading apostrophe. Cells that
 * contain a comma, a quote or a line break are quoted.
 */
export function csvText(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** A leading BOM makes Excel read the file as UTF-8 (names with accents or non-Latin letters). */
export const CSV_BOM = "\uFEFF";
