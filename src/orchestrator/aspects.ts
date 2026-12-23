// Labels are presentation metadata. Only an accepted rule or question can
// explain a check. A missing tag says nothing about actual UI behavior.
export const labels = {
  access: "Права доступу", visibility: "Видимість", enabled: "Доступність дії",
  action: "Дія та результат", defaults: "Початкове значення", validation: "Валідація",
  loading: "Завантаження", empty: "Немає даних", "no-matches": "Немає збігів",
  failure: "Помилка завантаження", recovery: "Відновлення",
  value: "Відображення значення", zero: "Нуль", null: "null", "empty-string": "Порожній рядок",
};

type Aspect = keyof typeof labels;
export const aspectNames = Object.keys(labels) as [Aspect, ...Aspect[]];

export function checksFor(type: string): Aspect[] {
  switch (type.toLowerCase()) {
    case "page": case "shell":
      return ["access", "loading", "failure", "recovery"];
    case "table": case "grid": case "gridcomponent":
      return ["loading", "empty", "no-matches", "failure", "recovery"];
    case "column": case "columndirective": case "th":
      return ["value", "zero", "null", "empty-string"];
    case "button": case "a": case "link":
      return ["visibility", "enabled", "action"];
    case "input": case "select": case "textarea":
      return ["visibility", "enabled", "defaults", "validation"];
    default:
      return [];
  }
}
