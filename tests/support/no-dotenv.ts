/** Stands in for `dotenv` in tests, so importing app code never reads backend/.env. */
export function config(): { parsed: Record<string, string> } {
  return { parsed: {} };
}

export default { config };
