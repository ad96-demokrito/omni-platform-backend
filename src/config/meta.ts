/**
 * Single source of truth for the Meta Graph API version. Every WhatsApp call (sends, templates, onboarding, media)
 * reads it from here, so moving to a newer version is one env change. Channels onboarded earlier stored their own
 * `apiBaseUrl` (v21.0 at the time); that stored value is deliberately ignored.
 */
const DEFAULT_GRAPH_API_BASE_URL = "https://graph.facebook.com/v26.0";

export function getGraphApiBaseUrl(): string {
  const configured = (process.env.META_GRAPH_API_BASE_URL || "").trim().replace(/\/+$/, "");
  return configured || DEFAULT_GRAPH_API_BASE_URL;
}

/** "v26.0" for the Embedded Signup JS SDK (`FB.init({ version })`), taken from the same base URL. */
export function getGraphApiVersion(): string {
  const match = getGraphApiBaseUrl().match(/\/(v\d+\.\d+)$/);
  return match ? match[1] : "v26.0";
}
