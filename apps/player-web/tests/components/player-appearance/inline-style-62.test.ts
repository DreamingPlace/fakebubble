import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { h } from '../../../src/features/cocreation/h.ts';
import { setAttr, setStyle } from '../../../src/features/safe-attrs.ts';

// Part 62: the page's CSP is style-src 'self': an inline style ATTRIBUTE is refused (style-src-attr; in Safari the styles never apply).
// The CSSOM (el.style.cssText / setProperty) is allowed. These guards keep the style attribute out of the code for good.

/** A node that records what is done to it. */
function fakeNode() {
  const calls: string[] = [];
  const props: Record<string, string> = {};
  const style = {
    set cssText(value: string) {
      calls.push(`cssText=${value}`);
    },
    setProperty(name: string, value: string) {
      calls.push(`setProperty ${name}=${value}`);
      props[name] = value;
    },
  };
  return {
    calls,
    props,
    style,
    className: '',
    textContent: '',
    hidden: false,
    setAttribute(name: string, value: string) {
      calls.push(`setAttribute ${name}=${value}`);
    },
    append() {},
  };
}

function withDocument<T>(work: (made: ReturnType<typeof fakeNode>[]) => T): T {
  const made: ReturnType<typeof fakeNode>[] = [];
  const saved = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: () => {
      const node = fakeNode();
      made.push(node);
      return node;
    },
    createTextNode: (text: string) => ({ text }),
  };
  try {
    return work(made);
  } finally {
    (globalThis as { document?: unknown }).document = saved;
  }
}

test('the element builder never calls setAttribute("style"): a style text goes to cssText, an object to setProperty', () => {
  withDocument((made) => {
    h('select', { attrs: { 'aria-label': '档位', style: 'width: 12px' } });
    h('div', { style: { '--dot': 'red', width: '4px' } });
    h('div', { attrs: { STYLE: 'color: red' } });
    const calls = made.flatMap((n) => n.calls);
    assert.ok(!calls.some((c) => /^setAttribute style=/i.test(c)), `a style attribute was set: ${calls.join(' | ')}`);
    assert.ok(calls.includes('cssText=width: 12px'));
    assert.ok(calls.includes('setProperty --dot=red') && calls.includes('setProperty width=4px'));
    assert.ok(calls.includes('cssText=color: red'), 'the attribute name is matched in any case');
    assert.ok(calls.includes('setAttribute aria-label=档位'), 'other attributes still go through setAttribute');
  });
});

test('setAttr / setStyle: style through the CSSOM, anything else through setAttribute, a stub without a style object is left alone', () => {
  const node = fakeNode();
  setAttr(node as unknown as Element, 'style', 'a: b');
  setAttr(node as unknown as Element, 'data-x', '1');
  setStyle(node as unknown as Element, { '--k': 'v' });
  assert.deepEqual(node.calls, ['cssText=a: b', 'setAttribute data-x=1', 'setProperty --k=v']);
  assert.doesNotThrow(() => setAttr({ setAttribute() {} } as unknown as Element, 'style', 'a: b'));
});

// ---- the static scan: no `style="` and no setAttribute('style' anywhere in the app's source ----
const SRC = join(import.meta.dirname, '..', '..', '..', 'src');
function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.(ts|html)$/.test(name)) yield path;
  }
}
/** NAMED EXCEPTIONS (narrow, each with its reason). None is needed today. */
const ALLOWED: { file: string; why: string }[] = [];

test('no source of the player/admin app writes an inline style attribute (style="…", setAttribute("style"…))', () => {
  const found: string[] = [];
  const patterns = [
    /style\s*=\s*["'`\\]/,
    /setAttribute\(\s*["'`]style["'`]/i,
    /setAttributeNS\([^)]*["'`]style["'`]/i,
  ];
  for (const file of sources(SRC)) {
    const rel = relative(SRC, file);
    if (ALLOWED.some((a) => a.file === rel)) continue;
    readFileSync(file, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (patterns.some((p) => p.test(line))) found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
  }
  assert.deepEqual(
    found,
    [],
    `an inline style attribute (the CSP refuses it): use el.style.setProperty / cssText\n${found.join('\n')}`,
  );
});
