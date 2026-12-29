import { hash } from "../product/model.ts";
import type { compactTicket, ticketContext } from "./tickets.ts";

type Item = ReturnType<typeof compactTicket>;
export type Context = ReturnType<typeof ticketContext>;

// Compare decimal IDs without converting potentially large IDs to Number.
export const compareIds = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

function normalizeItem(item: Item) {
  return { ...item, warnings: item.warnings.toSorted() };
}

// The parent chain, fragments, text, lists and tables retain their original order.
export function normalizeContext(data: Context, rootId: string): Context {
  const ranks = new Map([rootId, ...data.parentChain].map((id, i) => [id, i]));
  const rank = (id: string) => ranks.get(id) ?? ranks.size;
  const order = (a: string, b: string) => rank(a) - rank(b) || compareIds(a, b);
  return {
    ...data, targetIds: data.targetIds.toSorted(order), children: data.children.toSorted(compareIds),
    related: data.related.toSorted(compareIds), relatedBy: data.relatedBy.toSorted(compareIds),
    mentions: data.mentions.toSorted(compareIds), mentionedBy: data.mentionedBy.toSorted(compareIds),
    tickets: data.tickets.map(normalizeItem).sort((a, b) => order(a.id, b.id)),
  };
}

// A semantic revision includes every source key, independently of JSON layout.
export function semanticHash(value: unknown) {
  return hash(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v));
}

function visibleItem(item: Item) {
  const { warnings, state, reason, ...required } = item;
  return { ...required, ...(state && { state }), ...(reason && { reason }), ...(warnings.length && { warnings }) };
}

export function visibleContext(data: Context) {
  const { tickets, ...fields } = data;
  return {
    ...Object.fromEntries(Object.entries(fields).filter(([, value]) => !Array.isArray(value) || value.length)),
    tickets: tickets.map(visibleItem),
  };
}

export function extraTicket(item: Item) {
  const normalized = normalizeItem(item);
  return { revision: semanticHash(normalized), value: visibleItem(normalized) };
}
