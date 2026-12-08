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
 * written by our code (the unit test and the static scan in tests/components/inline-style-62.test.ts stay).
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

export function cspWatch(errors: string[]): CspWatch {
  const pending: Promise<void>[] = [];
  const ignored = new Map<string, number>();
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
          pending.push(
            page
              .evaluate(() => (window as unknown as { __csp: unknown[] }).__csp.splice(0))
              .then((list: Record<string, unknown>[]) => {
                if (!list.length)
                  errors.push(
                    `${label}: CSP refusal (no securitypolicyviolation event read) ${m.text()} [at ${at.url}]`,
                  );
                for (const v of list) {
                  const own =
                    v.directive === 'style-src-elem' &&
                    v.blocked === 'inline' &&
                    !v.file &&
                    arrivedAt < ((page as Grace).__shotUntil ?? 0);
                  const selectOwn =
                    webkit &&
                    v.directive === 'style-src-attr' &&
                    v.blocked === 'inline' &&
                    !v.sample &&
                    (v.targetTag === 'select' || v.targetTag === 'document') &&
                    v.targetHasStyleAttribute !== true;
                  if (selectOwn) {
                    ignored.set(label, (ignored.get(label) ?? 0) + 1);
                    continue;
                  }
                  console.log(
                    `CSP refusal (${label}${own ? ", Playwright's own screenshot style, not counted" : ''}): ${JSON.stringify(v)}`,
                  );
                  if (!own) errors.push(`${label}: CSP refusal ${JSON.stringify(v)}`);
                }
              })
              .catch(() => {
                errors.push(
                  `${label}: CSP refusal ${m.text()} [at ${at.url}] (the page closed before its event could be read)`,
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
      for (const [label, count] of ignored)
        console.log(
          `CSP: ${count} refusal(s) ignored on ${label} (WebKit's own <select> styling, style-src-attr, no style attribute)`,
        );
    },
  };
}
