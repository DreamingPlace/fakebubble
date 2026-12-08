/**
 * Part 62: the page's CSP is `style-src 'self'`, which refuses an inline `style` ATTRIBUTE (a `style` attribute set by script or written in markup:
 * `style-src-attr`, and in Safari the styles then never apply). The CSSOM is allowed: `el.style.cssText = …` and `el.style.setProperty(…)`.
 * Every element builder sets attributes through here, so a `style` entry can never reach `setAttribute`. The CSP is never loosened.
 */
export type StyleInput = string | Record<string, string>;

/** Sets a style given as a CSS text, or as an object of property -> value (custom properties included), through the CSSOM. */
export function setStyle(node: Element, style: StyleInput): void {
  const target = (node as HTMLElement).style;
  if (!target) return;
  if (typeof style === 'string') {
    target.cssText = style;
    return;
  }
  for (const [property, value] of Object.entries(style)) target.setProperty(property, value);
}

/** One attribute: `style` goes to the CSSOM, anything else to `setAttribute` (a stub DOM without it is left alone, as before). */
export function setAttr(node: Element, name: string, value: string): void {
  if (name.toLowerCase() === 'style') setStyle(node, value);
  else node.setAttribute?.(name, value);
}
