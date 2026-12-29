import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import type { RehearsalColumn } from '../../../packages/contracts/web-rehearsal.ts';
import { textPolicyHashFor } from '../generation/text-generation-policy.ts';
import { readNaturalWriter } from '../generation/web-natural-writer.ts';
import { readWriter } from '../generation/web-writer-setting.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * How players' replies are written: 回复写法 plus 自然度新版. A 单次预演 freezes it when it starts, and publish takes a 预演 as proof
 * only while it is still the live one, so a version is always proven in the style players get.
 */
export type ReplyStyle = Pick<RehearsalColumn, 'writer' | 'profile' | 'memes'> & { naturalWriter: boolean };

/** The style a one-to-one reply would freeze now. 自然度新版 has a path only on 新+档案 and 新+档案+梗: elsewhere it changes nothing. */
export function liveReplyStyle(store: Pick<BusinessStore, 'get'>): ReplyStyle {
  const choice = readWriter(store);
  const memes = choice === 'v8m',
    profile = memes || choice === 'v8p';
  return {
    writer: choice === 'v7' ? 'v7' : 'v8',
    profile,
    memes,
    naturalWriter: profile && readNaturalWriter(store),
  };
}

/**
 * Whether a stored 预演 request is in the live style, under this build's prompts. The flags are compared one by one because the policy
 * hash does not name 自然度新版. What the 网络梗 library matched (`memeHits`) is not style: switching entries keeps a proof.
 */
export function inLiveStyle(store: Pick<BusinessStore, 'get'>, promptHash: string, request: TextGenerationRequest) {
  const live = liveReplyStyle(store);
  return (
    (request.writer ?? 'v7') === live.writer &&
    (request.writerProfile === true) === live.profile &&
    (request.writerMemes === true) === live.memes &&
    (request.naturalWriter === true) === live.naturalWriter &&
    promptHash === textPolicyHashFor(request)
  );
}
