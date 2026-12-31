import { resolvePortNext } from "./flow-engine";
import type { FlowDefinition, FlowNode, TemplateNode } from "./flows.types";

export interface FlowFirstMessages {
  /** Templates that can be the first message, one per path. */
  templates: TemplateNode[];
  /** Nodes that would open a path with ordinary text. */
  textNodes: FlowNode[];
}

/** Where a node that sends nothing can lead to. */
function nextOfSilentNode(node: FlowNode): Array<string | null | undefined> {
  const onward = resolvePortNext(node, "continue");
  switch (node.type) {
    case "condition":
      return [...(node.branches ?? []).map((b) => b.next), node.default];
    case "intent_router":
      return [...(node.branches ?? []).map((b) => b.next), node.default, onward];
    case "action":
      return [node.onSuccess, node.onFailure, onward];
    case "ai_agent":
      return [node.onFallback, onward];
    case "wait":
      return [onward];
    default:
      return [];
  }
}

/**
 * The first message on every path of a flow. A campaign writes to people who may not have written in the last 24 hours,
 * and WhatsApp then only delivers an approved template, so a path that opens with text cannot be sent.
 */
export function findFirstMessages(definition: FlowDefinition): FlowFirstMessages {
  const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
  const result: FlowFirstMessages = { templates: [], textNodes: [] };
  const seen = new Set<string>();
  const queue: Array<string | null | undefined> = [definition.entryNodeId];

  while (queue.length > 0) {
    const id = queue.pop();
    const node = id ? nodes.get(id) : undefined;
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);

    if (node.type === "template") {
      result.templates.push(node);
    } else if (
      node.type === "message" ||
      node.type === "input" ||
      (node.type === "handoff" && node.customerMessage?.trim()) ||
      (node.type === "ai_agent" && node.knowledgeBaseId && node.sendImmediately !== false)
    ) {
      result.textNodes.push(node);
    } else {
      queue.push(...nextOfSilentNode(node));
    }
  }
  return result;
}
