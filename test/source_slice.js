'use strict';
/**
 * Slice a single function (or a single-line const) out of the bundle sources.
 *
 * The extension ships a handful of 1–2 MB hand-written scripts that are not
 * modules, and the interesting helpers have no exports.  Several tests already
 * take this approach (`test/douyin_options.test.js`); these helpers keep the
 * marker handling in one place so a new test only names the function.
 */

/** Return the source of `function name(...) { ... }` / `async function name`. */
function functionSlice(source, name) {
  const pattern = new RegExp('(?:^|\\n)([ \\t]*)(?:async\\s+)?function\\s+' + name + '\\s*\\(');
  const match = pattern.exec(source);
  if (!match) throw new Error('function not found: ' + name);
  const start = match.index + (match[0].charAt(0) === '\n' ? 1 : 0);
  const endMarker = '\n' + match[1] + '}';
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error('unterminated function: ' + name);
  return source.slice(start, end + endMarker.length);
}

/** Return the source of a single-line `const name = ...;` declaration. */
function constSlice(source, name) {
  const pattern = new RegExp('(?:^|\\n)[ \\t]*const\\s+' + name + '\\s*=');
  const match = pattern.exec(source);
  if (!match) throw new Error('const not found: ' + name);
  const start = match.index + (match[0].charAt(0) === '\n' ? 1 : 0);
  const end = source.indexOf('\n', start);
  return source.slice(start, end < 0 ? source.length : end);
}

/** Return a multi-line `const name = { ... };` object declaration. */
function constBlockSlice(source, name) {
  const pattern = new RegExp('(?:^|\\n)([ \\t]*)const\\s+' + name + '\\s*=\\s*\\{');
  const match = pattern.exec(source);
  if (!match) throw new Error('const block not found: ' + name);
  const start = match.index + (match[0].charAt(0) === '\n' ? 1 : 0);
  const endMarker = '\n' + match[1] + '};';
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error('unterminated const block: ' + name);
  return source.slice(start, end + endMarker.length);
}

/** Join several function slices into one script body. */
function scriptOf(source, names) {
  return names.map(name => functionSlice(source, name)).join('\n');
}

module.exports = { functionSlice, constSlice, constBlockSlice, scriptOf };
