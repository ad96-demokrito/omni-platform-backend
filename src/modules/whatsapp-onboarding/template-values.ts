import type { TemplateMessage } from "../campaigns/campaigns.types";
import { describeButtonValue, type TemplateButtonValue } from "../channels/template-button-values";
import type { TemplateComponent, WhatsAppTemplate } from "./templates.service";

/** Compares the values of a message with what an approved template needs. */

export type TemplateContent = Pick<WhatsAppTemplate, "name" | "language" | "components">;
type ButtonPosition = Pick<TemplateButtonValue, "index" | "subType">;

const isBlank = (value: string | undefined): boolean => !value?.trim();

const variablesIn = (text: string | undefined): string[] =>
  [...(text ?? "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((match) => match[1]);

const component = (template: TemplateContent, type: TemplateComponent["type"]) =>
  template.components?.find((c) => c.type === type);

/** The buttons whose value must be sent: website links with {{1}}, and copy codes. */
function buttonsWithValue(template: TemplateContent): ButtonPosition[] {
  return (component(template, "BUTTONS")?.buttons ?? []).flatMap((button, index): ButtonPosition[] => {
    if (button.type === "COPY_CODE") return [{ index, subType: "copy_code" }];
    return button.type === "URL" && button.url?.includes("{{") ? [{ index, subType: "url" }] : [];
  });
}

/** The header the sender fills in: any media, or a text with a variable. */
function fillableHeader(template: TemplateContent): TemplateMessage["headerType"] {
  const header = component(template, "HEADER");
  if (!header) return undefined;
  if (header.format && header.format !== "TEXT") return header.format;
  return variablesIn(header.text).length > 0 ? "TEXT" : undefined;
}

const cardCount = (template: TemplateContent): number => component(template, "CAROUSEL")?.cards?.length ?? 0;

const buttonValue = (message: TemplateMessage, spec: ButtonPosition) =>
  message.buttonParams?.find(({ index, subType }) => index === spec.index && subType === spec.subType);

/** What the message lacks compared with the approved template ("needs a value for {{2}}"), or null. */
export function findMissingValue(message: TemplateMessage, template: TemplateContent): string | null {
  const missing = variablesIn(component(template, "BODY")?.text).find((key) => isBlank(message.params?.[key]));
  if (missing) return `needs a value for {{${missing}}}`;

  const header = fillableHeader(template);
  if (header && isBlank(message.headerValue) && isBlank(message.mediaStorageKey)) {
    return `needs a header ${header.toLowerCase()}`;
  }

  const button = buttonsWithValue(template).find((spec) => isBlank(buttonValue(message, spec)?.param));
  if (button) return `needs a value for ${describeButtonValue(button)}`;

  const cards = cardCount(template);
  if (cards > 0 && message.carouselCards?.length !== cards) return `needs content for its ${cards} cards`;
  return null;
}

/** Keeps only the values the template asks for. WhatsApp refuses a message with more. */
export function keepNeededValues(message: TemplateMessage, template: TemplateContent): TemplateMessage {
  const result: TemplateMessage = { name: template.name, language: template.language };

  const keys = variablesIn(component(template, "BODY")?.text).filter((key) => message.params?.[key] !== undefined);
  if (keys.length > 0) result.params = Object.fromEntries(keys.map((key) => [key, message.params![key]]));

  const header = fillableHeader(template);
  if (header && message.headerType === header) {
    const { headerType, headerValue, mediaStorageKey, filename } = message;
    Object.assign(result, { headerType, headerValue, mediaStorageKey, filename });
  }
  const buttons = buttonsWithValue(template).flatMap((spec) => buttonValue(message, spec) ?? []);
  if (buttons.length > 0) result.buttonParams = buttons;

  const cards = cardCount(template);
  if (cards > 0 && message.carouselCards?.length === cards) result.carouselCards = message.carouselCards;
  return result;
}
