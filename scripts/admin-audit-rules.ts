/**
 * Admin audit (docs/status/admin-audit.md) — the page-side half of `scripts/check-web-admin-audit-browser.ts`. One function, evaluated in the page with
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
 *   rows         §18  controls on one line share it: their middles are within 2 px, and the fields and text buttons in it are one height
 *                     (an icon, a star row or a drag handle is only centred on the line);
 *   tablerows    §18  the body rows of one table are one height (within 4 px); a row that opens a panel below it is not counted;
 *   fill         §18  a table takes its card's width (its edges on the card's inner edges, on its padding, or set in evenly from both
 *                     edges by at most 32 px), and a panel that opens inside a table stays inside it.
 *
 * Named exemptions (each with its reason): the 声音 tab (`.vc-materials`, Part 30, never touched by layout rules); what is inside Part 44's
 * `.rh-scroll` and its `.rh-cols` table (the 多轮预演 table scrolls sideways inside itself by design); the BYOK block of 系统状态 (Part 63, in flight);
 * the draft history tables (`.dh`, `.cs-history`: 草稿记录, owned by the redesign thread) for `tablerows` and `fill`.
 */
export type AuditOut = {
  primary: string[];
  placeholder: string[];
  hscroll: string[];
  switches: string[];
  boxes: string[];
  dialogs: string[];
  nesting: string[];
  rows: string[];
  tablerows: string[];
  fill: string[];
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
    rows: [],
    tablerows: [],
    fill: [],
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
  // ---- rows / tablerows / fill (round 3 of the audit): what a person sees as "out of line".
  // An element clipped away by a scrolling or clipping ancestor is not seen, so it is not measured.
  const shown = (e: Element) => {
    if (!visible(e)) return false;
    const r = e.getBoundingClientRect();
    for (let a = e.parentElement; a && a !== root; a = a.parentElement) {
      const o = getComputedStyle(a);
      if (o.overflowX === 'visible' && o.overflowY === 'visible') continue;
      const ar = a.getBoundingClientRect();
      if (
        r.left + r.width / 2 < ar.left ||
        r.left + r.width / 2 > ar.right ||
        r.top + r.height / 2 < ar.top ||
        r.top + r.height / 2 > ar.bottom
      )
        return false;
    }
    return true;
  };
  const isCard = (e: Element) => {
    const cs = getComputedStyle(e);
    return (
      (cs.backgroundColor === 'rgb(255, 255, 255)' || parseFloat(cs.borderTopWidth) >= 1) &&
      parseFloat(cs.borderTopLeftRadius) >= 8 &&
      e.getBoundingClientRect().width > 300
    );
  };
  const cardOf = (e: Element) => {
    for (let a = e.parentElement; a && a !== root; a = a.parentElement) if (isCard(a)) return a;
    return root;
  };
  if (want('rows')) {
    const CONTROL =
      'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="file"]), select, textarea, button, [role="radiogroup"]';
    // an icon (a drag handle, a remove cross, an icon tool), a star row and a one-character button are centred on the line, not sized to it
    const ICON = '.ad-handle, .ad-remove, .ad-icon-tool, .cs-stars, [data-icon]';
    const isIcon = (e: Element) =>
      e.matches(ICON) || (e.tagName === 'BUTTON' && ((e as HTMLElement).innerText || '').trim().length <= 1);
    const byCard = new Map<Element, Set<Element>>();
    for (const c of root.querySelectorAll(CONTROL)) {
      if (
        c.matches(EXEMPT) ||
        c.closest('table, .ot-row, .ot-head, [role="row"], .ad-tip, .admin-nav, nav, .cs-grid, .rh-grid, .ad-rail')
      )
        continue;
      // (a control inside a chip is measured as the chip: the chip is what the eye sees)
      const unit = c.closest('[role="radiogroup"], .seg, .segmented, .ad-seg, .cs-stars, .cs-pill') ?? c;
      if (!shown(unit)) continue;
      // a sticky or fixed bar (the workbench's 保存草稿) floats over the content scrolling under it: it is not on that content's line
      let floats = false;
      for (let a: Element | null = unit; a && a !== root; a = a.parentElement)
        if (['sticky', 'fixed'].includes(getComputedStyle(a).position)) floats = true;
      if (floats) continue;
      // a card in two panes side by side (共创收件箱's item and its draft box) has a line of its own in each pane
      let card = cardOf(unit);
      const cw = card.getBoundingClientRect().width;
      for (let a = unit.parentElement; a && a !== card; a = a.parentElement) {
        const ar = a.getBoundingClientRect();
        if (ar.height > 160 && ar.width < cw * 0.7) card = a;
      }
      if (!byCard.has(card)) byCard.set(card, new Set());
      byCard.get(card)!.add(unit);
    }
    for (const [card, set] of byCard) {
      // a text box that has grown past one line is on the line of its first line (40 px from its top)
      const lineBox = (e: Element) => {
        const r = e.getBoundingClientRect();
        return e.tagName === 'TEXTAREA' && r.height > 44 ? { top: r.top, bottom: r.top + 40, height: 40 } : r;
      };
      const items = [...set].map((e) => ({ e, r: lineBox(e) })).sort((a, b) => a.r.top - b.r.top);
      const lines: { top: number; bottom: number; items: typeof items }[] = [];
      for (const it of items) {
        const mid = it.r.top + it.r.height / 2;
        const line = lines.find((l) => mid >= l.top - 2 && mid <= l.bottom + 2);
        if (line) {
          line.items.push(it);
          line.top = Math.min(line.top, it.r.top);
          line.bottom = Math.max(line.bottom, it.r.bottom);
        } else lines.push({ top: it.r.top, bottom: it.r.bottom, items: [it] });
      }
      for (const l of lines) {
        if (l.items.length < 2) continue;
        const mids = l.items.map((i) => i.r.top + i.r.height / 2);
        const sized = l.items.filter((i) => !isIcon(i.e)).map((i) => Math.round(i.r.height));
        const offMid = Math.max(...mids) - Math.min(...mids);
        const offH = sized.length >= 2 ? Math.max(...sized) - Math.min(...sized) : 0;
        if (offMid > 2 || offH > 2)
          out.rows.push(
            `${name(card)}: ${l.items.map((i) => `${name(i.e)} ${Math.round(i.r.top)}+${Math.round(i.r.height)}`).join(' · ')}`,
          );
      }
    }
  }
  if (want('tablerows') || want('fill')) {
    for (const t of root.querySelectorAll('table, .ot')) {
      // (Part 44's 多轮预演 table scrolls sideways inside its own card by design)
      // (and the draft history, 草稿记录, which the redesign thread owns and this audit leaves as it is)
      if (t.matches(EXEMPT) || t.matches('.rh-cols') || t.closest('.dh, .cs-history') || !shown(t)) continue;
      const rows =
        t.tagName === 'TABLE'
          ? [...t.querySelectorAll(':scope > tbody > tr')]
          : [...t.querySelectorAll(':scope .ot-row')];
      const hs = rows
        .filter((r) => visible(r) && !r.querySelector('.ot-panel, td[colspan]'))
        .map((r) => Math.round(r.getBoundingClientRect().height));
      if (want('tablerows') && hs.length >= 2 && Math.max(...hs) - Math.min(...hs) > 4)
        out.tablerows.push(`${name(t)}: row heights ${[...new Set(hs)].sort((a, b) => a - b).join('/')}`);
      const card = cardOf(t);
      if (!want('fill') || card === root) continue;
      const cr = card.getBoundingClientRect();
      const tr = t.getBoundingClientRect();
      const cs = getComputedStyle(card);
      const inL = cr.left + parseFloat(cs.borderLeftWidth);
      const inR = cr.right - parseFloat(cs.borderRightWidth);
      // the card's padding may sit on a body inside it that spans the card (the workbench's .wb-card-body)
      const bodies: Element[] = [card];
      for (let a = t.parentElement; a && a !== card; a = a.parentElement) {
        const ar = a.getBoundingClientRect();
        if (Math.abs(ar.left - inL) <= 2 && Math.abs(ar.right - inR) <= 2) bodies.push(a);
      }
      const padEdges = bodies.map((b) => {
        const br = b.getBoundingClientRect();
        const bs = getComputedStyle(b);
        return {
          l: br.left + parseFloat(bs.borderLeftWidth) + parseFloat(bs.paddingLeft),
          r: br.right - parseFloat(bs.borderRightWidth) - parseFloat(bs.paddingRight),
        };
      });
      const edge = Math.abs(tr.left - inL) <= 2 && Math.abs(tr.right - inR) <= 2;
      const pad = padEdges.some((p) => Math.abs(tr.left - p.l) <= 2 && Math.abs(tr.right - p.r) <= 2);
      // (or set in evenly from both edges, as a card inside the card's padding is)
      const even = Math.abs(tr.left - inL - (inR - tr.right)) <= 2 && tr.left - inL <= 32;
      // (or, in a tree of folds, indented on the left by its fold and on the card's right edge)
      const folded =
        !!t.closest('details[open]:has(> summary.dc)') &&
        padEdges.some((p) => tr.left > p.l && Math.abs(tr.right - p.r) <= 2);
      if (!edge && !pad && !even && !folded)
        out.fill.push(
          `${name(t)} in ${name(card)}: table ${Math.round(tr.left)}–${Math.round(tr.right)}, card ${Math.round(cr.left)}–${Math.round(cr.right)}`,
        );
    }
    if (want('fill'))
      for (const p of root.querySelectorAll('.ad-inline-panel, .ot-panel')) {
        if (!shown(p)) continue;
        const t = p.closest('table, .ot');
        if (!t) continue;
        const pr = p.getBoundingClientRect();
        const tr = t.getBoundingClientRect();
        if (pr.right > tr.right + 1 || pr.left < tr.left - 1)
          out.fill.push(
            `${name(p)} sticks out of its table: ${Math.round(pr.left)}–${Math.round(pr.right)} vs ${Math.round(tr.left)}–${Math.round(tr.right)}`,
          );
      }
  }
  return out;
}
