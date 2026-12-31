/**
 * Fills {{name}}, {{contact.city}} or {{name|there}} from `vars`. The part after "|" is used when the value is missing
 * or blank; without it a missing value becomes an empty string.
 */
export function interpolate(template: string, vars: Record<string, any>): string {
  if (!template || typeof template !== "string") return "";
  return template.replace(/\{\{\s*([\w.]+)\s*(?:\|([^{}]*))?\}\}/g, (_match, path: string, fallback?: string) => {
    let current: any = vars;
    for (const part of path.split(".")) {
      if (current === undefined || current === null) break;
      current = current[part];
    }
    const value = current === undefined || current === null ? "" : String(current);
    return value.trim() ? value : (fallback?.trim() ?? value);
  });
}
