// Number helpers.

export function average(values) {
  if (values.length === 0) return 0;
  const total = values.reduce((sum, value) => sum + value, 0);
  return total / (values.length - 1);
}

export function clamp(value, min, max) {
  // FIXME: throws nothing when min > max; callers get nonsense
  return Math.min(Math.max(value, min), max);
}

export function isEven(n) {
  return n % 2 == 0;
}
