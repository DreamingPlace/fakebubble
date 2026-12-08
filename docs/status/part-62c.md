# Part 62c — the CSP listener decides WebKit stylesheet refusals on evidence

Branch `part-62c`. Check scripts only (`scripts/csp-watch.ts`, new `scripts/check-web-csp-watch-62-browser.ts`); no app code, CSS, migration, prompt, policy or hash touched; no new STOP code. The CSP is not loosened and the static scan / builder unit test (`inline-style-62.test.ts`) stay.

Deploy AF's Mac gate counted 34 WebKit "Refused to apply a stylesheet" console errors against 26 `securitypolicyviolation` events: WebKit logs more messages than events, so pairing them cannot work. The 26 were the known `<select>` rule; the 8 without an event failed.

## The rule
When a WebKit stylesheet refusal is seen (the console text, or an event the `<select>` rule does not cover), the page is inspected at that moment for:
- any `<style>` element, in the document or any shadow root;
- any element with a style attribute that the browser REFUSED: attribute text present and no inline declarations (`el.style.length === 0`). Adaptation of "any element with a style attribute": our code sets custom properties and sizes through the CSSOM (allowed), and those also appear as a `style` attribute, with declarations; counting them would make every admin page fail. Verified in WebKit and Chromium: markup or `setAttribute` styles are refused (`style.length` 0), CSSOM ones are not (length > 0);
- any adopted stylesheet.
None found: the refusal cannot come from our code, it is ignored and counted as WebKit-internal. Any found: the check FAILS and prints what was found (tag, a short selector path, the first 80 characters). The narrow `<select>` rule (WebKit, `style-src-attr`, inline, empty sample, `<select>` or document, no style attribute) is kept; Playwright's own screenshot style exception is kept. A Chromium refusal is never ignored. Counts per page are printed: `CSP: ignored on <page>: n <select> refusal(s), n with nothing of ours in the page`.

## Fixture pages (`check-web-csp-watch-62-browser.ts`, WebKit and Chromium, served with `style-src 'self'`)
selects only: pass; a real `<style>` element: fail, names it; a script writing a style attribute with `setAttribute`: fail; a script styling through the CSSOM: pass.
