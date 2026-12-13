/**
 * Part 62: a browser check fails on ANY Content-Security-Policy refusal on any page it opens, and says where it came from.
 *
 * The page's CSP (style-src 'self', never to be loosened) refuses an inline style ATTRIBUTE (`style-src-attr`) and an inline <style>
 * (`style-src-elem`). Chromium logs less than WebKit, so the browser's own `securitypolicyviolation` event is recorded in the page (what was
 * blocked, the directive, the file / line / column that was running, the target element and its start), together with the last
 * `setAttribute` calls and whether the target now carries a `style` attribute: the first thing to read when a refusal appears.
 * NAMED EXCEPTION 2 (owner's reviewer decision, Part 62b): WebKit's own internal styling of a <select>. In WebKit (and not in Chromium) a plain
 * <select> raises `style-src-attr` by itself: DSH's probe, a page with ONE plain <select> and no script at all, gets the refusal; WebKit
 * blames the script that created the element. Nothing of ours is dropped. A refusal is ignored ONLY if ALL hold: the engine is WebKit;
 * directive `style-src-attr`, blocked "inline", empty sample; the target is a <select> element or the document; and the target has no `style`
 * attribute at that moment. The number ignored is printed per page; every other refusal fails the check, and so does a `style` attribute
 * written by our code (the unit test and the static scan in tests/components/player-appearance/inline-style-62.test.ts stay).
 *
 * NAMED EXCEPTION 3 (owner's decision, Part 62c): WebKit logs MORE "Refused to apply a stylesheet" console errors than it raises
 * securitypolicyviolation events (34 against 26 on a Mac). Pairing them cannot work, so a WebKit stylesheet refusal (the console text, or an event that
 * the <select> rule does not cover) is decided on EVIDENCE: at that moment the page is inspected for (a) any <style> element, in the document
 * or in any shadow root, (b) any element carrying a style attribute that the browser REFUSED (an attribute with text whose element has no
 * inline declarations: `el.style.length === 0`; a style set through the CSSOM, which our code does and the CSP allows, has declarations and is not
 * counted), (c) any adopted stylesheet. If none exists the refusal cannot come from our code: it is ignored and counted as WebKit-internal. If any
 * exists the check FAILS and prints what was found (tag, a short selector path, the first 80 characters). A Chromium refusal is never ignored.
 *
 * Named exception 1: Playwright's WebKit injects an inline <style> of its own into the page for every page.screenshot; that
 * refusal (`style-src-elem`, blocked inline, no source file) is not counted when it arrives within 1.5 s of one of the check's own
 * screenshots, taken through `shootWatched`. A `style-src-attr` refusal is never excused.
 */
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
type Grace = { __shotUntil?: number };

export type CspWatch = {
  /** Installs the recording on a page (call before it navigates) and reports every refusal into `errors`. */
  watchPage: (page: Page, label: string) => void;
  /** page.screenshot, marking the window in which Playwright's own injected style may be refused. */
  shootWatched: (page: Page, options: Record<string, unknown>) => Promise<unknown>;
  /** Resolves when every refusal reported so far has been read from its page. */
  settled: () => Promise<void>;
};

type Evidence = {
  styleElements: { path: string; text: string }[];
  styleAttributes: { path: string; text: string }[];
  adopted: number;
};

/** Runs IN the page: what could be a source of a refused stylesheet, with a short selector path and the first 80 characters of each. */
function inspectPage(): Evidence {
  const path = (el: Element) => {
    const parts: string[] = [];
    for (let n: Element | null = el; n && parts.length < 5; n = n.parentElement)
      parts.unshift(
        `${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ''}${n.classList.length ? `.${[...n.classList].slice(0, 2).join('.')}` : ''}`,
      );
    return parts.join(' > ');
  };
  const roots: (Document | ShadowRoot)[] = [document];
  const found: Evidence = { styleElements: [], styleAttributes: [], adopted: 0 };
  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i]!;
    found.adopted += root.adoptedStyleSheets?.length ?? 0;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
      if (el.tagName.toLowerCase() === 'style')
        found.styleElements.push({ path: path(el), text: (el.textContent ?? '').slice(0, 80) });
      const attr = el.getAttribute('style');
      // a style attribute the browser REFUSED has text but no declarations; one set through the CSSOM (allowed) has declarations
      if (attr && attr.trim() && (el as HTMLElement).style && (el as HTMLElement).style.length === 0)
        found.styleAttributes.push({ path: path(el), text: attr.slice(0, 80) });
    }
  }
  return found;
}

export function cspWatch(errors: string[]): CspWatch {
  const pending: Promise<void>[] = [];
  const ignored = new Map<string, { select: number; internal: number }>();
  const count = (label: string, kind: 'select' | 'internal') => {
    const now = ignored.get(label) ?? { select: 0, internal: 0 };
    now[kind] += 1;
    ignored.set(label, now);
  };
  const mark = (page: Page) => {
    (page as Grace).__shotUntil = Date.now() + 1500;
  };
  return {
    watchPage(page, label) {
      const webkit = page.context?.().browser?.()?.browserType?.().name?.() === 'webkit';
      void page.addInitScript(() => {
        const w = window as unknown as { __csp: unknown[]; __attrs: unknown[] };
        w.__csp = [];
        w.__attrs = [];
        const original = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name: string, value: string) {
          const result = original.call(this, name, value);
          w.__attrs.push({ tag: this.tagName.toLowerCase(), name, hasStyle: this.hasAttribute('style') });
          if (w.__attrs.length > 8) w.__attrs.shift();
          return result;
        };
        document.addEventListener('securitypolicyviolation', (e) => {
          const target = e.target;
          w.__csp.push({
            directive: e.violatedDirective,
            blocked: e.blockedURI,
            file: e.sourceFile,
            line: e.lineNumber,
            col: e.columnNumber,
            sample: e.sample,
            disposition: e.disposition,
            target:
              target instanceof Element
                ? `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : ''} ${target.outerHTML.slice(0, 120)}`
                : String(target),
            targetTag:
              target instanceof Element
                ? target.tagName.toLowerCase()
                : target === document
                  ? 'document'
                  : String(target),
            targetHasStyleAttribute: target instanceof Element ? target.hasAttribute('style') : null,
            recentSetAttribute: w.__attrs.slice(),
          });
        });
      });
      page.on('pageerror', (e: unknown) => errors.push(`${label}: pageerror ${String(e)}`));
      page.on(
        'console',
        (m: {
          type: () => string;
          text: () => string;
          location: () => { url: string; lineNumber: number; columnNumber: number };
        }) => {
          if (m.type() !== 'error' || /status of 4\d\d|Failed to load resource/.test(m.text())) return;
          const at = m.location();
          if (!/Refused to (apply|load|execute|connect|frame|create)|Content[- ]Security[- ]Policy/i.test(m.text())) {
            errors.push(`${label}: console ${m.text()} [at ${at.url}:${at.lineNumber}:${at.columnNumber}]`);
            return;
          }
          const arrivedAt = Date.now();
          const isStylesheet = /Refused to apply a (stylesheet|inline style)/i.test(m.text());
          pending.push(
            (async () => {
              // the page, inspected NOW (the evidence is what exists at the moment the refusal is seen)
              const evidence: Evidence | null = await page.evaluate(inspectPage).catch(() => null);
              const list: Record<string, unknown>[] = await page
                .evaluate(() => (window as unknown as { __csp: unknown[] }).__csp.splice(0))
                .catch(() => []);
              const inShot = arrivedAt < ((page as Grace).__shotUntil ?? 0);
              const none =
                !!evidence && !evidence.styleElements.length && !evidence.styleAttributes.length && !evidence.adopted;
              const found = evidence ? JSON.stringify(evidence) : '(the page could not be inspected)';
              /** An evidence-based ignore: WebKit only, a stylesheet-kind refusal, and nothing of ours in the page. */
              const internal = webkit && none;
              if (!list.length) {
                if (webkit && isStylesheet && inShot) return; // Playwright's own screenshot style
                if (webkit && isStylesheet && internal) {
                  count(label, 'internal');
                  return;
                }
                errors.push(
                  `${label}: CSP refusal (no securitypolicyviolation event) ${m.text()} [at ${at.url}] found in the page: ${found}`,
                );
                return;
              }
              for (const v of list) {
                const own = v.directive === 'style-src-elem' && v.blocked === 'inline' && !v.file && inShot;
                const selectOwn =
                  webkit &&
                  v.directive === 'style-src-attr' &&
                  v.blocked === 'inline' &&
                  !v.sample &&
                  (v.targetTag === 'select' || v.targetTag === 'document') &&
                  v.targetHasStyleAttribute !== true;
                if (selectOwn) {
                  count(label, 'select');
                  continue;
                }
                if (webkit && isStylesheet && String(v.directive).startsWith('style-src') && !own && internal) {
                  count(label, 'internal');
                  continue;
                }
                console.log(
                  `CSP refusal (${label}${own ? ", Playwright's own screenshot style, not counted" : ''}): ${JSON.stringify(v)} found in the page: ${found}`,
                );
                if (!own) errors.push(`${label}: CSP refusal ${JSON.stringify(v)} found in the page: ${found}`);
              }
            })().catch(() => {
              errors.push(
                `${label}: CSP refusal ${m.text()} [at ${at.url}] (the page closed before it could be inspected)`,
              );
            }),
          );
        },
      );
    },
    async shootWatched(page, options) {
      mark(page);
      const result = await page.screenshot(options);
      mark(page);
      return result;
    },
    async settled() {
      await new Promise((r) => setTimeout(r, 400));
      await Promise.all(pending);
      for (const [label, counts] of ignored)
        console.log(
          `CSP: ${counts.select + counts.internal} refusal(s) ignored on ${label} (${counts.select} WebKit <select> styling, ${counts.internal} WebKit-internal with no style found)`,
        );
    },
  };
}
