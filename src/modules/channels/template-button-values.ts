import { httpError } from "../../utils/http-error";

/**
 * Values for the buttons of a standard template: the end of a website link that holds {{1}}, and the code of a
 * Copy Code button. Shared by inbox, campaigns and flows. Carousel cards carry their own (see carousel-send.ts).
 */
export interface TemplateButtonValue {
  /** Position of the button on the template. */
  index: number;
  subType: "url" | "copy_code";
  param: string;
}

const MAX_BUTTONS = 10;
const MAX_VALUE_LENGTH = 2000;

/** Validates button values from an untrusted source. Throws a 400 error when invalid. */
export function normalizeButtonValues(raw: unknown): TemplateButtonValue[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_BUTTONS) {
    throw httpError(400, `buttonParams must list at most ${MAX_BUTTONS} buttons`);
  }
  const seen = new Set<number>();
  return raw.map((entry: unknown) => {
    const { index, subType, param } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= MAX_BUTTONS || seen.has(index)) {
      throw httpError(400, "A template button has an invalid position");
    }
    if (subType !== "url" && subType !== "copy_code") throw httpError(400, "A template button has an invalid type");
    if (typeof param !== "string" || param.length > MAX_VALUE_LENGTH) {
      throw httpError(400, `A template button value must be text of ${MAX_VALUE_LENGTH} characters or fewer`);
    }
    seen.add(index);
    return { index, subType, param };
  });
}

/** Applies `fn` (for example filling in {{name}}) to every value. */
export const mapButtonValues = (
  values: TemplateButtonValue[] | undefined,
  fn: (value: string) => string
): TemplateButtonValue[] | undefined => values?.map((value) => ({ ...value, param: fn(value.param) }));

/**
 * The end of a website link as WhatsApp wants it: special characters percent-encoded ("New York" -> "New%20York").
 * Characters that build a link (/ ? & = #) and parts that are encoded already stay as they are.
 */
export const encodeLinkValue = (value: string): string =>
  // Half of an emoji cannot be encoded
  encodeURI(value.trim().replace(/[\uD800-\uDFFF]/gu, ""))
    .replace(/%25([0-9a-f]{2})/gi, "%$1")
    .replace(/:/g, "%3A");

/** How a button value is called in a message for a person. */
export const describeButtonValue = ({ index, subType }: Pick<TemplateButtonValue, "index" | "subType">): string =>
  subType === "url" ? `the link of button ${index + 1}` : `the code of button ${index + 1}`;
