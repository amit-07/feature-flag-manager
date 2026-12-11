import { Definition, Reference, SourceFile } from './types';

export interface LiteralPattern {
  expression: RegExp;
  nameGroup: number;
}

function lineAt(content: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (content.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

export function collectLiteralMatches(
  files: readonly SourceFile[],
  patterns: readonly LiteralPattern[],
): Reference[] {
  const matches: Reference[] = [];
  for (const source of files) {
    for (const pattern of patterns) {
      // Never share RegExp.lastIndex between files or adapter invocations.
      const expression = new RegExp(pattern.expression.source, pattern.expression.flags);
      let match: RegExpExecArray | null;
      while ((match = expression.exec(source.content)) !== null) {
        const flagName = match[pattern.nameGroup];
        if (flagName) {
          matches.push({ flagName, file: source.file, line: lineAt(source.content, match.index) });
        }
        if (match[0].length === 0) expression.lastIndex += 1;
      }
    }
  }
  return matches;
}

export function asDefinitions(references: readonly Reference[]): Definition[] {
  return references.map(({ flagName, file, line }) => ({ flagName, file, line }));
}

/**
 * For each offset of `text`, report its bracket depth ({, [, ( nesting) and
 * whether it lies inside a string literal or comment. Quotes and comments are
 * skipped so braces/commas inside values cannot unbalance map parsing.
 */
function structureMask(text: string): { depth: number[]; opaque: boolean[]; comments: boolean[] } {
  const depth: number[] = new Array(text.length);
  const opaque: boolean[] = new Array(text.length);
  const comments: boolean[] = new Array(text.length);
  let level = 0;
  let quote: string | undefined;
  let comment: 'line' | 'block' | undefined;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    depth[index] = level;
    opaque[index] = quote !== undefined || comment !== undefined;
    comments[index] = comment !== undefined;

    if (comment === 'line') {
      if (character === '\n') comment = undefined;
      continue;
    }
    if (comment === 'block') {
      if (character === '*' && text[index + 1] === '/') {
        opaque[index + 1] = true;
        comments[index + 1] = true;
        depth[index + 1] = level;
        index += 1;
        comment = undefined;
      }
      continue;
    }
    if (quote !== undefined) {
      if (character === '\\') {
        if (index + 1 < text.length) {
          depth[index + 1] = level;
          opaque[index + 1] = true;
          comments[index + 1] = false;
        }
        index += 1;
      } else if (character === quote) {
        quote = undefined;
      }
      continue;
    }
    if (character === '/' && text[index + 1] === '/') {
      comment = 'line';
      opaque[index] = true;
      comments[index] = true;
    } else if (character === '/' && text[index + 1] === '*') {
      comment = 'block';
      opaque[index] = true;
      comments[index] = true;
    } else if (character === '"' || character === "'" || character === '`') {
      quote = character;
      opaque[index] = true;
    } else if (character === '{' || character === '[' || character === '(') {
      level += 1;
    } else if (character === '}' || character === ']' || character === ')') {
      level -= 1;
      depth[index] = level;
    }
  }
  return { depth, opaque, comments };
}

/** True when an offset is not inside a quoted string or comment. */
export function isStructuralOffset(content: string, offset: number): boolean {
  return offset >= 0 && offset < content.length && !structureMask(content).opaque[offset];
}

export function findDelimitedBlock(
  content: string,
  start: number,
  opening: string,
  closing: string,
): { body: string; bodyOffset: number } | undefined {
  const { opaque } = structureMask(content);
  let openAt = content.indexOf(opening, start);
  while (openAt >= 0 && opaque[openAt]) {
    openAt = content.indexOf(opening, openAt + 1);
  }
  if (openAt < 0) return undefined;

  let depth = 0;
  for (let index = openAt; index < content.length; index += 1) {
    if (opaque[index]) continue;
    if (content[index] === opening) depth += 1;
    if (content[index] === closing) depth -= 1;
    if (depth === 0) {
      return {
        body: content.slice(openAt + 1, index),
        bodyOffset: openAt + 1,
      };
    }
  }
  return undefined;
}

/**
 * Keys of an object-literal/JSON map body, top level only. Nested metadata keys
 * (e.g. `{ 'flag': { owner: 'x' } }` -> only `flag`) are not flag names.
 */
export function topLevelMapKeys(
  body: string,
): { name: string; offset: number }[] {
  const keyPattern = /(?:^|[,\n])\s*['"]?([A-Za-z0-9_.-]+)['"]?\s*:/g;
  const { depth, opaque, comments } = structureMask(body);
  // Comments are valid property trivia. Mask them with equal-width whitespace
  // so inline comments cannot hide the following real key or donate fake keys.
  const searchableBody = body.split('').map((character, index) =>
    comments[index] && character !== '\n' ? ' ' : character).join('');
  const keys: { name: string; offset: number }[] = [];
  let match: RegExpExecArray | null;
  while ((match = keyPattern.exec(searchableBody)) !== null) {
    // The start-of-body alternative has no separator and is always top level.
    const hasSeparator = match[0][0] === ',' || match[0][0] === '\n';
    const separatorAt = match.index;
    if (hasSeparator && (opaque[separatorAt] || depth[separatorAt] !== 0)) continue;
    keys.push({ name: match[1], offset: match.index + match[0].indexOf(match[1]) });
  }
  return keys;
}

export function sourceLine(content: string, offset: number): number {
  return lineAt(content, offset);
}
