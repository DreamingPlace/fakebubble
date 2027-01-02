import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import {
  BROADCAST_IMAGE_MAX_BYTES,
  BROADCAST_IMAGE_MAX_SIDE,
  inspectWebp,
} from '../../../packages/imaging/broadcast-image.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import type { BroadcastScope } from './web-broadcast-read.ts';
import { broadcastImagesInstalled } from './web-broadcast-schema.ts';

export const BROADCAST_CAPTION_CHARACTERS = 40;
const BASE64_MAX = Math.ceil(BROADCAST_IMAGE_MAX_BYTES / 3) * 4;
/** The image upload's body: the picture as base64, the caption and the JSON around them. */
export const BROADCAST_IMAGE_BODY_LIMIT = BASE64_MAX + 1024;
/** An upload no broadcast took is dropped after a day, like a voice take. */
const UNUSED_MS = 86_400_000;
/** A failed delete waits this long before the next try. */
const RETRY_MS = 300_000;

interface ImageRow {
  image_id: string;
  broadcast_id: string | null;
  caption: string;
  width: number;
  height: number;
  byte_length: number;
  sha256: string;
}

/** The body of an image's message: what the writer reads in the history, in place of the picture. */
export const broadcastImageLine = (caption: string) => `[图片：${caption}]`;

function checkedCaption(value: unknown) {
  ensure(typeof value === 'string', 'BROADCAST_CAPTION_INVALID');
  const caption = value.trim();
  ensure(
    caption.length > 0 && [...caption].length <= BROADCAST_CAPTION_CHARACTERS && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(caption),
    'BROADCAST_CAPTION_INVALID',
  );
  return caption;
}

/**
 * The image of a 广播: one private R2 object per broadcast, whoever it goes to. The bytes are never in a row. A row exists BEFORE its object
 * is written, so every object that can exist is known to the sweep (a bucket is never listed):
 *
 *   uploading -> staged -> attached -> erasing -> erased (or no row, when no broadcast names it)
 *
 * An object is deleted once nothing refers to it: an upload no broadcast took within a day, an image an edit replaced or removed, the
 * image of a cancelled broadcast, and the image of a sent one when no player's message refers to it any more.
 */
export class WebBroadcastImages {
  private readonly store: WebRuntimeStore;
  private readonly clock: Clock;
  private readonly nextId: () => string;
  constructor(store: WebRuntimeStore, clock: Clock, nextId: () => string) {
    this.store = store;
    this.clock = clock;
    this.nextId = nextId;
  }
  private reference(row: Pick<ImageRow, 'image_id' | 'byte_length' | 'sha256'>) {
    return {
      instanceId: this.store.instanceId,
      ownerId: 'broadcast',
      mediaId: row.image_id,
      kind: 'broadcast-media' as const,
      byteLength: row.byte_length,
      sha256: row.sha256,
    };
  }

  /** `authorize` is the caller's permission check; it runs again around each storage step. */
  async upload(memberId: string, input: { base64: unknown; caption: unknown }, authorize: () => void) {
    const media = this.store.providerAudio;
    ensure(media && broadcastImagesInstalled(this.store), 'BROADCAST_IMAGE_UNAVAILABLE');
    const caption = checkedCaption(input.caption);
    ensure(typeof input.base64 === 'string' && input.base64.length > 0, 'BROADCAST_IMAGE_INVALID');
    ensure(input.base64.length <= BASE64_MAX, 'BROADCAST_IMAGE_TOO_LARGE');
    const bytes = Buffer.from(input.base64, 'base64');
    ensure(bytes.toString('base64') === input.base64, 'BROADCAST_IMAGE_INVALID');
    ensure(bytes.length <= BROADCAST_IMAGE_MAX_BYTES, 'BROADCAST_IMAGE_TOO_LARGE');
    const size = inspectWebp(bytes);
    ensure(size, 'BROADCAST_IMAGE_INVALID');
    ensure(Math.max(size.width, size.height) <= BROADCAST_IMAGE_MAX_SIDE, 'BROADCAST_IMAGE_DIMENSIONS');
    const row = {
      image_id: this.nextId(),
      byte_length: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    const now = this.clock.now();
    this.store.run(
      `INSERT INTO web_broadcast_images(image_id,member_id,caption,width,height,byte_length,sha256,state,created_at,sweep_at)
      VALUES (?,?,?,?,?,?,?,'uploading',?,?)`,
      row.image_id,
      memberId,
      caption,
      size.width,
      size.height,
      row.byte_length,
      row.sha256,
      now,
      now + UNUSED_MS,
    );
    await media.stage(this.reference(row), bytes, async () => authorize());
    ensure(
      this.store.run(
        "UPDATE web_broadcast_images SET state='staged' WHERE image_id=? AND state='uploading'",
        row.image_id,
      ).changes === 1,
      'BROADCAST_IMAGE_STALE',
    );
    return { imageId: row.image_id, caption, ...size };
  }

  /** The image a broadcast carries, as the console shows it (never the bytes). */
  of(broadcastId: string) {
    if (!broadcastImagesInstalled(this.store)) return null;
    const row = this.store.get<ImageRow>('SELECT * FROM web_broadcast_images WHERE broadcast_id=?', broadcastId);
    return row ? { imageId: row.image_id, caption: row.caption, width: row.width, height: row.height } : null;
  }
  /** Gives a broadcast this image in place of the one it had, or none. Inside the caller's transaction. */
  set(broadcastId: string, imageId: string | null) {
    const held = this.of(broadcastId)?.imageId ?? null;
    if (held === imageId) return;
    if (held !== null)
      this.store.run(
        "UPDATE web_broadcast_images SET state='erasing',broadcast_id=NULL,sweep_at=? WHERE image_id=?",
        this.clock.now(),
        held,
      );
    if (imageId === null) return;
    ensure(broadcastImagesInstalled(this.store), 'BROADCAST_IMAGE_UNAVAILABLE');
    ensure(
      this.store.run(
        "UPDATE web_broadcast_images SET state='attached',broadcast_id=? WHERE image_id=? AND state='staged'",
        broadcastId,
        imageId,
      ).changes === 1,
      'BROADCAST_IMAGE_STALE',
    );
  }
  /** A cancelled broadcast keeps the caption in its record and loses the picture. Inside the caller's transaction. */
  drop(broadcastId: string) {
    if (!broadcastImagesInstalled(this.store)) return;
    this.store.run(
      "UPDATE web_broadcast_images SET state='erasing',sweep_at=? WHERE broadcast_id=? AND state='attached'",
      this.clock.now(),
      broadcastId,
    );
  }
  /** One delivered message refers to the image. Inside the delivery's transaction. */
  link(messageId: string, imageId: string, worldId: string, conversationId: string) {
    this.store.run(
      'INSERT INTO web_broadcast_image_messages(message_id,image_id,world_id,conversation_id) VALUES (?,?,?,?)',
      messageId,
      imageId,
      worldId,
      conversationId,
    );
  }

  /**
   * The picture for the PLAYER whose own message carries it; anyone else, and any other message or conversation, is NOT_FOUND.
   * `authorize` checks the session again after the storage read: a player may have left or been deleted meanwhile.
   */
  async readForPlayer(scope: BroadcastScope, messageId: string, imageId: string, authorize: () => void) {
    const find = () => {
      const row = broadcastImagesInstalled(this.store)
        ? this.store.get<ImageRow>(
            `SELECT i.* FROM web_broadcast_image_messages l JOIN web_broadcast_images i ON i.image_id=l.image_id
            JOIN web_broadcast_messages b ON b.message_id=l.message_id JOIN messages m ON m.id=l.message_id
            WHERE l.message_id=? AND l.image_id=? AND b.principal_id=? AND b.world_id=? AND b.conversation_id=?
              AND m.world_id=b.world_id AND m.conversation_id=b.conversation_id AND i.state='attached'`,
            messageId,
            imageId,
            scope.principalId,
            scope.worldId,
            scope.conversationId,
          )
        : undefined;
      ensure(row, 'NOT_FOUND');
      return row;
    };
    const row = find();
    ensure(this.store.providerAudio, 'MEDIA_FILE_UNAVAILABLE');
    return this.store.providerAudio.read(this.reference(row), async () => {
      authorize();
      find();
    });
  }

  /** The image of a sent broadcast that no player's message refers to: nobody can open it any more. */
  private static readonly UNREFERENCED = `state='attached'
    AND EXISTS(SELECT 1 FROM web_broadcasts b WHERE b.id=web_broadcast_images.broadcast_id AND b.state='sent')
    AND NOT EXISTS(SELECT 1 FROM web_broadcast_image_messages l WHERE l.image_id=web_broadcast_images.image_id)`;
  nextDue(now: number): number | null {
    if (!broadcastImagesInstalled(this.store)) return null;
    if (this.store.get(`SELECT 1 FROM web_broadcast_images WHERE ${WebBroadcastImages.UNREFERENCED} LIMIT 1`))
      return now;
    const at = this.store.get<{ at: number | null }>(
      "SELECT min(sweep_at) at FROM web_broadcast_images WHERE state IN ('uploading','staged','erasing')",
    )?.at;
    return at === null || at === undefined ? null : Math.max(now, at);
  }
  /** Deletes the objects nothing refers to. Idempotent; a failed delete keeps its row and is tried again later. */
  async sweep(limit = 4) {
    const now = this.clock.now();
    const media = this.store.providerAudio;
    if (!media || this.nextDue(now) !== now) return;
    // Marked before the first await, so that no broadcast can take an image whose object is being deleted.
    this.store.transaction(() => {
      this.store.run(
        "UPDATE web_broadcast_images SET state='erasing' WHERE state IN ('uploading','staged') AND sweep_at<=?",
        now,
      );
      this.store.run(
        `UPDATE web_broadcast_images SET state='erasing',sweep_at=? WHERE ${WebBroadcastImages.UNREFERENCED}`,
        now,
      );
    });
    for (const row of this.store.all<ImageRow>(
      "SELECT * FROM web_broadcast_images WHERE state='erasing' AND sweep_at<=? ORDER BY sweep_at,image_id LIMIT ?",
      now,
      limit,
    ))
      try {
        await media.remove(this.reference(row), async () => {
          ensure(
            this.store.get("SELECT 1 FROM web_broadcast_images WHERE image_id=? AND state='erasing'", row.image_id),
            'MEDIA_INTEGRITY_ERROR',
          );
        });
        if (row.broadcast_id === null)
          this.store.run('DELETE FROM web_broadcast_images WHERE image_id=?', row.image_id);
        else this.store.run("UPDATE web_broadcast_images SET state='erased' WHERE image_id=?", row.image_id);
      } catch (error) {
        this.store.run(
          "UPDATE web_broadcast_images SET sweep_at=? WHERE image_id=? AND state='erasing'",
          this.clock.now() + RETRY_MS,
          row.image_id,
        );
        console.error(
          JSON.stringify({
            event: 'web_broadcast_image_sweep_failed',
            code: error instanceof DomainError ? error.code : 'ERROR',
          }),
        );
      }
  }
}
