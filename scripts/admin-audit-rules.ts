/**
 * Admin audit (docs/status/admin-audit.md) — the page-side half of `check:web:admin-audit`. One function, evaluated in the page with
 * `page.evaluate(ADMIN_AUDIT_RULES, scope)`, that measures the rules the audit added to docs/ADMIN_LAYOUT.md and docs/ADMIN_COPY.md:
 *
 *   primary      §1   at most ONE solid primary button is visible per screen (the screen, and each open inline panel / fold on its own);
 *   placeholder  COPY  a placeholder is an example or nothing: no sentence punctuation, not longer than 16 characters, never the label again;
 *   hscroll      §14  the page never scrolls sideways (nothing sticks out past the window, except inside its own scrolling box);
 *   switches     §13b a switch that changes a section comes first in it: none has two or more text boxes above it in its section;
 *   boxes        §13  a box that holds a sentence or a paragraph grows with its text up to 10 lines, then scrolls inside itself; a
 *                     sentence field is never a one-line <input> (names, codes, numbers, dates, search and hex values are one-line fields).
 *   dialogs      §15  no drawer and no dialog is open, except the named ones (Part 59's 版本 menu in 关系与故事, 24m's leave dialog);
 *   nesting      §12  boxes are never stacked three deep: a bordered box sits in at most one other bordered box (the page card aside).
 *
 * Named exemptions (each with its reason): the 声音 tab (`.vc-materials`, Part 30, never touched by layout rules); what is inside Part 44's
 * `.rh-scroll` (the 多轮预演 table scrolls sideways inside itself by design); the BYOK block of 系统状态 (Part 63, in flight).
 */
export type AuditOut = {
  primary: string[];
  placeholder: string[];
  hscroll: string[];
  switches: string[];
  boxes: string[];
  dialogs: string[];
  nesting: string[];
};

export function ADMIN_AUDIT_RULES(scope: { rules?: string[] } = {}): AuditOut {
  const want = (r: string) => !scope.rules || scope.rules.includes(r);
  const EXEMPT = '.vc-materials, .vc-materials *, .rh-scroll *, [data-byok], [data-byok] *';
  const root = document.querySelector('.admin-shell') as HTMLElement | null;
  const out: AuditOut = {
    primary: [],
    placeholder: [],
    hscroll: [],
    switches: [],
    boxes: [],
    dialogs: [],
    nesting: [],
  };
  if (!root) return out;
  const visible = (e: Element) => {
    const el = e as HTMLElement;
    if (!el.isConnected || el.closest('[hidden], [inert]')) return false;
    // inside a shut <details> a box still has a size (its content is only skipped), but nobody can see it
    if (el.closest('details:not([open]) > :not(summary)')) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const name = (e: Element) => {
    const t = (e.getAttribute('aria-label') || (e as HTMLElement).innerText || e.getAttribute('placeholder') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 24);
    const cls = typeof (e as HTMLElement).className === 'string' ? (e as HTMLElement).className.split(' ')[0] : '';
    return `${e.tagName.toLowerCase()}${cls ? '.' + cls : ''}「${t}」`;
  };

  // ---- primary: the solid colour is read from the system's own token, so a page that paints its own solid button is counted too.
  if (want('primary')) {
    const probe = document.createElement('span');
    probe.style.background = 'var(--ad-primary)';
    probe.style.position = 'absolute';
    root.appendChild(probe);
    const solid = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const primaries = [...root.querySelectorAll('button, a[role="button"]')].filter(
      (b) => !b.matches(EXEMPT) && visible(b) && getComputedStyle(b).backgroundColor === solid,
    );
    // The scope of a primary: the innermost open fold or inline panel it sits in, else the screen.
    const groups = new Map<Element | null, Element[]>();
    for (const b of primaries) {
      const box = b.closest('details[open] > :not(summary), .ad-inline-panel, [data-primary-scope]');
      groups.set(box, [...(groups.get(box) ?? []), b]);
    }
    for (const [box, list] of groups)
      if (list.length > 1)
        out.primary.push(
          `${box ? name(box.closest('details, .ad-inline-panel, [data-primary-scope]')!) : 'screen'}: ${list.map(name).join(' + ')}`,
        );
  }

  const labelOf = (field: Element) => {
    const id = field.id;
    const byFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
    const wrap = field.closest('label');
    const raw = (byFor ?? wrap)?.textContent ?? field.getAttribute('aria-label') ?? '';
    return raw
      .replace((field as HTMLInputElement).value ?? '', '')
      .replace(/\s+/g, '')
      .trim();
  };

  // ---- placeholder
  if (want('placeholder'))
    for (const f of root.querySelectorAll('input[placeholder], textarea[placeholder]')) {
      if (f.matches(EXEMPT) || !visible(f)) continue;
      const p = (f.getAttribute('placeholder') ?? '').trim();
      if (!p) continue;
      const label = labelOf(f);
      if (/[。，；！？,;!?]/.test(p) || p.replace(/[…\s]/g, '').length > 16)
        out.placeholder.push(`${name(f)}: sentence 「${p}」`);
      else if (label && p.replace(/[…\s.]/g, '') === label.replace(/[：:\s]/g, ''))
        out.placeholder.push(`${name(f)}: equals its label 「${p}」`);
    }

  // ---- hscroll: the page itself, then anything sticking out past the window outside a box that scrolls or clips it.
  if (want('hscroll')) {
    const W = document.documentElement.clientWidth;
    const scroller = document.scrollingElement as HTMLElement;
    if (scroller.scrollWidth > W + 1) out.hscroll.push(`page is ${scroller.scrollWidth} px wide at ${W}`);
    const seen = new Set<Element>();
    for (const e of root.querySelectorAll('*')) {
      if (out.hscroll.length > 6) break;
      if (e.matches(EXEMPT) || seen.has(e)) continue;
      const r = e.getBoundingClientRect();
      if (r.right <= W + 1 || r.width < 1 || !visible(e)) continue;
      let clipped = false;
      for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
        const ox = getComputedStyle(a).overflowX;
        if (ox !== 'visible' && a.getBoundingClientRect().right <= W + 1) {
          clipped = ox === 'auto' || ox === 'scroll';
          if (!clipped) out.hscroll.push(`${name(e)} is cut off by ${name(a)} (right ${Math.round(r.right)} > ${W})`);
          clipped = true;
          break;
        }
      }
      if (!clipped) out.hscroll.push(`${name(e)} sticks out to ${Math.round(r.right)} > ${W}`);
      for (const d of e.querySelectorAll('*')) seen.add(d);
    }
  }

  // ---- switches
  const TEXT = 'textarea, input:not([type]), input[type="text"]';
  if (want('switches'))
    for (const s of root.querySelectorAll('input[type="checkbox"], [role="switch"]')) {
      if (s.matches(EXEMPT) || !visible(s)) continue;
      // A checkbox that selects a row, a chip that filters, the rail and the navigation are not section switches.
      if (
        s.closest('tr, li, [role="row"], .ot-row, .admin-nav, .wb-roster, [data-row-select], .ad-chips, [data-chips]')
      )
        continue;
      const section = s.closest('section, details, fieldset, [data-section]') ?? root;
      const above = [...section.querySelectorAll(TEXT)].filter(
        (t) => visible(t) && !t.matches(EXEMPT) && t.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
      if (above.length >= 2)
        out.switches.push(`${name(s)} has ${above.length} text boxes above it in ${name(section)}`);
    }

  // ---- boxes (rule T)
  if (want('boxes'))
    for (const f of root.querySelectorAll(TEXT)) {
      if (f.matches(EXEMPT) || !visible(f) || (f as HTMLInputElement).readOnly || (f as HTMLInputElement).disabled)
        continue;
      if (f.tagName === 'INPUT') {
        const max = Number(f.getAttribute('maxlength') || 0);
        // A one-line field holds a name, a code, a number, a date, a search or a hex value: a short limit (≤ 40), a named kind
        // (`data-one-line="name|code|id|hex"`), or the 「输入 … 确认」 box of a danger zone (it takes a code).
        if (
          f.matches('[data-one-line], [inputmode="numeric"], [inputmode="decimal"], .dz-type') ||
          (max > 0 && max <= 40)
        )
          continue;
        out.boxes.push(`${name(f)} is a one-line field for a sentence (maxlength ${max || 'none'})`);
        continue;
      }
      const cs = getComputedStyle(f);
      const line = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5;
      const pad =
        parseFloat(cs.paddingTop) +
        parseFloat(cs.paddingBottom) +
        parseFloat(cs.borderTopWidth) +
        parseFloat(cs.borderBottomWidth);
      const cap = parseFloat(cs.maxHeight);
      if (!f.classList.contains('gb')) out.boxes.push(`${name(f)} does not grow with its text`);
      else if (!Number.isFinite(cap) || Math.abs((cap - pad) / line - 10) > 0.6)
        out.boxes.push(
          `${name(f)} grows to ${Number.isFinite(cap) ? ((cap - pad) / line).toFixed(1) : 'no limit'} lines, not 10`,
        );
      // (under its cap a box needs no scrollbar — fitBox hides it — so only a box whose text no longer fits must scroll)
      else if (!/auto|scroll/.test(cs.overflowY) && f.scrollHeight > f.clientHeight + 1)
        out.boxes.push(`${name(f)} does not scroll inside itself past 10 lines`);
    }

  // ---- dialogs
  if (want('dialogs'))
    for (const d of document.querySelectorAll(
      '[role="dialog"], [role="alertdialog"], dialog[open], .admin-drawer, .admin-backdrop',
    )) {
      if (!visible(d) || d.closest('.cs-versions-pop, .admin-leave-dialog, [data-dialog-exception]')) continue;
      out.dialogs.push(name(d));
    }
  // ---- nesting: a box is a block with a border on all four sides (fields, buttons, chips, tables and their cells are not boxes).
  if (want('nesting')) {
    const isBox = (e: Element) => {
      if (
        !e.matches('div, section, details, fieldset, article, aside, li, form') ||
        e.matches('.wb-card, .admin-card, .admin-shell')
      )
        return false;
      const cs = getComputedStyle(e);
      return ['Top', 'Right', 'Bottom', 'Left'].every(
        (k) =>
          parseFloat(cs.getPropertyValue(`border-${k.toLowerCase()}-width`)) >= 1 &&
          cs.getPropertyValue(`border-${k.toLowerCase()}-style`) !== 'none',
      );
    };
    const reported = new Set<Element>();
    for (const e of root.querySelectorAll('div, section, details, fieldset, article, aside, li, form')) {
      if (out.nesting.length > 6) break;
      if (e.matches(EXEMPT) || e.closest('.rh-player') || !visible(e) || !isBox(e)) continue;
      const chain: Element[] = [];
      for (let a = e.parentElement; a && a !== root; a = a.parentElement) if (isBox(a)) chain.push(a);
      if (chain.length >= 2 && !reported.has(chain[0]!)) {
        reported.add(chain[0]!);
        out.nesting.push(`${name(e)} is a box in ${chain.slice(0, 2).map(name).join(' in ')}`);
      }
    }
  }
  return out;
}
