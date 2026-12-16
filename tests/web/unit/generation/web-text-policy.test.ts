import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { protocolFingerprint } from '../../../../apps/server/generation/accepted-text-protocol.ts';
import { PROMPTS_V7 } from '../../../../apps/server/generation/prompts.generated.ts';
import { textPromptHash } from '../../../../apps/server/generation/accepted-text-prompt.ts';
import {
  createTextGenerationPolicy,
  textPolicyHash,
} from '../../../../apps/server/generation/text-generation-policy.ts';

// Stored preview and publication approvals embed these hashes. The prompt hash covers every prompts/v7 file.
// Pin the player channel, chat boundaries, persona voice and the character's own clock, not the player's.
// The review protocol includes importance, memoryId and factOps. A rewrite accepts with replacementBubbles;
// rejection has no replacement. Voice drafts allow soundCue on utterance and afterthoughts, never on replacements.
// profileFacts are facts and boundaries are rules: even with a cast, leaking 隐藏知识 requires a rewrite.
const POLICY_HASH = 'c0618605d181d90dbf3aef863ef1d043985495b820b7f75459d90daa0fff997f';
const PROMPT_HASH = 'c5f8018e564754d8f1fd968388fd1b6c164d231e94dc5add9df67460292ab7fa';
const FINGERPRINT_DIGEST = 'b753fb4057ca9e8a63884d5db6d29c7055c957202ede44759f13635619f1dae8';

test('accepted-v7 policy hash, prompt hash and protocol fingerprint are pinned', () => {
  const policy = createTextGenerationPolicy();
  assert.equal(textPolicyHash(), POLICY_HASH);
  assert.equal(policy.textProtocol, 'accepted-v7');
  assert.equal(policy.protocolVersion, 'strict_draft_audit_v7_spoken_turn');
  assert.equal(policy.promptHash, PROMPT_HASH);
  assert.equal(createHash('sha256').update(JSON.stringify(protocolFingerprint())).digest('hex'), FINGERPRINT_DIGEST);
});

test('accepted-v7 resolved policy keeps its exact serialized shape and key order', () => {
  assert.equal(
    JSON.stringify(createTextGenerationPolicy()),
    `{"provider":"deepseek","endpoint":"https://api.deepseek.com/beta/chat/completions","textProtocol":"accepted-v7","protocolVersion":"strict_draft_audit_v7_spoken_turn","promptHash":"${PROMPT_HASH}","timeoutMs":90000,"stages":{"draft":{"model":"deepseek-flash","thinking":{"type":"disabled"},"tool_choice":"required-output-tool","stream":false,"max_tokens":4096},"review":{"model":"deepseek-v4-pro","thinking":{"type":"disabled"},"tool_choice":"required-output-tool","stream":false,"max_tokens":4096}}}`,
  );
});

test('the removed textProtocol option cannot select another protocol', () => {
  const policy = createTextGenerationPolicy({ textProtocol: 'experimental-v10' } as never);
  assert.equal(policy.textProtocol, 'accepted-v7');
  assert.equal(textPolicyHash({ textProtocol: 'experimental-v10' } as never), POLICY_HASH);
});

test('the prompt hash covers every prompts/v7 block, including the voice tasks', () => {
  const base = textPromptHash();
  for (const name of Object.keys(PROMPTS_V7)) {
    assert.notEqual(
      textPromptHash({ ...PROMPTS_V7, [name]: `${PROMPTS_V7[name as keyof typeof PROMPTS_V7]}x` }),
      base,
      name,
    );
  }
});
