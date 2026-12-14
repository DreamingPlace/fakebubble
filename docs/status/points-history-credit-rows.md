# Points history: credit rows lost their styles in the player stylesheet

## What players saw

In 消费记录, a credit row (注册赠送, 管理员发放, 每日补充, 余额调整, 共创奖励, 被采用) was drawn like a spending row: the empty lilac
circle instead of the green "+" badge, and the default text colour instead of green points, in the day and the night theme. It was
live from the build of 20 Nov.

## Why

`billing-sheet.ts` gave each row `bl-row is-${item.kind}`. The player stylesheet is cut from `main.css` by the class names the player
source contains (`scripts/player-css.ts`); a class assembled at run time is recognised by the part of its name before the last `-` or
`_`, and only when that part is at least four characters long. `is` has two, so `is-bonus`, `is-grant`, `is-cocreation_note`,
`is-cocreation_adopted`, `is-daily_refill` and `is-reset` counted as unused and four rules (1,236 B) were cut: the day and night
badge rules and the day and night points rules. The component tests read `main.css` whole, so none of them could see it.

## The fix

`billing-sheet.ts` now maps every row kind to its full class name (`ROW_CLASS`, one literal per kind, `satisfies
Record<BillingItem['kind'], string>` so a new kind does not compile until it has one). The class names are unchanged, so no CSS rule
was edited and the DOM is the same as before. The carve is untouched.

## Proof

Carved player CSS, before → after (`main.css` and the player sources otherwise identical): exactly the four rules come back, byte for
byte as written in `main.css`, and nothing else:

```
.bl-row.is-bonus::before, .bl-row.is-grant::before, .bl-row.is-cocreation_note::before,
.bl-row.is-cocreation_adopted::before, .bl-row.is-daily_refill::before, .bl-row.is-reset::before
    { content: "+"; display: grid; place-items: center; background: #e3f3e8; color: #1e5e36; font-size: 14px; font-weight: 900 }
.bl-row.is-bonus .bl-points, .bl-row.is-grant .bl-points, .bl-row.is-cocreation_note .bl-points,
.bl-row.is-cocreation_adopted .bl-points, .bl-row.is-daily_refill .bl-points
    { color: #1e5e36 }
:root[data-theme="dark"] .bl-row.is-bonus::before, … (the same six)
    { background: rgba(127, 227, 163, 0.18); color: #7fe3a3 }
:root[data-theme="dark"] .bl-row.is-bonus .bl-points, … (the same five)
    { color: #7fe3a3 }
```

- `tests/web/unit/player/web-player-css-templates.test.ts` reads the player source the way the build does, finds every class assembled at run
  time (`xx-${…}`, `xx--${…}`, `xx_${…}`, `'xx-' + …` inside a class attribute, `class:` option, `className` or `classList`), and
  requires the carve to keep every rule that mentions a class with such a stem. It names the six classes on the old code and passes on
  the fix. A second test builds the player and finds the four rules, day and night, in the emitted stylesheet.
- `scripts/check-web-points-history-browser.ts` opens the points history on the built player with one row of every kind and checks the
  computed colour of each badge and of the points in Chromium (and WebKit where the machine has it), day and night, at phone width.
  It fails on the old build (credit badges have no "+", colours are the default) and passes on the fix. `pnpm check:web:all` runs it.
- The row-class mapping has a component test in `apps/player-web/tests/components/player-chat/model-picker.test.ts`.

## Not changed

No CSS rule, no admin stylesheet, no other component, no migration (`expected-migrations` unchanged), no pinned hash, no check
weakened or edited.
