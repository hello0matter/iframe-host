"use strict";

// JSON path helpers used by request/response value rules.
// Supported forms:
//   data.token
//   data.items[0].pay_amount
//   data.items[*].pay_amount   (script runs once per element)
//   data.items[].pay_amount    (same as [*])
//   $.data.items[*].pay_amount (leading $ is optional)

function splitJsonPath(value) {
  return String(value == null ? "" : value)
    .trim()
    .replace(/^\$\.?/, "")
    .replace(/\[(\d+|\*)?\]/g, (match, token) => "." + (token === undefined ? "*" : token))
    .split(".")
    .filter(part => part !== "");
}

function isWildcardPath(value) {
  return splitJsonPath(value).includes("*");
}

function getJsonPath(root, value) {
  let current = root;
  for (const part of splitJsonPath(value)) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

function setJsonPath(root, value, replacement) {
  const parts = splitJsonPath(value);
  if (!parts.length) return false;
  let current = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (part === "*") return false;
    const next = parts[i + 1];
    if (current[part] === null || typeof current[part] !== "object") {
      current[part] = /^\d+$/.test(next) ? [] : {};
    }
    current = current[part];
  }
  const last = parts[parts.length - 1];
  if (last === "*") return false;
  current[last] = replacement;
  return true;
}

function resolveJsonTargets(root, value) {
  const parts = splitJsonPath(value);
  if (!parts.length) return [];
  let nodes = [{ parent: null, key: null, value: root }];
  for (const part of parts) {
    const next = [];
    for (const node of nodes) {
      const current = node.value;
      if (current === null || typeof current !== "object") continue;
      if (part === "*") {
        const keys = Array.isArray(current) ? current.map((_, index) => index) : Object.keys(current);
        for (const key of keys) next.push({ parent: current, key, value: current[key] });
      } else if (Object.prototype.hasOwnProperty.call(current, part)) {
        next.push({ parent: current, key: part, value: current[part] });
      }
    }
    nodes = next;
    if (!nodes.length) return [];
  }
  return nodes;
}

function applyJsonPath(root, value, transform) {
  const targets = resolveJsonTargets(root, value);
  if (!targets.length) return 0;
  let applied = 0;
  for (const target of targets) {
    const replacement = transform(target.value);
    if (replacement === undefined) continue;
    target.parent[target.key] = replacement;
    applied += 1;
  }
  return applied;
}

module.exports = { splitJsonPath, isWildcardPath, getJsonPath, setJsonPath, resolveJsonTargets, applyJsonPath };