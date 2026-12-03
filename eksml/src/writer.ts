import { escapeUTF8 } from 'entities';
import type { TNode } from '#src/parser.ts';
import type { LossyValue } from '#src/converters/lossy.ts';
import type { LosslessEntry } from '#src/converters/lossless.ts';
import { fromLossy } from '#src/converters/fromLossy.ts';
import { fromLossless } from '#src/converters/fromLossless.ts';
import { HTML_VOID_ELEMENTS } from '#src/utilities/htmlConstants.ts';
// @generated:char-codes:begin
const BANG = 33; // !
const QUESTION = 63; // ?
// @generated:char-codes:end

/**
 * Characters forbidden in XML tag names and attribute names.
 * Covers structural delimiters (`<`, `>`, `=`), quote characters, and
 * whitespace that would break well-formedness if interpolated unchecked.
 */
const INVALID_NAME_CHARS = /[<>=\s"']/;

const XML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

/**
 * Build a function that replaces every character matched by `special` with
 * its entry in XML_ESCAPES. A string with no match is returned unchanged
 * after a single scan.
 */
function xmlEscaper(special: RegExp): (input: string) => string {
  return (input) => {
    special.lastIndex = 0;
    let match = special.exec(input);
    if (match === null) return input;

    let out = '';
    let last = 0;
    do {
      out += input.substring(last, match.index) + XML_ESCAPES[match[0]]!;
      last = match.index + 1;
    } while ((match = special.exec(input)) !== null);

    return out + input.substring(last);
  };
}

/**
 * Escape text content for XML. `&` and `<` must be escaped. `>` is escaped
 * too, so the text can never contain `]]>`.
 *
 * The `entities` package's `escapeText` is not used here because it follows
 * the HTML rules and writes U+00A0 as `&nbsp;`, which XML does not define.
 */
const escapeXmlText = xmlEscaper(/[&<>]/g);

/**
 * Escape an attribute value for XML. `&` and `<` are forbidden in attribute
 * values, and `"` is escaped so the value can always be double-quoted.
 * `>` is allowed but is escaped as well, as most XML serializers do.
 */
const escapeXmlAttribute = xmlEscaper(/[&<>"]/g);

/**
 * Bounded value-keyed cache of names already validated against
 * INVALID_NAME_CHARS. Set.has on an interned short string is roughly 2x
 * faster than re-running the regex. Only valid names are ever added, so a
 * cache hit is always safe; the size cap bounds memory for adversarial
 * inputs with unbounded distinct names.
 */
const VALID_NAMES = new Set<string>();
const VALID_NAMES_LIMIT = 8192;

/**
 * Bounded cache of tag names known to be BOTH valid and regular elements
 * (not starting with `?` or `!`). One Set.has on this cache replaces the
 * validation lookup plus the per-node charCodeAt classification branches
 * in the hot element path.
 */
const ELEMENT_TAGS = new Set<string>();

function validateTagName(tag: string): void {
  if (!VALID_NAMES.has(tag)) validateTagNameSlow(tag);
}

function validateTagNameSlow(tag: string): void {
  if (tag.length === 0) {
    throw new Error('Invalid tag name: tag name must not be empty');
  }
  // A leading `?` (PI) or `!` (DOCTYPE) is allowed; since `?` and `!` are
  // not in INVALID_NAME_CHARS, testing the full tag is equivalent to
  // testing the name with the marker stripped — no substring needed.
  if (INVALID_NAME_CHARS.test(tag)) {
    throw new Error(`Invalid tag name: "${tag}" contains forbidden characters`);
  }
  if (VALID_NAMES.size < VALID_NAMES_LIMIT) VALID_NAMES.add(tag);
}

function validateAttributeNames(attributes: Record<string, unknown>): void {
  const keys = Object.keys(attributes);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (VALID_NAMES.has(key)) continue;
    if (key.length === 0 || INVALID_NAME_CHARS.test(key)) {
      throw new Error(
        `Invalid attribute name: "${key}" contains forbidden characters`,
      );
    }
    if (VALID_NAMES.size < VALID_NAMES_LIMIT) VALID_NAMES.add(key);
  }
}

/**
 * Recursion depth at which the circular-reference WeakSet guard kicks in.
 * Below this depth, no WeakSet overhead is incurred — the natural call-stack
 * limit provides a safety net. Typical XML documents have depth < 10.
 */
const CIRCULAR_CHECK_DEPTH = 16;

/** Options for write. */
export interface WriterOptions {
  /**
   * Pretty-print with indentation. When enabled, each element is placed on
   * its own line with proper nesting indentation.
   *
   * - `true` uses two spaces as the indent.
   * - A string value is used as the indent directly (e.g. `"\t"`, `"    "`).
   *
   * Text-only elements are kept inline: `<name>Alice</name>`.
   * Mixed content (text interleaved with elements) is also kept inline to
   * avoid altering whitespace semantics.
   */
  pretty?: boolean | string;
  /**
   * Encode special characters in text content and attribute values.
   * In XML mode (default), `&`, `<`, `>` are encoded in text and `&`, `"`
   * in attributes. In HTML mode (`html: true`), the reserved characters
   * `&`, `<`, `>`, `"`, `'` are encoded as named entities and all other
   * characters are written as literal UTF-8.
   *
   * Defaults to `false` — text and attribute values are written verbatim.
   */
  entities?: boolean;
  /**
   * Enable HTML mode. When enabled:
   * - Void elements (`<br>`, `<img>`, `<hr>`, etc.) are written without
   *   a closing tag (e.g. `<br>` instead of `<br></br>`).
   * - When `entities` is also `true`, reserved characters are encoded as
   *   named entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`).
   */
  html?: boolean;
  /**
   * Tag names written without a closing tag.
   *
   * In HTML mode these are written as void elements (e.g. `<br>`) and any
   * children are dropped. Defaults to the standard HTML void elements
   * (`HTML_VOID_ELEMENTS`).
   *
   * In XML mode a listed tag with no children is written self-closed
   * (e.g. `<icon/>` instead of `<icon></icon>`). A listed tag that has
   * children is written normally, so no content is lost. There is no
   * default list in XML mode. This applies to compact and pretty output.
   */
  selfClosingTags?: string[];
  /**
   * Validate tag and attribute names against forbidden characters
   * (`<`, `>`, `=`, quotes, whitespace). Defaults to `true`.
   *
   * Set to `false` to skip name validation for maximum throughput when the
   * tree is trusted (e.g. serializing unmodified parser output). With
   * validation disabled, forbidden characters in names are written verbatim
   * and can produce malformed XML. Circular-reference protection remains
   * active regardless of this setting.
   */
  validate?: boolean;
}

/** Input types accepted by `write()`. */
export type WriterInput =
  | TNode
  | (TNode | string)[]
  | LossyValue
  | LossyValue[]
  | LosslessEntry[];

/**
 * Serialize a parsed DOM, lossy object, or lossless entry array back to XML.
 *
 * Input format is auto-detected:
 * - `TNode` or `(TNode | string)[]` — DOM tree, serialized directly
 * - `LossyValue` or `LossyValue[]` — converted to DOM via `fromLossy()` first
 * - `LosslessEntry[]` — converted to DOM via `fromLossless()` first
 *
 * @param input - The node(s), lossy object(s), or lossless entries to serialize
 * @param options - Formatting options
 * @returns XML string
 */
export function write(
  input: TNode | (TNode | string)[],
  options?: WriterOptions,
): string;
export function write(
  input: LossyValue | LossyValue[],
  options?: WriterOptions,
): string;
export function write(input: LosslessEntry[], options?: WriterOptions): string;
export function write(input: WriterInput, options?: WriterOptions): string;
export function write(input: WriterInput, options?: WriterOptions): string {
  if (!input) return '';

  const dom = toDom(input);

  // Fast path: no options — skip all option parsing, closure creation,
  // identity function allocation, and voidSet construction.
  if (!options) return compactWrite(dom);
  if (
    !options.pretty &&
    !options.entities &&
    !options.html &&
    !options.selfClosingTags?.length
  ) {
    return options.validate === false
      ? compactWriteUnvalidated(dom)
      : compactWrite(dom);
  }

  return fullWriter(dom, options);
}

// ---------------------------------------------------------------------------
// Fast path — compact output, no entities, no HTML mode
// ---------------------------------------------------------------------------

/**
 * Test whether a string is a simple keyword that can appear unquoted in a
 * DOCTYPE declaration (e.g. `html`, `PUBLIC`, `SYSTEM`).
 * Anything else (URIs, public identifiers) must be double-quoted.
 */
const SIMPLE_KEYWORD = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * Circular-reference guard shared by the module-level compact writer.
 * Only touched at depth >= CIRCULAR_CHECK_DEPTH. Saved and restored in
 * compactWrite so re-entrant calls (e.g. write() called from an attributes
 * getter) can't corrupt an in-progress traversal.
 */
let compactSeen: WeakSet<TNode> | null = null;

function compactWrite(input: TNode | (TNode | string)[]): string {
  const previousSeen = compactSeen;
  compactSeen = null;
  try {
    // Avoid allocating a wrapper array for the single-TNode case
    if (!Array.isArray(input)) {
      return compactWriteNode(input, 0);
    }
    let out = '';
    for (let i = 0; i < input.length; i++) {
      const node = input[i]!;
      if (typeof node === 'string') {
        out += node;
      } else {
        out += compactWriteNode(node, 0);
      }
    }
    return out;
  } finally {
    compactSeen = previousSeen;
  }
}

/**
 * Serialize one node and return its XML string. Module-level (no closure
 * allocation per write() call); accumulates into a local and returns it,
 * so parent frames concatenate child results.
 */
function compactWriteNode(node: TNode, depth: number): string {
  if (depth >= CIRCULAR_CHECK_DEPTH) {
    if (compactSeen === null) compactSeen = new WeakSet<TNode>();
    if (compactSeen.has(node)) {
      throw new Error('Circular reference detected in TNode tree');
    }
    compactSeen.add(node);
  }
  const tag = node.tagName;
  // One Set.has covers validation AND classification for the hot path.
  // Misses validate, then either take the special PI/declaration route or
  // join the cache as a known regular element.
  if (!ELEMENT_TAGS.has(tag)) {
    validateTagName(tag);
    const firstChar = tag.charCodeAt(0);
    if (firstChar === QUESTION || firstChar === BANG) {
      return compactWriteSpecial(node, firstChar);
    }
    if (ELEMENT_TAGS.size < VALID_NAMES_LIMIT) ELEMENT_TAGS.add(tag);
  }
  const attributes = node.attributes;
  let out: string;
  if (attributes === null) {
    const children = node.children;
    // Text-only leaf — emit the whole element in one concatenation
    if (children.length === 1 && typeof children[0] === 'string') {
      return '<' + tag + '>' + children[0] + '</' + tag + '>';
    }
    out = '<' + tag + '>';
  } else {
    out = '<' + tag;
    const keys = Object.keys(attributes);
    for (let j = 0; j < keys.length; j++) {
      const attributeName = keys[j]!;
      // Validate inline (single Object.keys pass). `out` is discarded on
      // throw — externally identical error behavior.
      if (!VALID_NAMES.has(attributeName)) {
        if (
          attributeName.length === 0 ||
          INVALID_NAME_CHARS.test(attributeName)
        ) {
          throw new Error(
            `Invalid attribute name: "${attributeName}" contains forbidden characters`,
          );
        }
        if (VALID_NAMES.size < VALID_NAMES_LIMIT) {
          VALID_NAMES.add(attributeName);
        }
      }
      const attributeValue = attributes[attributeName];
      if (attributeValue === null) {
        out += ' ' + attributeName;
      } else if (attributeValue.indexOf('"') === -1) {
        out += ' ' + attributeName + '="' + attributeValue + '"';
      } else if (attributeValue.indexOf("'") === -1) {
        out += ' ' + attributeName + "='" + attributeValue + "'";
      } else {
        // Value contains both quote types — escape single quotes
        out +=
          ' ' +
          attributeName +
          "='" +
          attributeValue.replace(/'/g, '&apos;') +
          "'";
      }
    }
    out += '>';
  }
  const children = node.children;
  // Single text child — most common leaf shape; skip the children loop
  if (children.length === 1 && typeof children[0] === 'string') {
    return out + children[0] + '</' + tag + '>';
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (typeof child === 'string') {
      out += child;
    } else {
      out += compactWriteNode(child, depth + 1);
    }
  }
  return out + '</' + tag + '>';
}

/**
 * Unvalidated variant of compactWrite — no name validation Set lookups at
 * all. Selected via `{ validate: false }`. Circular protection unchanged.
 */
function compactWriteUnvalidated(input: TNode | (TNode | string)[]): string {
  const previousSeen = compactSeen;
  compactSeen = null;
  try {
    if (!Array.isArray(input)) {
      return compactWriteNodeUnvalidated(input, 0);
    }
    let out = '';
    for (let i = 0; i < input.length; i++) {
      const node = input[i]!;
      if (typeof node === 'string') {
        out += node;
      } else {
        out += compactWriteNodeUnvalidated(node, 0);
      }
    }
    return out;
  } finally {
    compactSeen = previousSeen;
  }
}

function compactWriteNodeUnvalidated(node: TNode, depth: number): string {
  if (depth >= CIRCULAR_CHECK_DEPTH) {
    if (compactSeen === null) compactSeen = new WeakSet<TNode>();
    if (compactSeen.has(node)) {
      throw new Error('Circular reference detected in TNode tree');
    }
    compactSeen.add(node);
  }
  const tag = node.tagName;
  const firstChar = tag.charCodeAt(0);
  if (firstChar === QUESTION || firstChar === BANG) {
    return compactWriteSpecial(node, firstChar, false);
  }
  const attributes = node.attributes;
  let out: string;
  if (attributes === null) {
    const children = node.children;
    if (children.length === 1 && typeof children[0] === 'string') {
      return '<' + tag + '>' + children[0] + '</' + tag + '>';
    }
    out = '<' + tag + '>';
  } else {
    out = '<' + tag;
    const keys = Object.keys(attributes);
    for (let j = 0; j < keys.length; j++) {
      const attributeName = keys[j]!;
      const attributeValue = attributes[attributeName];
      if (attributeValue === null) {
        out += ' ' + attributeName;
      } else if (attributeValue.indexOf('"') === -1) {
        out += ' ' + attributeName + '="' + attributeValue + '"';
      } else if (attributeValue.indexOf("'") === -1) {
        out += ' ' + attributeName + "='" + attributeValue + "'";
      } else {
        out +=
          ' ' +
          attributeName +
          "='" +
          attributeValue.replace(/'/g, '&apos;') +
          "'";
      }
    }
    out += '>';
  }
  const children = node.children;
  if (children.length === 1 && typeof children[0] === 'string') {
    return out + children[0] + '</' + tag + '>';
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (typeof child === 'string') {
      out += child;
    } else {
      out += compactWriteNodeUnvalidated(child, depth + 1);
    }
  }
  return out + '</' + tag + '>';
}

/**
 * Cold path: processing instructions (`?...`) and declarations (`!...`).
 * Both emit attributes and return without children.
 */
function compactWriteSpecial(
  node: TNode,
  firstChar: number,
  validate = true,
): string {
  const tag = node.tagName;
  const attributes = node.attributes;
  const isDeclaration = firstChar === BANG;
  if (attributes === null) {
    return firstChar === QUESTION ? '<' + tag + '?>' : '<' + tag + '>';
  }
  let out = '<' + tag;
  const keys = Object.keys(attributes);
  for (let j = 0; j < keys.length; j++) {
    const attributeName = keys[j]!;
    // Declarations (!DOCTYPE etc.) use quoted identifiers, not XML
    // attribute names — skip name validation for them (matches baseline).
    if (validate && !isDeclaration && !VALID_NAMES.has(attributeName)) {
      if (
        attributeName.length === 0 ||
        INVALID_NAME_CHARS.test(attributeName)
      ) {
        throw new Error(
          `Invalid attribute name: "${attributeName}" contains forbidden characters`,
        );
      }
      if (VALID_NAMES.size < VALID_NAMES_LIMIT) {
        VALID_NAMES.add(attributeName);
      }
    }
    const attributeValue = attributes[attributeName];
    if (attributeValue === null) {
      if (isDeclaration && !SIMPLE_KEYWORD.test(attributeName)) {
        out += ' "' + attributeName + '"';
      } else {
        out += ' ' + attributeName;
      }
    } else if (attributeValue.indexOf('"') === -1) {
      out += ' ' + attributeName + '="' + attributeValue + '"';
    } else if (attributeValue.indexOf("'") === -1) {
      out += ' ' + attributeName + "='" + attributeValue + "'";
    } else {
      // Value contains both quote types — escape single quotes
      out +=
        ' ' +
        attributeName +
        "='" +
        attributeValue.replace(/'/g, '&apos;') +
        "'";
    }
  }
  return firstChar === QUESTION ? out + '?>' : out + '>';
}

// ---------------------------------------------------------------------------
// Full-featured path — entities, HTML mode, and/or pretty printing
// ---------------------------------------------------------------------------

function fullWriter(
  input: TNode | (TNode | string)[],
  options: WriterOptions,
): string {
  const indent = !options.pretty
    ? ''
    : typeof options.pretty === 'string'
      ? options.pretty
      : '  ';

  // Entity encoding functions — identity when disabled
  const encodeEntities = !!options.entities;
  const htmlMode = !!options.html;
  const doValidate = options.validate !== false;
  const encodeRawText: (input: string) => string = encodeEntities
    ? htmlMode
      ? escapeUTF8
      : escapeXmlText
    : (input) => input;
  /** Encode text content, but pass comments through verbatim. */
  const encodeTextContent = (input: string): string =>
    input.startsWith('<!--') ? input : encodeRawText(input);
  const encodeAttributeValue: (input: string) => string = encodeEntities
    ? htmlMode
      ? escapeUTF8
      : escapeXmlAttribute
    : (input) => input;

  // HTML void elements — self-close without </tag> in html mode
  const voidSet: Set<string> | null = htmlMode
    ? new Set(options.selfClosingTags ?? HTML_VOID_ELEMENTS)
    : null;

  // XML mode: listed tags with no children are written as <tag/>.
  const selfClosingSet: Set<string> | null =
    !htmlMode && options.selfClosingTags?.length
      ? new Set(options.selfClosingTags)
      : null;

  // Compact path with entities/html support
  if (!indent) {
    let out = '';
    let seen: WeakSet<TNode> | null = null;

    function writeChildren(nodes: (TNode | string)[], depth: number): void {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i]!;
        if (typeof node === 'string') {
          out += encodeTextContent(node);
        } else {
          writeNode(node, depth);
        }
      }
    }

    function writeNode(node: TNode, depth: number): void {
      if (depth >= CIRCULAR_CHECK_DEPTH) {
        if (seen === null) seen = new WeakSet<TNode>();
        if (seen.has(node)) {
          throw new Error('Circular reference detected in TNode tree');
        }
        seen.add(node);
      }
      const tag = node.tagName;
      if (doValidate) validateTagName(tag);
      const attributes = node.attributes;
      const firstChar = tag.charCodeAt(0);
      // Skip attribute name validation for declarations (!DOCTYPE etc.)
      // where keys are quoted identifiers, not XML attribute names
      if (doValidate && attributes !== null && firstChar !== BANG) {
        validateAttributeNames(attributes);
      }
      if (attributes === null) {
        if (firstChar === QUESTION) {
          out += '<' + tag + '?>';
          return;
        }
        // Declaration tags (e.g. !DOCTYPE) — void in all modes
        if (firstChar === BANG) {
          out += '<' + tag + '>';
          return;
        }
        // HTML void elements self-close without a closing tag
        if (voidSet !== null && voidSet.has(tag)) {
          out += '<' + tag + '>';
          return;
        }
        if (
          selfClosingSet !== null &&
          node.children.length === 0 &&
          selfClosingSet.has(tag)
        ) {
          out += '<' + tag + '/>';
          return;
        }
        out += '<' + tag + '>';
      } else {
        out += '<' + tag;
        const isDeclaration = firstChar === BANG;
        const keys = Object.keys(attributes);
        for (let j = 0; j < keys.length; j++) {
          const attributeName = keys[j]!;
          const attributeValue = attributes[attributeName];
          if (attributeValue === null) {
            if (isDeclaration && !SIMPLE_KEYWORD.test(attributeName)) {
              out += ' "' + attributeName + '"';
            } else {
              out += ' ' + attributeName;
            }
          } else {
            const encoded = encodeAttributeValue(attributeValue);
            if (encoded.indexOf('"') === -1) {
              out += ' ' + attributeName + '="' + encoded + '"';
              /* v8 ignore start — unreachable: attribute escaping encodes " to &quot; */
            } else if (encoded.indexOf("'") === -1) {
              out += ' ' + attributeName + "='" + encoded + "'";
            } else {
              // Value contains both quote types — escape single quotes
              out +=
                ' ' +
                attributeName +
                "='" +
                encoded.replace(/'/g, '&apos;') +
                "'";
            }
            /* v8 ignore stop */
          }
        }
        if (firstChar === QUESTION) {
          out += '?>';
          return;
        }
        // Declaration tags (e.g. !DOCTYPE) — void in all modes
        if (firstChar === BANG) {
          out += '>';
          return;
        }
        // HTML void elements self-close without a closing tag
        if (voidSet !== null && voidSet.has(tag)) {
          out += '>';
          return;
        }
        if (
          selfClosingSet !== null &&
          node.children.length === 0 &&
          selfClosingSet.has(tag)
        ) {
          out += '/>';
          return;
        }
        out += '>';
      }
      writeChildren(node.children, depth + 1);
      out += '</' + tag + '>';
    }

    writeChildren(Array.isArray(input) ? input : [input], 0);
    return out;
  }

  // Pretty path
  let out = '';
  let seen: WeakSet<TNode> | null = null;

  function hasTextChildren(nodes: (TNode | string)[]): boolean {
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      // Comments are structural (like elements) — they don't force inline mode
      if (typeof node === 'string' && !node.startsWith('<!--')) return true;
    }
    return false;
  }

  function prettyWriteAttributes(node: TNode, isDeclaration = false): void {
    if (node.attributes === null) return;
    const keys = Object.keys(node.attributes);
    for (let j = 0; j < keys.length; j++) {
      const key = keys[j]!;
      const attributeValue = node.attributes[key];
      if (attributeValue === null) {
        if (isDeclaration && !SIMPLE_KEYWORD.test(key)) {
          out += ' "' + key + '"';
        } else {
          out += ' ' + key;
        }
      } else {
        const encoded = encodeAttributeValue(attributeValue);
        if (encoded.indexOf('"') === -1) {
          out += ' ' + key + '="' + encoded + '"';
        } else if (encoded.indexOf("'") === -1) {
          out += ' ' + key + "='" + encoded + "'";
        } else {
          // Value contains both quote types — escape single quotes
          out += ' ' + key + "='" + encoded.replace(/'/g, '&apos;') + "'";
        }
      }
    }
  }

  function prettyWriteNode(node: TNode, depth: number): void {
    if (!node) return;
    if (depth >= CIRCULAR_CHECK_DEPTH) {
      if (seen === null) seen = new WeakSet<TNode>();
      if (seen.has(node)) {
        throw new Error('Circular reference detected in TNode tree');
      }
      seen.add(node);
    }
    const tag = node.tagName;
    if (doValidate) validateTagName(tag);
    const padding = indent.repeat(depth);
    const firstChar = tag.charCodeAt(0);
    // Skip attribute name validation for declarations (!DOCTYPE etc.)
    // where keys are quoted identifiers, not XML attribute names
    if (doValidate && node.attributes !== null && firstChar !== BANG) {
      validateAttributeNames(node.attributes);
    }

    // Processing instruction
    if (firstChar === QUESTION) {
      out += padding + '<' + tag;
      prettyWriteAttributes(node);
      out += '?>';
      return;
    }

    // Declaration tags (e.g. !DOCTYPE) — void in all modes
    if (firstChar === BANG) {
      out += padding + '<' + tag;
      prettyWriteAttributes(node, true);
      out += '>';
      return;
    }

    const children = node.children;
    const childrenLength = children.length;

    // HTML void elements — self-close without closing tag
    if (voidSet !== null && voidSet.has(tag)) {
      out += padding + '<' + tag;
      prettyWriteAttributes(node);
      out += '>';
      return;
    }

    // Empty element: <tag/> if listed in selfClosingTags, else <tag></tag>
    if (childrenLength === 0) {
      out += padding + '<' + tag;
      prettyWriteAttributes(node);
      out +=
        selfClosingSet !== null && selfClosingSet.has(tag)
          ? '/>'
          : '></' + tag + '>';
      return;
    }

    // Classify children
    const hasText = hasTextChildren(children);
    let hasElements = false;
    if (hasText) {
      for (let i = 0; i < childrenLength; i++) {
        if (typeof children[i] !== 'string') {
          hasElements = true;
          break;
        }
      }
    }

    // Text-only (no element children) — trim each text child, join with
    // a single space, and write inline on one line.
    if (hasText && !hasElements) {
      out += padding + '<' + tag;
      prettyWriteAttributes(node);
      out += '>';
      let first = true;
      for (let i = 0; i < childrenLength; i++) {
        const text = (children[i] as string).trim();
        if (text.length === 0) continue;
        if (!first) out += ' ';
        first = false;
        out += encodeTextContent(text);
      }
      out += '</' + tag + '>';
      return;
    }

    // Mixed content — trim text nodes, drop empty, place each non-empty
    // text and each element child on its own indented line.
    if (hasText) {
      const childPadding = indent.repeat(depth + 1);
      out += padding + '<' + tag;
      prettyWriteAttributes(node);
      out += '>';
      for (let i = 0; i < childrenLength; i++) {
        const child = children[i]!;
        if (typeof child === 'string') {
          // Comments pass through without trimming
          if (child.startsWith('<!--')) {
            out += '\n' + childPadding + encodeTextContent(child);
          } else {
            const trimmed = child.trim();
            if (trimmed.length > 0) {
              out += '\n' + childPadding + encodeTextContent(trimmed);
            }
          }
        } else {
          out += '\n';
          prettyWriteNode(child, depth + 1);
        }
      }
      out += '\n' + padding + '</' + tag + '>';
      return;
    }

    // Element-only children (and comments) — indent each child
    out += padding + '<' + tag;
    prettyWriteAttributes(node);
    out += '>';
    for (let i = 0; i < childrenLength; i++) {
      const child = children[i]!;
      if (typeof child === 'string') {
        // Comments get their own indented line
        out += '\n' + indent.repeat(depth + 1) + encodeTextContent(child);
      } else {
        out += '\n';
        prettyWriteNode(child, depth + 1);
      }
    }
    out += '\n' + padding + '</' + tag + '>';
  }

  const nodes = Array.isArray(input) ? input : [input];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (i > 0) out += '\n';
    if (typeof node === 'string') {
      out += encodeTextContent(node);
    } else {
      prettyWriteNode(node, 0);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Input format detection and conversion
// ---------------------------------------------------------------------------

/**
 * Detect the input format and convert to a `(TNode | string)[]` DOM array
 * suitable for the writer functions.
 *
 * Detection heuristics:
 * 1. A single TNode (has `tagName` string property) → pass through
 * 2. An array whose first non-string element has `tagName` → already DOM
 * 3. An array whose first non-string element has `$text`, `$comment`, `$attr`,
 *    or a single key mapping to an array → lossless format
 * 4. Anything else (including `null`, bare strings, objects without `tagName`) → lossy
 */
function toDom(
  input:
    | TNode
    | (TNode | string)[]
    | LossyValue
    | LossyValue[]
    | LosslessEntry[],
): TNode | (TNode | string)[] {
  /* v8 ignore next — unreachable: write() checks !input before calling toDom() */
  if (input === null || input === undefined) return [];

  if (!Array.isArray(input)) {
    // Non-object, non-array: bare string (lossy top-level string)
    if (typeof input !== 'object') {
      return fromLossy(input as LossyValue);
    }
    // Single TNode — pass through (most common case)
    if (
      typeof (input as TNode).tagName === 'string' &&
      Array.isArray((input as TNode).children)
    ) {
      return input as TNode;
    }
    // Non-array object without tagName → lossy object
    return fromLossy(input as LossyValue);
  }

  // Array — need to distinguish DOM, lossless, and lossy
  const array = input as unknown[];
  if (array.length === 0) return [];

  // Find the first non-string element to inspect
  let sample: unknown = undefined;
  for (let i = 0; i < array.length; i++) {
    if (typeof array[i] !== 'string') {
      sample = array[i];
      break;
    }
  }

  // All strings → could be DOM (text-only top level) — pass through
  if (sample === undefined) return array as string[];

  // TNode in the array → DOM format
  if (
    typeof sample === 'object' &&
    sample !== null &&
    typeof (sample as TNode).tagName === 'string' &&
    Array.isArray((sample as TNode).children)
  ) {
    return array as (TNode | string)[];
  }

  // Lossless entry: has $text, $comment, $attr, or single key → array value
  if (
    typeof sample === 'object' &&
    sample !== null &&
    isLosslessEntry(sample)
  ) {
    return fromLossless(array as LosslessEntry[]);
  }

  // Everything else → lossy
  return fromLossy(array as LossyValue[]);
}

/** Check if a value looks like a LosslessEntry. */
function isLosslessEntry(value: unknown): value is LosslessEntry {
  if (typeof value !== 'object' || value === null) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  // Known lossless marker keys
  if ('$text' in value || '$comment' in value || '$attr' in value) return true;
  // Single key mapping to an array → element entry
  if (
    keys.length === 1 &&
    Array.isArray((value as Record<string, unknown>)[keys[0]!])
  ) {
    return true;
  }
  return false;
}
