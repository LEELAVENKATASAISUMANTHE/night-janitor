// String helpers.

export function isBlank(value) {
  return value == null || value.trim() === "";
}

export function slugify(text) {
  var lower = text.toLowerCase();
  return lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function truncate(text, max) {
  let suffix = "…";
  // TODO: support a custom suffix argument
  return text.length > max ? text.slice(0, max) + suffix : text;
}
