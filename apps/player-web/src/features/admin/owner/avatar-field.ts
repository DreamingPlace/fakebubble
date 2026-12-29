import type { AvatarInfo } from '../../../services/character-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { nameInitial } from '../../../../../../packages/contracts/name-initial.ts';
import { bindTip } from '../ui/tooltip.ts';

/** The limits the server enforces (packages/imaging/avatar.ts); the page checks the cheap ones first and says why in one line. */
export const AVATAR_PAGE_MAX_BYTES = 2 * 1024 * 1024;
export const avatarCopy = {
  heading: '头像',
  choose: '上传头像',
  replace: '替换头像',
  clear: '清除头像',
  note: 'PNG、JPEG 或 WebP，不超过 2 MB。浏览器先居中裁成正方形，再缩到 512 像素上传。',
  hint: (file: string) => `资料里的头像文件：${file}`,
  unsaved: '已更换，保存草稿后发布生效。',
  uploading: '正在处理…',
  tooBig: '文件超过 2 MB。',
  type: '只支持 PNG、JPEG 或 WebP。',
  failed: '头像没有上传。',
};
const TYPES = ['image/png', 'image/jpeg', 'image/webp'];

export type AvatarHost = {
  characterId: string | null;
  /** The file name an imported profile recorded (a hint beside the upload). */
  fileHint: string | null;
  upload: (base64: string) => Promise<AvatarInfo>;
  read: (avatarId: string) => Promise<string>;
  /** The initials the circle shows until there is a picture. */
  initial: () => string;
  colour: () => string | null;
};

const toBase64 = (buffer: ArrayBuffer) => {
  let text = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(text);
};
export const AVATAR_SIDE = 512;
export const AVATAR_MIN = 64;
/**
 * the browser does the decoding. It reads the file (PNG, JPEG or WebP; the browser applies the camera's rotation), crops the
 * centre to a square, shrinks it to at most 512 px and encodes a PNG. The server then only checks and re-encodes that small PNG.
 */
export async function squarePng(file: Blob): Promise<ArrayBuffer> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw Object.assign(new Error('AVATAR_INVALID'), { code: 'AVATAR_INVALID' });
  }
  const side = Math.min(bitmap.width, bitmap.height);
  if (side < AVATAR_MIN) throw Object.assign(new Error('AVATAR_DIMENSIONS'), { code: 'AVATAR_DIMENSIONS' });
  const out = Math.min(side, AVATAR_SIDE);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = out;
  const context = canvas.getContext('2d');
  if (!context) throw Object.assign(new Error('AVATAR_INVALID'), { code: 'AVATAR_INVALID' });
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, out, out);
  bitmap.close?.();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw Object.assign(new Error('AVATAR_INVALID'), { code: 'AVATAR_INVALID' });
  return blob.arrayBuffer();
}

let tipCounter = 0;
/**
 * 身份与网页展示 → 头像. A circle (the shape players see), one button, one line of limits and, when a profile import
 * recorded a file name, that name as a hint. Choosing a file uploads it at once (the server re-encodes it); the draft then names the
 * new picture and the usual 保存草稿 / 发布 apply. A picture needs no 预演.
 */
export function avatarField(
  parent: HTMLElement,
  current: { id: string } | undefined,
  host: AvatarHost | null,
  onChange: () => void,
) {
  let value: { id: string } | null = current ?? null;
  let saved = current?.id ?? null;
  const circle = h('div', { class: 'av-circle', attrs: { role: 'img', 'aria-label': avatarCopy.heading } });
  const input = h('input', { attrs: { type: 'file', accept: TYPES.join(','), hidden: '' } });
  const stored = h('input', { attrs: { type: 'hidden' } }) as HTMLInputElement;
  stored.value = value?.id ?? '';
  const button = h('button', { class: 'admin-secondary av-pick', text: avatarCopy.choose, attrs: { type: 'button' } });
  const clear = h('button', {
    class: 'admin-secondary av-clear',
    text: avatarCopy.clear,
    attrs: { type: 'button' },
    hidden: true,
  });
  const line = h('p', { class: 'av-line', attrs: { role: 'status', 'aria-live': 'polite' } });
  // The limits (and the file name a profile import recorded) are the button's hover tip, not lines under it. The tip is
  // bound to a wrapper so that repainting the button's label never removes it, and the button itself stays the one tab stop.
  const tip = h('span', {
    class: 'av-tip',
    text: host?.fileHint ? `${avatarCopy.note}${avatarCopy.hint(host.fileHint)}` : avatarCopy.note,
    attrs: { id: `av-tip-${++tipCounter}` },
  });
  const pickWrap = h('span', { class: 'av-pick-wrap' }, button, tip);
  // (the component tests' small DOMs have no attributes on a bare element: there the tip is only text beside the button)
  if (typeof tip.setAttribute === 'function') {
    bindTip(pickWrap, tip, button);
    button.setAttribute('aria-describedby', `av-tip-${tipCounter}`);
  }
  const row = h(
    'div',
    { class: 'av-row' },
    circle,
    h('div', { class: 'av-side' }, h('div', { class: 'av-actions' }, pickWrap, clear, input, stored), line),
  );
  const fieldset = h('div', { class: 'av-field' }, row);
  parent.append(fieldset);
  const initials = () => nameInitial(host?.initial() ?? '').toUpperCase();
  const paint = async () => {
    clear.hidden = !value;
    button.textContent = value ? avatarCopy.replace : avatarCopy.choose;
    circle.style?.setProperty('--av-colour', host?.colour() ?? '');
    circle.dataset.empty = String(!value);
    if (!value || !host) {
      circle.style?.removeProperty?.('background-image');
      circle.textContent = initials();
      return;
    }
    circle.textContent = '';
    try {
      circle.style?.setProperty?.('background-image', `url("${await host.read(value.id)}")`);
    } catch {
      circle.style?.removeProperty?.('background-image');
      circle.textContent = initials();
    }
  };
  const say = (text: string, tone: 'info' | 'warn' = 'info') => {
    line.textContent = text;
    line.dataset.tone = tone;
  };
  void paint();
  if (!host) {
    button.disabled = true;
    return { node: fieldset, read: () => value ?? undefined, refresh: () => {} };
  }
  button.addEventListener('click', () => input.click());
  clear.addEventListener('click', () => {
    value = null;
    stored.value = '';
    say(saved ? avatarCopy.unsaved : '');
    void paint();
    onChange();
  });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > AVATAR_PAGE_MAX_BYTES) return say(avatarCopy.tooBig, 'warn');
    if (file.type && !TYPES.includes(file.type)) return say(avatarCopy.type, 'warn');
    say(avatarCopy.uploading);
    button.disabled = true;
    try {
      const info = await host.upload(toBase64(await squarePng(file)));
      value = { id: info.id };
      stored.value = info.id;
      say(info.id === saved ? '' : avatarCopy.unsaved);
      await paint();
      onChange();
    } catch (error) {
      say(avatarMessage(error), 'warn');
    } finally {
      button.disabled = false;
    }
  });
  return {
    node: fieldset,
    read: () => value ?? undefined,
    /** After a save: what the draft now holds is the saved picture. */
    markSaved: () => {
      saved = value?.id ?? null;
      stored.value = saved ?? '';
      say('');
    },
    refresh: () => void paint(),
  };
}
export const AVATAR_ERRORS: Record<string, string> = {
  AVATAR_TOO_LARGE: avatarCopy.tooBig,
  AVATAR_FORMAT: avatarCopy.type,
  AVATAR_INVALID: '这个文件无法读取，请换一张图片。',
  AVATAR_DIMENSIONS: '图片太小：至少 64×64。',
  AVATAR_UNAVAILABLE: '这个环境还不支持头像。',
  CHARACTER_DELETED: '角色已被删除。',
};
const avatarMessage = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code ?? '';
  return AVATAR_ERRORS[code] ?? avatarCopy.failed;
};
