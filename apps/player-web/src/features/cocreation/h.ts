import { type StyleInput, setAttr, setStyle } from '../safe-attrs.ts';

/** Tiny element builder. Text always goes through textContent, so player- or admin-supplied strings are never parsed as HTML. */
type Props = {
  class?: string;
  text?: string;
  attrs?: Record<string, string>;
  /** Part 62: inline styles go through the CSSOM (the CSP refuses a style attribute); `attrs.style` is routed the same way. */
  style?: StyleInput;
  hidden?: boolean;
};
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  if (props.text !== undefined) node.textContent = props.text;
  for (const [name, value] of Object.entries(props.attrs ?? {})) setAttr(node, name, value);
  if (props.style) setStyle(node, props.style);
  if (props.hidden) node.hidden = true;
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}
/** Code points, like the server counts them. */
export const length = (value: string) => [...value].length;
