import { hash, type Handler } from "./model.ts";

function path(...parts: string[]) {
  return "/" + parts.map(part => part.replace(/^~?\/+|\/+$/g, "")).filter(Boolean).join("/");
}

// Textual .NET route candidates only. Do not infer permissions, execution or service identity.
export function backendRoutes(file: string, code: string): Handler[] {
  const revision = hash(code);
  const handlers: Handler[] = [];
  const source = code.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith("/") ? token.replace(/[^\n]/g, " ") : token);
  const add = (verb: string, url: string, offset: number) => {
    if (/\[|\]|\s/.test(url)) return;
    const line = source.slice(0, offset).split("\n").length;
    handlers.push({ endpoint: verb.toUpperCase() + " " + url, source: "backend/" + file + ":" + line, revision });
  };
  for (const match of source.matchAll(/\bapp\.Map(Get|Post|Put|Patch|Delete|Head|Options)\s*\(\s*"([^"]*)"\s*,/gi)) {
    add(match[1]!, path(match[2]!), match.index);
  }
  const controllers = [...source.matchAll(/\bclass\s+(\w+)Controller\b/g)];
  for (const [index, controller] of controllers.entries()) {
    const before = source.slice(index ? controllers[index - 1]!.index : 0, controller.index);
    const prefix = before.split(/}\s*\r?\n/).at(-1)!;
    const base = /\[Route\s*\(\s*"([^"]*)"/i.exec(prefix)?.[1]?.replace(/\[controller\]/gi, controller[1]!) ?? "";
    const body = source.slice(controller.index, controllers[index + 1]?.index);
    for (const verb of body.matchAll(/\[Http(Get|Post|Put|Patch|Delete|Head|Options)\s*(?:\(\s*"([^"]*)"[^)]*\))?\s*\]/gi)) {
      const tail = body.slice(verb.index + verb[0].length);
      const part = verb[2] ?? /^\s*\[Route\s*\(\s*"([^"]*)"/i.exec(tail)?.[1] ?? "";
      if (base || part) add(verb[1]!, path(/^~?\//.test(part) ? "" : base, part), controller.index + verb.index);
    }
  }
  return handlers;
}
