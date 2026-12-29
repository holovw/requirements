import { checksFor, labels } from "../orchestrator/aspects.ts";
import { apiId, type Model, type Scope } from "./model.ts";
import { anchor, byEndpoint, document, link, plain, report, ticketLink, verbatim } from "./markdown.ts";

const comparison = {
  definition: "Спільне правило. Реалізацію перевіряють у місцях застосування.",
  consistent: "Узгоджується зі спостереженням", conflict: "Суперечність",
  "not-found": "Реалізацію не знайдено", unclear: "Потрібне уточнення",
};
const kinds = {
  requirement: "Вимога", defect: "Опис дефекту", "reporter-expectation": "Очікування автора",
  "team-decision": "Рішення команди в ADO",
};
export const issueKind = {
  conflict: "Конфлікт", undocumented: "Незадокументована поведінка", missing: "Прогалина",
  ambiguous: "Неоднозначність", reconsider: "Повторний розгляд",
};

function list(label: string, items?: string[]) {
  return items?.length ? " · " + label + " — " + items.map(value => verbatim(value)).join(", ") : "";
}

function ruleText(data: Model, current: Scope, rule: Scope["rules"][number]) {
  const related = new Set<string>();
  let canonical = false;
  for (const claimId of rule.claimIds) {
    for (const { scope, nodeId } of data.locations.get(claimId) ?? []) {
      if (Boolean(scope.page) === Boolean(current.page)) continue;
      for (const other of scope.rules) {
        if (other.nodeId !== nodeId || !other.claimIds.includes(claimId)) continue;
        const same = other.statement === rule.statement && rule.claimIds.every(c => other.claimIds.includes(c));
        const definition = current.page ? other : rule;
        // Keep links to exact matches from pre-definition consolidations.
        if (definition.comparison !== "definition" && !(same && scope.top.kind === "concept")) continue;
        if (current.page && same) canonical = true;
        const label = current.page ? "Спільне правило" : "Застосування";
        related.add(link(current.file, scope.file, label + " · " + scope.top.title + " / " + other.id, "rule-" + other.id));
      }
    }
  }
  return [canonical ? "" : verbatim(rule.statement), ...related].filter(Boolean).join(" · ");
}

export function renderScope(data: Model, s: Scope) {
  const { file, page } = s;
  const lines: string[] = [anchor(s.id)];
  if (s.result) lines.push(verbatim(s.result.summary));
  const children = Map.groupBy(s.nodes.slice(1), n => n.parentId);
  const ordered: Scope["nodes"] = [s.top];
  const inventory: string[] = [];
  function visit(parent: string, depth: number) {
    for (const n of children.get(parent) ?? []) {
      ordered.push(n);
      const type = page?.elements.find(e => e.id === n.id)?.type;
      inventory.push("  ".repeat(depth) + "- " + link(file, file, n.title, n.id) +
        (type && type !== "unknown" ? " · " + plain(type) : ""));
      visit(n.id, depth + 1);
    }
  }
  visit(s.id, 0);
  if (ordered.length !== s.nodes.length) throw new Error("Unreachable elements on " + s.id);
  if (page) {
    const nav = data.navigation;
    const stories = [...new Set(s.claims.map(c => c.ticketId))].flatMap(id => {
      const t = data.tickets.get(id)!;
      return t.type === "User Story" && t.title ? [ticketLink(file, id) + " · " + plain(t.title)] : [];
    });
    const incoming = nav.filter(x => x.href === page.route).map(x => link(file, x.from.file, x.from.top.title + " / " + x.title, x.id));
    const outgoing = nav.filter(x => x.from === s).map(x => {
      const targets = data.scopes.filter(t => t.top.kind === "page" && t.page?.route === x.href);
      return link(file, file, x.title, x.id) + " → " + (targets.length === 1
        ? link(file, targets[0]!.file, x.href, targets[0]!.id) : plain(x.href) + " (ціль не підтверджена)");
    });
    lines.push("**Пов’язані User Story** " + (stories.join(", ") || "Не встановлено"),
      "**Маршрут** " + plain(page.route), "**Точки входу** " + (incoming.join(", ") || "Не встановлено"),
      "**Переходи** " + (outgoing.join(", ") || "Не встановлено"),
      "**Елементи**", inventory.join("\n") || "Підтверджених елементів немає.");
  }
  if (s.top.kind === "planned") lines.push("> Запланований елемент. Прив’язка не підтверджує реалізацію.");
  if (!s.result) lines.push("> Консолідація ще не завершена. Показано доступні джерела.");
  const upstream = data.upstreamByScope.get(s.id)!;
  lines.push("**Відкриті питання · " + (s.questions.length + upstream.length) + "**",
    [...s.questions.map(q => "- " + link(file, file, q.question, "question-" + q.id)),
      ...upstream.map(q => "- " + link(file, report, q.question, q.id))].join("\n"));
  const gapNodes = new Set(s.claims.filter(c => c.gaps.length).map(c => c.nodeId));
  if (gapNodes.size) lines.push("**Прогалини ADO** · " + ordered.filter(n => gapNodes.has(n.id))
    .map(n => link(file, file, n.title, n.id)).join(", "));
  if (page) lines.push("> Статичний аналіз не підтверджує виконання у браузері. Для непозначених аспектів потрібно уточнити, чи вони застосовуються і де описані.");

  for (const node of ordered) {
    const id = node.id;
    const claims = s.claims.filter(c => c.nodeId === id);
    const rules = s.rules.filter(r => r.nodeId === id);
    const observations = s.observations.filter(o => o.elementId === id);
    const questions = s.questions.filter(q => q.nodeId === id);
    const checks = page ? checksFor(node.type ?? node.kind) : [];
    const shared = new Set<string>();
    const citations = (item: {claimIds: string[]; observationIds: string[]; decisionIds: string[]}) => {
      const sources = item.claimIds.map(key => {
        const c = claims.find(c => c.id === key)!;
        const release = data.tickets.get(c.ticketId)!.release;
        const version = release.explicitValue ?? release.inferredValue;
        return "- " + ticketLink(file, c.ticketId) + " · " + kinds[c.kind] +
          " · " + plain(decodeURIComponent(c.fragmentId.split("/")[1]!)) +
          " · реліз " + (version ? plain(version) : "невідомий") +
          (release.basis === "parent-story" ? " (припущення)" : release.basis === "conflict" ? " (конфлікт)" : "") +
          " — " + verbatim(c.quote, true) + list("Умови", c.conditions) + list("Винятки", c.exceptions);
      });
      for (const key of item.decisionIds) {
        const d = s.decisions.find(d => d.id === key)!;
        sources.push("- Рішення " + plain(key) + " · " + plain(d.author) + " · " + d.recordedAt.slice(0, 10) +
          " — " + verbatim(d.text, true) + list("Питання", d.questionIds));
      }
      if (item.observationIds.length) sources.push("- Код · " + item.observationIds.map(key =>
        link(file, file, key, "obs-" + key)).join(", "));
      return sources.join("\n");
    };
    lines.push(id === s.id ? "" : anchor(id), "## " + (id === s.id && page ? "Загальні правила" : plain(node.title)) + " · " + id,
      "### Очікувана поведінка");
    if (checks.length) {
      const missing: string[] = [];
      const covered: string[] = [];
      for (const key of checks) {
        const links = [
          ...rules.filter(r => r.aspects?.includes(key)).map(r => link(file, file, r.id, "rule-" + r.id)),
          ...questions.filter(q => q.aspects?.includes(key)).map(q => link(file, file, q.id, "question-" + q.id)),
        ];
        if (links.length) covered.push("- " + labels[key] + " · " + links.join(", "));
        else missing.push(labels[key]);
      }
      if (covered.length) lines.push(covered.join("\n"));
      if (missing.length) lines.push("**Непозначені аспекти** · " + missing.join(", "));
    }
    if (!rules.length) lines.push("Нормативних правил у поточних результатах немає.");
    for (const r of rules) {
      const text = ruleText(data, s, r);
      lines.push(anchor("rule-" + r.id), "**" + plain(r.id) + "** · " + text, "*" + comparison[r.comparison] + "*", citations(r));
      const linked = questions.filter(q => q.rule === r.id);
      if (linked.length) lines.push(linked.map(q => link(file, file, issueKind[q.kind] + " · " + q.question, "question-" + q.id)).join(" · "));
    }
    if (!s.result && claims.length) lines.push("### Джерела до зіставлення");
    for (const c of claims) {
      for (const x of data.locations.get(c.id) ?? []) {
        if (x.nodeId !== id) shared.add(link(file, x.scope.file, x.scope.nodes.find(n => n.id === x.nodeId)!.title, x.nodeId));
      }
      if (!s.result) lines.push(kinds[c.kind] + " · " + verbatim(c.statement), citations({ claimIds: [c.id], observationIds: [], decisionIds: [] }));
    }
    if (shared.size) lines.push("Пов’язані вузли · " + [...shared].join(", "));
    if (observations.length || page) lines.push("### Спостереження з коду");
    if (page && !observations.length) lines.push("Немає даних зі статичного аналізу.");
    for (const o of observations) {
      lines.push(anchor("obs-" + o.id), "**" + plain(o.id) + "** · " + verbatim(o.behavior),
        (o.evidence === "static-candidate" ? "Кандидат" : "Статичне спостереження") + " · " + plain(o.source));
    }
    const usages = observations.filter(o => o.endpoint);
    if (usages.length) lines.push("### Data Source & API Integration");
    for (const o of usages) {
      lines.push(link(file, byEndpoint, o.endpoint!, apiId(o.endpoint!)) + " · " + link(file, file, o.id, "obs-" + o.id) +
        (o.trigger ? " · Виклик — " + plain(o.trigger) : "") + list("Параметри", o.parameters) +
        list("Поля", o.fields) + list("Вплив на інтерфейс", o.effects) + list("Помилки", o.errors));
    }
    const gaps = new Set(claims.flatMap(c => c.gaps.map(g => ticketLink(file, c.ticketId) + " · " + plain(g))));
    const candidates = data.candidatesByNode.get(id) ?? [];
    if (!questions.length && !gaps.size && !candidates.length) continue;
    lines.push("### Конфлікти та питання");
    for (const gap of gaps) lines.push("**Прогалина ADO** · " + gap);
    for (const candidate of candidates) {
      const related = upstream.filter(q => q.rule === candidate.claimId);
      lines.push("**Можлива прив’язка** · " + ticketLink(file, candidate.ticketId) + " · " + plain(candidate.claimId) +
        " · " + related.map(q => link(file, report, q.question, q.id)).join(" · "));
    }
    for (const q of questions) {
      lines.push(anchor("question-" + q.id), "**" + issueKind[q.kind] + "** · " + plain(q.question),
        q.rule === id ? "" : link(file, file, q.rule, "rule-" + q.rule),
        q.alternatives.length ? "Варіанти · " + q.alternatives.map(plain).join(" / ") : "", citations(q));
    }
  }
  return document(file, s.top.title, lines);
}
