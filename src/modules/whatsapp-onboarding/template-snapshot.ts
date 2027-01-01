import { ensureRedisConnected, redis } from "../../db/redis";
import { getGraphApiBaseUrl } from "../../config/meta";
import { logger } from "../../utils/logger";
import { findTemplatesByName, type TemplateComponent, type WhatsAppTemplate } from "./templates.service";

const log = logger.child({ module: "template-snapshot" });

const CACHE_SECONDS = 10 * 60;
/** Shorter, so that one failed lookup does not leave a whole campaign without its text. */
const MISSING_CACHE_SECONDS = 60;

/** The wording of a template when it was sent, kept with the message: it may be edited or deleted at Meta later. */
export interface TemplateSnapshot {
  category?: string;
  components: TemplateComponent[];
}

/** Samples are left out: they are other people's example values and links that expire. */
function withoutSamples(component: TemplateComponent): TemplateComponent {
  const { example: _example, buttons, cards, ...rest } = component;
  return {
    ...rest,
    ...(buttons ? { buttons: buttons.map(({ example: _sample, ...button }) => button) } : {}),
    ...(cards ? { cards: cards.map((card) => ({ components: (card.components ?? []).map(withoutSamples) })) } : {}),
  };
}

function toSnapshot(template: WhatsAppTemplate | undefined): TemplateSnapshot | null {
  if (!template?.components?.length) return null;
  return { category: template.category, components: template.components.map(withoutSamples) };
}

/** Never throws: a message must go out also when its text cannot be looked up. */
export async function loadTemplateSnapshot(
  tenantId: string,
  credentials: { wabaId?: string; accessToken?: string },
  name: string,
  language: string
): Promise<TemplateSnapshot | undefined> {
  const { wabaId, accessToken } = credentials;
  if (!wabaId || !accessToken) return undefined;
  const key = `tenant:${tenantId}:template-snapshot:${wabaId}:${name}:${language}`;
  try {
    await ensureRedisConnected();
    const cached = await redis.get(key);
    if (cached) return (JSON.parse(cached) as TemplateSnapshot | null) ?? undefined;

    let snapshot: TemplateSnapshot | null = null;
    try {
      const templates = await findTemplatesByName(wabaId, accessToken, getGraphApiBaseUrl(), name);
      snapshot = toSnapshot(templates.find((t) => t.name === name && t.language === language));
    } catch (err) {
      log.warn("Could not read the text of a template that is being sent", { error: (err as Error).message });
    }
    await redis.set(key, JSON.stringify(snapshot), { EX: snapshot ? CACHE_SECONDS : MISSING_CACHE_SECONDS });
    return snapshot ?? undefined;
  } catch (err) {
    log.warn("Template snapshot cache failed", { error: (err as Error).message });
    return undefined;
  }
}
