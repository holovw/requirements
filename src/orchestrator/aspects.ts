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
  switch (type.toLowerCase().replace(/[ _-]/g, "")) {
    case "page": case "shell":
      return ["access", "loading", "failure", "recovery"];
    case "table": case "grid": case "gridcomponent":
      return ["loading", "empty", "no-matches", "failure", "recovery"];
    case "column": case "columndirective": case "th":
      return ["value", "zero", "null", "empty-string"];
    case "dialog": case "modal": case "form":
      return ["visibility", "access", "action", "validation", "failure", "recovery"];
    case "filepicker": case "fileupload": case "upload":
      return ["visibility", "access", "enabled", "validation", "action", "loading", "failure", "recovery"];
    case "button": case "a": case "link": case "menu": case "tabs": case "pagination":
      return ["visibility", "access", "enabled", "action"];
    case "input": case "select": case "textarea":
    case "checkbox": case "radio": case "switch": case "datepicker":
    case "dropdown": case "autocomplete": case "filter":
      return ["visibility", "access", "enabled", "defaults", "validation", "action"];
    default:
      return ["visibility", "access"];
  }
}
