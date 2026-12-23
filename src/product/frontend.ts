import ts from "typescript";
import { posix } from "node:path";
import { hash, pageSchema, routeKey, stableId, type Handler, type Page } from "./model.ts";

export function nextRoute(file: string) {
  const match = /^(?:src\/)?(app|pages)\/(.+)\.[jt]sx?$/.exec(file);
  if (!match) return;
  const segments = match[2]!.split("/");
  const last = segments.at(-1)!;
  let shell = false;
  if (match[1] === "app") {
    if (!["layout", "page"].includes(last) || segments.some(s => s.startsWith("_"))) return;
    shell = segments.pop() === "layout";
  } else {
    if (segments[0] === "api" || ["_document", "_error"].includes(last)) return;
    shell = last === "_app";
    if (last === "index" || shell) segments.pop();
  }
  return {
    kind: shell ? "shell" : "page",
    route: "/" + segments.filter(s => !/^\(.+\)$|^@/.test(s)).join("/"),
  };
}

function literal(expr?: ts.Expression) {
  return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined;
}

function request(call: ts.CallExpression) {
  const callee = call.expression.getText();
  const method = /(?:^|\.)(?:\w*(?:axios|api|client|http)\w*)\.(get|post|put|patch|delete|head|options)$/i.exec(callee);
  if (!method && callee !== "fetch") return;
  const [url, options] = call.arguments;
  let verb = method?.[1]?.toUpperCase() ?? "GET";
  if (!method && options) {
    if (!ts.isObjectLiteralExpression(options)) return null;
    for (const prop of options.properties) {
      if (ts.isSpreadAssignment(prop)) return null;
      if (prop.name?.getText().replace(/['"]/g, "") === "method") {
        verb = ts.isPropertyAssignment(prop) ? literal(prop.initializer)?.toUpperCase() ?? "" : "";
      }
    }
  }
  let path = literal(url);
  if (url && ts.isTemplateExpression(url)) {
    path = url.head.text + url.templateSpans.map(s => "{param}" + s.literal.text).join("");
  }
  if (!path || !/^\/(?!\/)\S*$/.test(path) || !/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(verb)) return null;
  return verb + " " + path.split(/[?#]/)[0];
}

function resolveImport(file: string, specifier: string, files: Map<string, string>) {
  const bases = specifier.startsWith(".") ? [posix.join(posix.dirname(file), specifier)]
    : specifier.startsWith("@/") ? ["src/" + specifier.slice(2), specifier.slice(2)] : [];
  for (const base of bases) {
    if (files.has(base)) return base;
    for (const ext of ["ts", "tsx", "js", "jsx"]) {
      for (const name of [base + "." + ext, base + "/index." + ext]) if (files.has(name)) return name;
    }
  }
}

type Control = { key: string; parent?: string | undefined; title: string; type: string; aliases: string[]; source: string; href?: string | undefined };
function inspect(file: string, code: string, files: Map<string, string>) {
  const ast = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const imports = new Map<string, string>();
  const links = new Set<string>();
  const warnings = new Set<string>();
  const controls: Control[] = [];
  const calls: { endpoint: string; source: string; parent?: string | undefined }[] = [];
  const occurrences = new Map<string, number>();
  const source = (node: ts.Node) => "frontend/" + file + ":" + (ast.getLineAndCharacterOfPosition(node.getStart()).line + 1);
  for (const item of ast.statements) {
    if (!ts.isImportDeclaration(item) && !ts.isExportDeclaration(item)) continue;
    const spec = literal(item.moduleSpecifier);
    if (!spec || (!spec.startsWith(".") && !spec.startsWith("@/"))) continue;
    if (ts.isImportDeclaration(item) && item.importClause?.isTypeOnly) continue;
    const target = resolveImport(file, spec, files);
    if (!target) {
      if (!/\.(css|scss|svg|png|json)$/.test(spec)) warnings.add("Unresolved import at " + source(item));
      continue;
    }
    links.add(target);
    if (!ts.isImportDeclaration(item)) continue;
    const clause = item.importClause;
    if (clause?.name) imports.set(clause.name.text, target);
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const entry of clause.namedBindings.elements) imports.set(entry.name.text, target);
    }
  }
  function walk(node: ts.Node, parent?: string) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement : node;
      const type = tag.tagName.getText();
      const attrs = new Map<string, string>();
      for (const attribute of tag.attributes.properties) {
        if (!ts.isJsxAttribute(attribute) || !attribute.initializer) continue;
        const init = attribute.initializer;
        const value = ts.isStringLiteral(init) ? init.text : ts.isJsxExpression(init) ? literal(init.expression) : undefined;
        if (value?.trim()) attrs.set(attribute.name.getText(), value.trim());
      }
      if (/^[A-Z]|^(?:button|input|a|form|select|textarea|table|th|dialog|nav|header|footer|aside|option|details)$/.test(type)
          || attrs.has("role")) {
        const label = ts.isJsxElement(node) ? node.children.filter(ts.isJsxText).map(c => c.text.trim()).join(" ").trim() : "";
        const identity = attrs.get("id") ?? attrs.get("data-testid") ?? attrs.get("field") ?? attrs.get("name");
        const title = attrs.get("aria-label") ?? attrs.get("headerText") ?? attrs.get("title") ?? (label || identity || type);
        const base = JSON.stringify([file, parent, type, identity]);
        const count = occurrences.get(base) ?? 0;
        occurrences.set(base, count + 1);
        const key = stableId("jsx", base, String(count));
        const href = attrs.get("href")?.split(/[?#]/)[0];
        controls.push({ key, parent, type, title, source: source(tag),
          aliases: [...new Set([/^[A-Z]/.test(type) ? type : undefined, identity].filter((v): v is string => !!v && v !== title))],
          href: href && /^\/(?!\/)\S*$/.test(href) ? href : undefined });
        parent = key;
      }
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        warnings.add("Check dynamic import at " + source(node));
      }
      const endpoint = request(node);
      if (endpoint) calls.push({ endpoint, source: source(node), parent });
      if (endpoint === null) warnings.add("Unresolved request at " + source(node));
    }
    node.forEachChild(child => walk(child, parent));
  }
  walk(ast);
  return { controls, calls, imports, links, warnings, revision: hash(code) };
}

export function frontendPages(files: Map<string, string>, handlers: Handler[]) {
  const cache = new Map<string, ReturnType<typeof inspect>>();
  const pages: Page[] = [];
  for (const entry of files.keys()) {
    const route = nextRoute(entry);
    if (!route) continue;
    const pageId = stableId(route.kind === "shell" ? "S" : "P", entry);
    const sources: string[] = [];
    const revisions: string[] = [];
    const warnings = new Set<string>();
    const seen = new Set<string>();
    const elements: Page["elements"] = [];
    const observations: Page["observations"] = [];
    const callsByTarget = new Map<string, number>();
    function visit(file: string, container: string) {
      if (seen.has(file)) return;
      seen.add(file);
      const info = cache.get(file) ?? inspect(file, files.get(file)!, files);
      cache.set(file, info);
      sources.push("frontend/" + file);
      revisions.push(file, info.revision);
      info.warnings.forEach(message => warnings.add(message));
      const node = (key?: string) => key ? stableId("E", pageId, key) : container;
      const owners = new Map<string, string[]>();
      for (const { key, parent, ...props } of info.controls) {
        const id = node(key);
        elements.push({ id, pageId, parentId: node(parent), ...props });
        const target = info.imports.get(props.type);
        if (target) owners.set(target, [...(owners.get(target) ?? []), id]);
      }
      for (const { endpoint, source, parent } of info.calls) {
        const elementId = node(parent);
        const key = JSON.stringify([file, endpoint, elementId]);
        const occurrence = callsByTarget.get(key) ?? 0;
        callsByTarget.set(key, occurrence + 1);
        observations.push({
          id: stableId("O", key, String(occurrence)),
          elementId, source, endpoint, evidence: "static-candidate",
          behavior: "Possible HTTP call " + endpoint,
        });
      }
      for (const link of info.links) {
        const instances = owners.get(link);
        if (instances && instances.length > 1) warnings.add("Shared component, check placement: frontend/" + link);
        visit(link, instances?.length === 1 ? instances[0]! : container);
      }
    }
    visit(entry, pageId);
    const endpoints = new Set(observations.map(o => routeKey(o.endpoint!)));
    const matches = handlers.filter(h => endpoints.has(routeKey(h.endpoint)));
    for (const match of matches) {
      sources.push(match.source.split(":")[0]!);
      revisions.push(match.source, match.revision);
    }
    const title = route.kind === "shell" ? "Layout " + route.route : route.route.split("/").at(-1) || "Home";
    pages.push(pageSchema.parse({
      synthetic: false, revision: hash(JSON.stringify(revisions)),
      page: { id: pageId, ...route, title, source: "frontend/" + entry },
      elements, observations, sources: [...new Set(sources)], warnings: [...warnings],
    }));
  }
  return pages;
}
