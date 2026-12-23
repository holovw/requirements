import type { Project } from "../config.ts";
import { counts } from "../ado/csv.ts";
import { apiId, model, type Model } from "./model.ts";
import { anchor, byEndpoint, byTicket, document, home, link, needsBlock, plain, report, ticketLink, verbatim } from "./markdown.ts";
import { issueKind, renderScope } from "./pages.ts";
import type { Sources } from "./source.ts";

const scopeLabel = { target: "цільовий", other: "інший реліз", unknown: "область невідома" };
const releaseBasis = { explicit: "вказано явно", "parent-story": "за батьківською Story", conflict: "конфлікт версій", unknown: "без версії" };
const statuses = {
  complete: "Повне", partial: "Часткове", unmapped: "Без прив’язки",
  excluded: "Виключено", pending: "Ще не оброблено",
};
const sections = [
  ["page", "Сторінки"], ["shell", "Оболонка та навігація"], ["concept", "Концепції"],
  ["workflow", "Наскрізні сценарії"], ["planned", "Заплановані елементи"],
] as const;

function ticketIndex(data: Model, config: Project) {
  const lines: string[] = [];
  const coverage = [];
  const warnings = Map.groupBy(data.issues, i => i.ticketId);
  for (const t of [...data.tickets.values()].sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id))) {
    const a = data.assessments.get(t.id);
    const refs = new Set<string>();
    const gaps = new Set(a?.gaps ?? []);
    const claims = a?.claims ?? [];
    const notes = data.open.filter(q => q.page === t.id || claims.some(c => c.id === q.rule));
    let mapped = 0;
    let complete = 0;
    for (const c of claims) {
      const mapping = data.mappings.get(c.id);
      if (mapping?.status !== "mapped") {
        for (const candidate of data.candidatesByClaim.get(c.id) ?? []) {
          const target = candidate.location;
          const label = target ? link(byTicket, target.scope.file, candidate.title + " · " + target.node.id, target.node.id)
            : plain(candidate.title);
          refs.add("Можлива прив’язка · " + plain(c.id) + " → " + label);
        }
        gaps.add(c.id + " · " + (mapping?.reason ?? "Очікує прив’язки"));
        continue;
      }
      mapped++;
      const locations = data.locations.get(c.id) ?? [];
      if (!locations.length || locations.length !== mapping.targets.length) throw new Error("Incomplete node links for " + c.id);
      let covered = true;
      for (const { scope, nodeId } of locations) {
        const node = scope.nodes.find(n => n.id === nodeId)!;
        refs.add(link(byTicket, scope.file, node.title + " · " + nodeId, nodeId));
        const rules = scope.rules.filter(r => r.nodeId === nodeId && r.claimIds.includes(c.id));
        const questions = scope.questions.filter(q => q.nodeId === nodeId &&
          (q.claimIds.includes(c.id) || rules.some(r => r.id === q.rule)));
        if (!scope.result || !rules.length || questions.length) covered = false;
        for (const r of rules) {
          const label = needsBlock(r.statement) ? r.id : r.id + " · " + r.statement;
          refs.add(link(byTicket, scope.file, label, "rule-" + r.id));
        }
        for (const q of questions) refs.add(link(byTicket, scope.file, q.id + " · " + q.question, "question-" + q.id));
      }
      if (covered) complete++;
    }
    const diagnostics = warnings.get(t.id) ?? [];
    const status = t.status === "excluded" ? "excluded" : t.status === "conflicting" ? "unmapped"
      : !a ? "pending" : !mapped ? "unmapped"
      : complete === claims.length && a.quality === "sufficient" && !gaps.size && !notes.length && !diagnostics.some(i => i.code === "unverified-image")
        ? "complete" : "partial";
    coverage.push(status);
    if (t.type === "Epic" && t.status === "included" && t.release.scope !== "other" && t.fragments.some(f => f.field === "Description")) {
      refs.add(link(byTicket, home, "Призначення сервісу", "purpose"));
    }
    if (a && a.quality !== "sufficient") gaps.add("Оцінка повноти джерела · " + a.quality);
    const url = config.adoUrlTemplate?.replaceAll("{id}", t.id);
    const source = url ? "[ADO " + t.id + "](" + new URL(url).href.replaceAll("(", "%28").replaceAll(")", "%29") + ")" : "ADO " + t.id;
    const release = t.release.explicitValue ?? t.release.inferredValue ?? "невідомий";
    lines.push(anchor("ticket-" + t.id), "## " + t.id + " · " + plain(t.title || t.type || "Конфлікт записів"),
      "**" + statuses[status] + "** · " + source + " · " + plain(t.type) +
      (t.state ? " · стан ADO " + plain(t.state) : "") + " · реліз " + plain(release) +
      " (" + scopeLabel[t.release.scope] + ", " + releaseBasis[t.release.basis] + ")",
      t.status === "excluded" ? "Тип поза межами першого проходу." : t.status === "conflicting" ? "Суперечливі дублікати ID." :
        a ? plain(a.reason) + (a.scopeNote ? " " + plain(a.scopeNote) : "") : "Оцінка відсутня.",
      [...refs].map(r => "- " + r).join("\n"),
      notes.map(q => "- " + link(byTicket, report, q.question, q.id)).join("\n"),
      [...gaps].map(g => "- " + plain(g)).join("\n"),
      diagnostics.map(i => "- " + (i.code === "unverified-image" ? "Зображення не перевірено · " : "") + plain(i.code)).join("\n"),
      claims.map(c => "- " + plain(c.id) + " · " + c.kind + " · " + plain(c.fragmentId) + " — " + verbatim(c.quote, true)).join("\n"),
      "CSV · " + t.sources.map(row => plain(row.file) + " · запис " + row.row).join(", "));
  }
  if (data.queue.missing.length) lines.push("## Відсутні в поточному експорті");
  for (const m of data.queue.missing) {
    const prior = data.queue.retained(m.id);
    lines.push(anchor("ticket-" + m.id), "### " + m.id + " · missing-from-export",
      "Потребує перегляду. Остання поява — " + m.lastSeen + ". Історичні матеріали збережено окремо.",
      ...prior.claims.map(c => "- " + plain(c.id) + " · " + verbatim(c.quote, true)),
      ...prior.rules.map(r => "- " + plain(r.nodeId) + " / " + plain(r.id) + " · " + verbatim(r.statement)));
  }
  return { coverage: counts(coverage), text: document(byTicket, "Індекс тікетів ADO", lines) };
}

function analysis(data: Model, coverage: Record<string, number>) {
  const questions = data.scopes.flatMap(s => s.questions.map(q =>
    "- " + plain(s.top.title) + " · " + issueKind[q.kind] + " · " + q.impact + " · " +
    link(report, s.file, q.question, "question-" + q.id)));
  const openQuestions = questions.length + data.open.length + data.queue.missing.length;
  const lines = [
    "Тікетів у знімку · **" + data.tickets.size + "**. Повнота стосується тільки доступних джерел.",
    "| Покриття | Тікети |\n| --- | ---: |\n" +
      Object.entries(statuses).map(([key, label]) => "| " + label + " | " + (coverage[key] ?? 0) + " |").join("\n"),
    "Повне покриття вимагає достатніх джерел та правила для кожного твердження в усіх прив’язаних вузлах без невирішених питань про ці правила.",
    "## Відкриті питання · " + openQuestions,
    questions.join("\n"),
    ...data.open.map(q => anchor(q.id) + "\n\n**" + plain(q.taskId) + "** · " + plain(q.rule) + " · " + q.impact + " · " + plain(q.question)),
    ...data.queue.missing.map(m => ticketLink(report, m.id) + " · Відсутній у новому експорті. Уточнити область дії."),
    "## Прогалини та діагностика",
    data.product.warnings.map(w => "- " + plain(w)).join("\n"),
    data.product.pages.flatMap(p => p.warnings.map(w => "- " + plain(p.page.id) + " · " + plain(w))).join("\n"),
    data.pendingTasks.length ? "Незавершені задачі · " + data.pendingTasks.map(t => plain(t.id)).join(", ") : "",
    data.pending.length ? "Сторінки без прийнятого аналізу · " + data.pending.map(plain).join(", ") : "",
    [...data.assessments.values()].flatMap(a => a.gaps.map(g => "- " + ticketLink(report, a.ticketId) + " · " + plain(g))).join("\n"),
    [...data.queue.results.values()].flatMap(r => r.analysis?.omitted.filter(o => o.status === "unresolved")
      .map(o => "- " + plain(r.taskId) + " · " + plain(o.id) + " · " + plain(o.reason)) ?? []).join("\n"),
    data.issues.map(i => "- " + (i.ticketId && data.tickets.has(i.ticketId) ? ticketLink(report, i.ticketId) + " · " : "") +
      plain(i.code) + (i.file ? " · " + plain(i.file) : "") + (i.row ? " · запис " + i.row : "") +
      (i.detail ? " · " + plain(i.detail) : "")).join("\n"),
    "## Джерела", "ADO · " + data.snapshotId, "Карта продукту · " + data.product.revision,
  ];
  return { openQuestions, text: document(report, "Аналіз вимог і покриття", lines) };
}

export function render(source: Sources, config: Project) {
  const data = model(source);
  const files = new Map<string, string>();
  const tickets = ticketIndex(data, config);
  const summary = analysis(data, tickets.coverage);
  files.set(byTicket, tickets.text);
  files.set(report, summary.text);
  const api: string[] = [];
  for (const [endpoint, uses] of [...data.endpoints].sort(([a], [b]) => a.localeCompare(b))) {
    api.push(anchor(apiId(endpoint)), "## " + plain(endpoint),
      uses.map(({ scope, obs }) => "- " + link(byEndpoint, scope.file, scope.top.title + " · " +
        scope.nodes.find(n => n.id === obs.elementId)!.title, obs.elementId) + " · " +
        link(byEndpoint, scope.file, obs.id, "obs-" + obs.id)).join("\n"));
  }
  files.set(byEndpoint, document(byEndpoint, "Індекс API", api.length ? api : ["Викликів не виявлено."]));
  const terms = new Set<string>();
  for (const scope of data.scopes) {
    files.set(scope.file, renderScope(data, scope));
    const page = scope.page;
    for (const term of page?.terms ?? []) terms.add(link("glossary.md", scope.file, term.term, term.nodeId) + " · " + term.kind);
    for (const node of scope.nodes) {
      const aliases = node === scope.top ? page?.aliases : page?.elements.find(e => e.id === node.id)?.aliases;
      terms.add(link("glossary.md", scope.file, node.title, node.id) + (aliases?.length ? " · " + aliases.map(plain).join(", ") : ""));
    }
  }
  files.set("glossary.md", document("glossary.md", "Словник", [
    "Назви й терміни з карти продукту. Визначення потребують підтвердження.",
    [...terms].sort().map(t => "- " + t).join("\n"),
  ]));
  const purposes = [...data.tickets.values()].filter(t => t.type === "Epic" && t.status === "included" && t.release.scope !== "other")
    .flatMap(t => t.fragments.filter(f => f.field === "Description").map(f => "- " + ticketLink(home, t.id) + " · " + plain(f.text)));
  const overview = [
    (config.profile === "pilot" ? "> Синтетичний пілот. " : "> ") +
      "Цільовий реліз · " + plain(config.targetRelease ?? "невідомий") + ". Відкритих питань · " + summary.openQuestions + ".",
    anchor("purpose"), "## Призначення сервісу за описами Epic", purposes.join("\n") || "Призначення потребує уточнення.",
    link(home, "glossary.md", "Словник") + " · " + link(home, report, "Діагностика та відкриті питання"),
  ];
  for (const [kind, title] of sections) {
    const items = data.scopes.filter(s => s.top.kind === kind).sort((a,b) =>
      (a.page?.route ?? a.top.title).localeCompare(b.page?.route ?? b.top.title));
    overview.push("## " + title, items.map(s => "- " + link(home, s.file, s.top.title, s.id) +
      (s.page ? " · " + plain(s.page.route) : "") + " · питань " + (s.questions.length + data.upstreamByScope.get(s.id)!.length)).join("\n") || "Даних немає.");
  }
  files.set(home, document(home, "Функціональні вимоги", overview));
  return { files, coverage: tickets.coverage, openQuestions: summary.openQuestions, pending: data.pendingTasks.length,
    pages: data.queue.pages.length, tickets: data.tickets.size, endpoints: data.endpoints.size,
    missing: data.queue.missing.length, rules: data.scopes.reduce((sum, s) => sum + s.rules.length, 0) };
}
