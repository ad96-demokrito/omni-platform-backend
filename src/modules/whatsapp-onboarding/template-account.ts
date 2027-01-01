import { getGraphApiBaseUrl } from "../../config/meta";
import { httpError } from "../../utils/http-error";
import { getChannelWithCredentials } from "../channels/channels.service";

/** The WhatsApp account behind a channel, with what is needed to manage its templates. */
export interface TemplateAccount {
  wabaId: string;
  accessToken: string;
  apiBaseUrl: string;
}

export async function loadTemplateAccount(tenantId: string, channelId: string): Promise<TemplateAccount> {
  const channel = await getChannelWithCredentials(tenantId, channelId);
  if (!channel) throw httpError(404, "Channel not found");
  let credentials = channel.credentials;
  if (typeof credentials === "string") {
    try {
      credentials = JSON.parse(credentials);
    } catch {
      credentials = {};
    }
  }
  if (channel.type !== "whatsapp") throw httpError(400, "Templates are only available for WhatsApp channels");
  if (!credentials?.wabaId) {
    throw httpError(400, "WhatsApp channel is missing WABA ID. Please reconnect via Embedded Signup.");
  }
  if (!credentials?.accessToken) {
    throw httpError(400, "WhatsApp channel is missing access token. Please reconnect via Embedded Signup.");
  }
  return { wabaId: credentials.wabaId, accessToken: credentials.accessToken, apiBaseUrl: getGraphApiBaseUrl() };
}
