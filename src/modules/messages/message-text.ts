/** What a message says in plain text, for bubbles, lists, search and webhooks. */

const MEDIA_LABELS: Record<string, string> = {
  image: "[Image]",
  audio: "[Audio]",
  video: "[Video]",
  sticker: "[Sticker]",
};
const CANNOT_SHOW = "This kind of message can't be shown here. Open WhatsApp on the phone to see it.";

type Json = Record<string, any>;

function describeLocation(location: Json): string {
  const place = [location.name, location.address].filter(Boolean).join(", ");
  const { latitude, longitude } = location;
  const hasPoint = Number.isFinite(Number(latitude)) && Number.isFinite(Number(longitude));
  const link = hasPoint ? `https://www.google.com/maps?q=${Number(latitude)},${Number(longitude)}` : "";
  return [`📍 ${place || "Location"}`, link].filter(Boolean).join("\n");
}

function describeContact(contact: Json): string {
  const name = contact?.name?.formatted_name || contact?.name?.first_name || "Contact";
  const phones = (Array.isArray(contact?.phones) ? contact.phones : []).map((p: Json) => p?.phone).filter(Boolean);
  return `👤 ${name}${phones.length ? `: ${phones.join(", ")}` : ""}`;
}

/** Kinds of customer message that have no text of their own. `raw` is the provider's message as it was stored. */
function describeRaw(raw: Json | undefined): string {
  if (raw?.location) return describeLocation(raw.location);
  if (Array.isArray(raw?.contacts) && raw.contacts.length > 0) return raw.contacts.map(describeContact).join("\n");
  if (raw?.reaction) return raw.reaction.emoji ? `Reacted with ${raw.reaction.emoji}` : "Removed a reaction";
  return CANNOT_SHOW;
}

export function messageText(type: string, content: Json | string | undefined): string {
  if (typeof content === "string") return content;
  if (content?.text) return content.text;
  if (type === "template") return `[Template: ${content?.templateName || ""}]`;
  if (type === "document" || type === "file") return content?.filename ? `[Document: ${content.filename}]` : "[Document]";
  if (type === "unknown") return describeRaw(content?.raw);
  return MEDIA_LABELS[type] ?? "";
}

/** The same for the conversation list, where a template shows the text the customer received. */
export function messagePreview(type: string, content: Json | string | undefined): string {
  if (type === "template" && typeof content === "object") {
    const components: Json[] = content?.template?.components ?? [];
    const body: string | undefined = components.find((c) => c?.type === "BODY")?.text;
    if (body) return body.replace(/\{\{(\w+)\}\}/g, (token, key: string) => content?.templateParams?.[key] ?? token);
  }
  return messageText(type, content);
}
