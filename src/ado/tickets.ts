import type { Project } from "../config.ts";
import type { Issue, RawRow } from "./csv.ts";
import { evidenceFields } from "./fields.ts";
import { markdown, mentions } from "./markdown.ts";

const supported = new Set(["Epic", "Feature", "User Story", "Task", "Bug"]);
type Release = {
  explicitValue: string | null;
  inferredValue: string | null;
  fieldStatus: "unconfigured" | "missing-column" | "empty" | "provided" | "conflicting";
  basis: "explicit" | "parent-story" | "unknown" | "conflict";
  scope: "target" | "other" | "unknown";
};
type Fragment = { id: string; field: string; text: string };
export type Ticket = {
  id: string; type: string; title: string; state: string; reason: string; parentId: string | null;
  status: "included" | "excluded" | "conflicting";
  sources: RawRow[]; fragments: Fragment[]; release: Release;
  children: string[]; related: string[]; relatedBy: string[]; mentions: string[]; mentionedBy: string[];
};

function makeTicket(id: string, sources: RawRow[], config: Project, issues: Issue[], richFields: string[]): Ticket {
  const report = (code: string, detail?: string) => issues.push({ code, ticketId: id, ...(detail && { detail }) });
  const versions = new Set(sources.map(row => JSON.stringify(Object.entries(row.rawFields).sort())));
  const conflict = versions.size > 1;
  if (conflict) report("conflicting-rows");
  else if (sources.length > 1) report("duplicate-row");
  // A conflicting ID has no preferred row. Preserve every variant for review.
  const fields = conflict ? {} : sources[0]!.rawFields;
  const type = fields["Work Item Type"]?.trim() ?? "";
  const title = fields.Title?.trim() ?? "";
  const status = conflict ? "conflicting" : supported.has(type) ? "included" : "excluded";
  const parent = fields.Parent?.trim();
  const parentId = parent && /^[1-9]\d*$/.test(parent) ? parent : null;
  const field = config.releaseField;
  const explicitValue = field ? fields[field]?.trim() || null : null;
  const release: Release = {
    explicitValue, inferredValue: null,
    fieldStatus: conflict ? "conflicting" : !field ? "unconfigured" : !Object.hasOwn(fields, field)
      ? "missing-column" : explicitValue ? "provided" : "empty",
    basis: conflict ? "conflict" : explicitValue ? "explicit" : "unknown",
    scope: "unknown",
  };
  const fragments: Fragment[] = [];
  const references = new Set(mentions(title));
  const related = new Set<string>();
  for (const name of ["Related", "Related IDs", "Related Work Items"]) {
    const value = fields[name]?.trim();
    if (!value) continue;
    if (!/^#?[1-9]\d*(?:[\s,;]+#?[1-9]\d*)*$/.test(value)) {
      report("unparsed-related", name);
      continue;
    }
    for (const ref of value.match(/\d+/g) ?? []) if (ref !== id) related.add(ref);
  }
  if (status === "excluded") report("unsupported-type", type || "(empty)");
  if (status === "included") {
    if (!title) report("missing-title");
    if (parent && !parentId) report("invalid-parent", parent);
    if (!parent && type !== "Epic") report("no-parent");
    if (!explicitValue && type === "User Story") report("unknown-story-release", release.fieldStatus);
    for (const name of richFields) {
      if (!Object.hasOwn(fields, name)) continue;
      const raw = fields[name];
      if (!raw) continue;
      const text = markdown(raw);
      if (/<img\b|!\[[^\]]*\]\(/i.test(raw)) report("unverified-image", name);
      if (!text) continue;
      for (const ref of mentions(text)) references.add(ref);
      // Keep tables, lists and their surrounding conditions in the same source fragment.
      fragments.push({ id: id + "/" + encodeURIComponent(name), field: name, text });
    }
    if (!fragments.some(f => f.field === "Description")) report("missing-description");
    if (type === "User Story" && !fragments.some(f => f.field === "Acceptance Criteria")) {
      report("missing-acceptance-criteria");
    }
  }
  references.delete(id);
  return {
    id, type, title, status, parentId, sources, release, fragments,
    state: fields.State?.trim() ?? "", reason: fields.Reason?.trim() ?? "",
    children: [], related: [...related], relatedBy: [], mentions: [...references], mentionedBy: [],
  };
}

function findCycles(tickets: Map<string, Ticket>, issues: Issue[]) {
  const visited = new Set<string>();
  const cyclic = new Set<string>();
  for (const ticket of tickets.values()) {
    const path = new Set<string>();
    let current: Ticket | undefined = ticket;
    while (current && !visited.has(current.id)) {
      if (path.has(current.id)) {
        const nodes = [...path].slice([...path].indexOf(current.id));
        for (const id of nodes) {
          cyclic.add(id);
          issues.push({ code: "parent-cycle", ticketId: id });
        }
        break;
      }
      path.add(current.id);
      current = current.parentId ? tickets.get(current.parentId) : undefined;
    }
    for (const id of path) visited.add(id);
  }
  return cyclic;
}

export function indexTickets(rows: RawRow[], config: Project, issues: Issue[], legacy = false) {
  const richFields = evidenceFields(config, legacy);
  const tickets = new Map<string, Ticket>();
  for (const [id, sources] of Map.groupBy(rows, r => r.rawFields.ID!.trim())) {
    if (!/^[1-9]\d*$/.test(id)) {
      for (const { file, row } of sources) issues.push({ code: "invalid-id", file, row });
      continue;
    }
    tickets.set(id, makeTicket(id, sources, config, issues, richFields));
  }
  const cyclic = findCycles(tickets, issues);
  for (const ticket of tickets.values()) {
    if (ticket.status !== "included") continue;
    const { parentId, id, release } = ticket;
    const parent = parentId ? tickets.get(parentId) : undefined;
    if (parentId && parent?.status !== "included") {
      issues.push({ code: parent ? "unresolved-parent" : "missing-parent", ticketId: id, detail: parentId });
    }
    if (parent?.status === "included" && !cyclic.has(id)) {
      parent.children.push(id);
      const fromStory = parent.type === "User Story" && !cyclic.has(parent.id) && parent.release.explicitValue;
      if (fromStory && (ticket.type === "Task" || ticket.type === "Bug")) {
        if (!release.explicitValue) {
          release.inferredValue = fromStory;
          release.basis = "parent-story";
        } else if (fromStory !== release.explicitValue) {
          release.basis = "conflict";
          issues.push({ code: "release-conflict", ticketId: id, detail: parent.id });
        }
      }
    }
    const value = release.explicitValue ?? release.inferredValue;
    if (value && config.targetRelease && release.basis !== "conflict") {
      release.scope = config.targetRelease === value ? "target" : "other";
    }
    for (const ref of ticket.related) {
      const target = tickets.get(ref);
      if (target?.status === "included") target.relatedBy.push(id);
      else issues.push({ code: "unresolved-related", ticketId: id, detail: ref });
    }
    for (const ref of ticket.mentions) {
      const target = tickets.get(ref);
      if (target?.status === "included") target.mentionedBy.push(id);
      else issues.push({ code: "unresolved-mention", ticketId: id, detail: ref });
    }
  }
  return tickets;
}

// Hierarchy assigns work, never business meaning. Group nested Tasks/Bugs with their
// nearest Story, or the outermost standalone Task/Bug when there is no Story.
export function ticketGroups(tickets: Map<string, Ticket>) {
  const groups = new Map<string, Ticket[]>();
  const owner = new Map<string, string>();
  const supporting = (t: Ticket) => t.type === "Task" || t.type === "Bug";
  for (const ticket of tickets.values()) {
    if (ticket.status !== "included") continue;
    let root = ticket;
    const path: string[] = [];
    while (supporting(root) && root.parentId && !owner.has(root.id)) {
      const parent = tickets.get(root.parentId);
      if (!parent?.children.includes(root.id) || !(supporting(parent) || parent.type === "User Story")) break;
      path.push(root.id);
      root = parent;
    }
    const key = owner.get(root.id) ?? root.id;
    for (const id of [...path, root.id]) owner.set(id, key);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(ticket);
  }
  return groups;
}

export function compactTicket(t: Ticket, issues: Map<string | undefined, Issue[]>) {
  return {
    id: t.id, type: t.type, title: t.title, state: t.state, reason: t.reason, parentId: t.parentId,
    release: t.release, fragments: t.fragments,
    warnings: issues.get(t.id)?.map(i => i.code) ?? [],
  };
}

export function ticketContext(root: Ticket, group: Ticket[], tickets: Map<string, Ticket>, issues: Map<string | undefined, Issue[]>) {
  const selected = new Map<string, Ticket>([[root.id, root]]);
  const parentChain: string[] = [];
  let child = root;
  while (child.parentId && !selected.has(child.parentId)) {
    const parent = tickets.get(child.parentId);
    if (!parent?.children.includes(child.id)) break;
    selected.set(parent.id, parent);
    parentChain.push(parent.id);
    child = parent;
  }
  for (const t of group) {
    selected.set(t.id, t);
    for (const id of [...t.related, ...t.relatedBy, ...t.mentions, ...t.mentionedBy]) {
      const related = tickets.get(id);
      if (related?.status === "included") selected.set(id, related);
    }
  }
  return {
    storyId: root.type === "User Story" ? root.id : undefined,
    targetIds: group.map(t => t.id), parentChain, children: root.children,
    related: root.related, relatedBy: root.relatedBy,
    mentions: root.mentions, mentionedBy: root.mentionedBy,
    tickets: Array.from(selected.values(), t => compactTicket(t, issues)),
  };
}
