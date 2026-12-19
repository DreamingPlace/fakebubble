import type { SpeechClip } from '../../../services/speech-admin-api.ts';

/** Plays one audio URL; resolves when it ends or when `signal` aborts. */
export const playUrl = (url: string, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const audio = new Audio(url);
    const stop = () => {
      audio.pause();
      resolve();
    };
    signal.addEventListener('abort', stop, { once: true });
    audio.addEventListener('ended', () => resolve(), { once: true });
    audio.addEventListener('error', () => reject(new Error('AUDIO_PLAY_FAILED')), { once: true });
    void audio.play().catch(reject);
  });

/**
 * Object URLs for admin clips. The bytes are fetched once per clip and checked against the sha256 the server listed before they are
 * handed to the player, so a clip that does not match is never played. `dispose` revokes every URL.
 */
export function clipUrls(fetchAudio: (callId: string) => Promise<{ base64: string }>) {
  const urls = new Map<string, string>();
  return {
    async urlOf(clip: Pick<SpeechClip, 'callId' | 'sha256'>) {
      const known = urls.get(clip.callId);
      if (known) return known;
      const audio = await fetchAudio(clip.callId);
      const bytes = Uint8Array.from(atob(audio.base64), (c) => c.charCodeAt(0));
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      if (digest !== clip.sha256) throw new Error('AUDIO_HASH_MISMATCH');
      const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      urls.set(clip.callId, url);
      return url;
    },
    dispose() {
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    },
  };
}
