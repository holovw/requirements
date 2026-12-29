import { join } from "node:path";
import { visibleContext } from "../ado/context.ts";
import { compactJson, writeJson } from "../files.ts";
import { hash } from "../product/model.ts";
import { batchBytes, batchLimit, type RecordState } from "./contracts.ts";
import type { loadQueue } from "./queue.ts";

type Queue = ReturnType<typeof loadQueue>;

// Only single-target leaves with no lateral links. Parents may be shared, never targets.
export function selectBundle(queue: Queue, pending: RecordState[], size: number, sessionTasks: number) {
  const { batch } = queue.state;
  const limit = Math.min(size, batchLimit - batch.started.length,
    sessionTasks - (batch.carried?.tasks ?? 0) - batch.started.length);
  let remaining = batchBytes - (batch.carried?.bytes ?? 0) - batch.bytes;
  const selected: RecordState[] = [];
  for (const record of pending) {
    if (record.status !== "ready") continue;
    if (selected.length >= limit || record.extra.length || record.attempts) break;
    const data = queue.assessmentContext(record);
    const bytes = queue.estimatedBytes(record);
    if (bytes > Math.min(remaining, 2048) || data.targetIds.length !== 1 || data.children.length ||
        data.related.length || data.relatedBy.length || data.mentions.length || data.mentionedBy.length ||
        data.tickets.some(t => t.id !== data.targetIds[0] && !data.parentChain.includes(t.id))) break;
    selected.push(record);
    remaining -= bytes;
  }
  return selected;
}

export function bundlePacket(root: string, queue: Queue, members: RecordState[]) {
  const parents = new Map<string, ReturnType<typeof visibleContext>["tickets"][number]>();
  const groups = members.map(record => {
    const data = queue.assessmentContext(record);
    const { tickets, ...fields } = visibleContext(data);
    for (const ticket of tickets) {
      if (data.parentChain.includes(ticket.id)) parents.set(ticket.id, ticket);
    }
    return { ...fields, tickets: tickets.filter(t => data.targetIds.includes(t.id)) };
  });
  const input = { groups, parents: Object.fromEntries(parents) };
  const json = compactJson(input);
  const path = `work/${queue.state.profile}/bundles/${hash(json)}.json`;
  writeJson(join(root, path), input, true);
  const packets = members.map(record => queue.packet(record));
  const { schema, instruction, operation } = packets[0]!;
  return {
    operation, instruction, schema, path, bytes: Buffer.byteLength(json),
    separateBytes: members.reduce((sum, r) => sum + queue.estimatedBytes(r), 0),
    tasks: packets.map(({ taskId, inputVersion, inputs, output }, group) =>
      ({ group, taskId, inputVersion, references: inputs.map(i => i.ref), output })),
  };
}
