import type { PoolClient } from "pg";
import { getWabaId, resolveTemplateSetups } from "../whatsapp-onboarding/template-setup.service";
import type { FlowDefinition, FlowNode, TemplateNode } from "./flows.types";

/** Flow nodes that use the values saved with their template instead of values of their own. */

const DEFAULT_LANGUAGE = "en";

const keyOf = (node: TemplateNode): { name: string; language: string } => ({
  name: node.templateName,
  language: node.language || DEFAULT_LANGUAGE,
});

const isFollowing = (node: FlowNode): node is TemplateNode =>
  node.type === "template" && node.useTemplateSetup === true;

/** The template nodes still waiting for their template's values. */
export const nodesWithoutValues = (definition: FlowDefinition): TemplateNode[] => definition.nodes.filter(isFollowing);

export const describeMissingSetup = (node: TemplateNode): string =>
  `The template "${node.templateName}" (${keyOf(node).language}) has no saved values for this WhatsApp account. ` +
  "Set them up on the Templates page, or enter values in the flow.";

/**
 * Writes the current values of each followed template into its node. The WhatsApp account of the channel decides which
 * values. A node whose template has none keeps `useTemplateSetup`, and must not be sent.
 */
export async function fillTemplateSetups(
  tenantId: string,
  channelId: string,
  definition: FlowDefinition
): Promise<FlowDefinition> {
  const following = nodesWithoutValues(definition);
  const wabaId = following.length > 0 ? await getWabaId(tenantId, channelId) : undefined;
  if (!wabaId) return definition;

  const setups = await resolveTemplateSetups(tenantId, wabaId, following.map(keyOf));
  return {
    ...definition,
    nodes: definition.nodes.map((node) => {
      if (!isFollowing(node)) return node;
      const { name, language } = keyOf(node);
      const setup = setups.find((s) => s.name === name && s.language === language);
      if (!setup) return node;
      return {
        ...node,
        useTemplateSetup: undefined,
        templateParams: setup.params,
        headerType: setup.headerType,
        headerValue: setup.headerValue,
        mediaStorageKey: setup.mediaStorageKey,
        filename: setup.filename,
        buttonParams: setup.buttonParams,
        carouselCards: setup.carouselCards,
      };
    }),
  };
}

/**
 * Problems that stop a flow from being published: followed templates without saved values. A flow is not tied to one
 * WhatsApp account, so values on any account of the workspace are enough here; launching checks the account itself.
 */
export async function findSetupProblems(
  client: PoolClient,
  tenantId: string,
  definition: FlowDefinition
): Promise<string[]> {
  const following = nodesWithoutValues(definition);
  if (following.length === 0) return [];
  const { rows } = await client.query<{ name: string; language: string }>(
    "SELECT DISTINCT name, language FROM template_setups WHERE tenant_id = $1 AND name = ANY($2::text[])",
    [tenantId, following.map((node) => node.templateName)]
  );
  return following
    .filter((node) => !rows.some((r) => r.name === node.templateName && r.language === keyOf(node).language))
    .map(
      (node) =>
        `Node "${node.id}" (template): "${node.templateName}" (${keyOf(node).language}) has no saved values. ` +
        "Set them up on the Templates page, or enter values in the node."
    );
}
