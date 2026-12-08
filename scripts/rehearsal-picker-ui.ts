/**
 * Admin audit (phase 5): 多轮预演 chooses its script with two menus, 测试集 (`select.rh-group`) then 题目 (`select.rh-topic`), instead
 * of a rail of buttons (`.rh-rail .rh-pick`). The browser checks that clicked a rail button pick the same script here, by the name the
 * button showed (a 题目 reads 「名字 · 16 轮」; its name is 「名字」; 「梗与故事」 is a 测试集 of its own; 「＋ 新脚本」 is under 我的脚本).
 */
// biome-ignore lint/suspicious/noExplicitAny: a Playwright page or frame, as every check script uses it
type PageLike = any;

/** The selector a check waits for before it uses 多轮预演 (it was `.rh-rail .rh-pick`). */
export const REHEARSAL_READY = 'select.rh-group';

const nameOf = (text: string) => text.trim().replace(/ · \d+ 轮$/, '');
const options = async (page: PageLike, select: string): Promise<Array<{ value: string; text: string }>> =>
  page
    .locator(select)
    .first()
    .locator('option')
    .evaluateAll((nodes: HTMLOptionElement[]) => nodes.map((o) => ({ value: o.value, text: o.textContent ?? '' })));

/** Every 题目 name of a 测试集 (by its shown name, e.g. 「说话档案」 or 「网络梗」), or null when there is no such 测试集. */
export async function rehearsalTopics(
  page: PageLike,
  group: string,
  scope = '.pw-half-rehearsal',
): Promise<string[] | null> {
  const groups = await options(page, `${scope} select.rh-group`);
  const hit = groups.find((g) => g.text === group || g.text.startsWith(`${group}（`));
  if (!hit) return null;
  await page.locator(`${scope} select.rh-group`).first().selectOption(hit.value);
  return (await options(page, `${scope} select.rh-topic`)).map((t) => nameOf(t.text));
}

/**
 * Chooses the script a rail button named `name` chose: a 测试集 of that name (梗与故事), else the first (or last) 题目 of that name
 * in any 测试集, in menu order. Throws when there is none, so a check fails where the old click would have.
 */
export async function pickRehearsal(
  page: PageLike,
  name: string,
  which: 'first' | 'last' = 'first',
  scope = '.pw-half-rehearsal',
) {
  const groupSelect = page.locator(`${scope} select.rh-group`).first();
  const topicSelect = page.locator(`${scope} select.rh-topic`).first();
  const groups = await options(page, `${scope} select.rh-group`);
  const group = groups.find((g) => g.text === name);
  if (group) {
    await groupSelect.selectOption(group.value);
    return;
  }
  const hits: Array<{ group: string; topic: string }> = [];
  for (const g of groups) {
    await groupSelect.selectOption(g.value);
    for (const t of await options(page, `${scope} select.rh-topic`))
      if (t.value && nameOf(t.text) === name) hits.push({ group: g.value, topic: t.value });
  }
  const hit = which === 'first' ? hits[0] : hits.at(-1);
  if (!hit) throw new Error(`多轮预演: no 题目 named 「${name}」`);
  await groupSelect.selectOption(hit.group);
  await topicSelect.selectOption(hit.topic);
}

/** Whether a 题目 of that name is in the 测试集 shown now (e.g. a script just saved, under 我的脚本). */
export async function hasRehearsalTopic(page: PageLike, name: string, scope = '.pw-half-rehearsal') {
  return (await options(page, `${scope} select.rh-topic`)).some((t) => nameOf(t.text) === name);
}
