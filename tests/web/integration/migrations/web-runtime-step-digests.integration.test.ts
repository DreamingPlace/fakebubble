import assert from 'node:assert/strict';
import test from 'node:test';
import { localRuntime } from '../../../cloudflare/runtime.ts';
import type { Started } from '../../fixtures/runtime-steps-golden.ts';

/**
 * Every runtime step's marker holds the sha-256 it has held since the step shipped. A digest is the step's identity: a changed one
 * would stop every database that has run it (the step's STOP code), so a refactor of how steps hash and verify must leave each
 * constant where it is. Each entry is a marker table and the digests of its rows in version order (a versioned step has three).
 * Read from a start of the Cloudflare runtime with BYOK on, which installs every step.
 */
const PINNED: Record<string, readonly string[]> = {
  web_review_model_schema: ['edbe0f8726ae038650fa6e93e7dd475b6b12deb79def602121f79dbee7278c1a'],
  web_byok_schema: ['b5b81cc51f3a1c1494e6beece5f8b1806706632529a5ff006bd96ee346414a19'],
  web_model_refusal_schema: ['a5a8edb08c833c913df1cc33095a80a7b3b2aa0c887a086bd36ab20647a02c2b'],
  web_turn_schema: ['cbbe8c8d0612026d3df94bff1b35642d92e3d5227e2f90a2deaa801eec4906c6'],
  web_feedback_schema: ['3cc5eed19c4da1d11b6704412166c64195405ed8acd7fc7e229da1dcc0a8c080'],
  web_admin_schema: ['2d651b0994b3692fe98513df29a1ff34264b42205df2647d8988cb8505177ea1'],
  web_writer_schema: [
    '04292d5abb2a3b907a9e48fff5e367af6e1d63c8592cbe0c1abffc41e2e255ff',
    'd65ade6d57c07b690c1fe9897aedb0fbac290d4784b76f526f87d2940a6aebae',
    '7ec9203b1807de7acfedefa83fdfc6849944ffc4f557e7665206e9542af75101',
  ],
  web_natural_writer_schema: ['67b468a39bfc912a646ff83e93b58ebb32604632612b3913a71afc26eb270da8'],
  web_voice_model_schema: ['30839601ef4ad5e0931640b448f5d4515a411632c17cb613e8f53561c62f2ede'],
  web_unknown_calls_schema: ['eed3f0f6d6370b74fff71c605a108cc6a3babb40508e90b5086fefa70945ce81'],
  web_meme_schema: ['b7adb61e5d0e59646233c14b6a57bc674842d9ce2057247336acee8a3e31fa67'],
  web_memelib_schema: ['68fb799d2d69cc3bed2ec6048bbd6c1b3c9987f0bbb442e022aa76b01cedf545'],
  web_cast_docs_schema: ['c5f1c7624dd2bbe2fe04de7c2772783e963129988b53c5c1aa66e53cd271f535'],
  web_cast_history_schema: ['d444e582e2c0fc40d83de6e83c8fd87c5a311ee036ea97893a13717174261508'],
  web_cost66_schema: ['1a39630073ff11e14a6f36fcf7688488f62e49d697b773b372cbc774812c3875'],
  web_cost66b_schema: ['02c02440d6b9fad86c1dfa73a98d90b95ce72410a133f8f470a83dfc41843a40'],
  web_reply_ends_schema: ['f97973084509b21011e1f4237b22d7ae30f6b3df4068b080fdace23fafbf3994'],
  web_character_schema: [
    '40c2d9150ec283ead3316dc29efc294d4761c36d0ba66a3a7046665d90e0f5dc',
    '9100b5417c2cd3237335d3d533bbfd729de9aa6d40ac645da8f1c952fe10b688',
    'f042e212552143280ee0da060266399b92e6f24e87f71452a748e273e84d4624',
  ],
  web_welcome_schema: ['5833f40d0da69ee1067a0bf1375e7be34b4d19954885ac55a79bb7c274d75814'],
  web_character_material_schema: ['c5eaf0fbc23b6d225b40eb5b4857e025f24ce14f28765d369fdeb72ab815efb5'],
  web_character_deletion_schema: ['784fca483504e31814ecb82a1bd4d483ac10851c00f1fc3e44cf81dcec132e1c'],
  web_conversation_deletion_schema: ['92834cb42fc66d5cef284000106331c0140d3ba185f9f00daf01118b2b9d9cf5'],
  web_chat_reset_schema: ['e20f7253334031de3695bb08a7c633627a0d88b3ea70800a73a0d9a78814a217'],
  web_groups_schema: ['9c37b5b52fcb0d84e6f3a3a81ea606e5ebeabbaa117745c006424a8ad0da06b0'],
  web_group_events_schema: ['a9ffafa79e3355c54c63384f1492df282a43b2f0bffd5e02780d483b6ff8e836'],
  web_group_renames_schema: ['48b60f13c93dd71e5d067fac4fa44bd145d18549b39a4fa85e5030a12c033706'],
  web_group_settings_schema: ['fb004d3a2e3c894bd053974858e4b9d5a283e755e4ba2c01eaa8d274398221f6'],
  web_group_turns_schema: ['432d2cdfa53a090af55d8562f37e415fa93880826765650fbb4c2d611de73682'],
  web_group_replies_schema: ['2de37dfc5dec18945835165970fc33dfc93170b49b38219289772ced87146f8e'],
  web_avatar_schema: ['c8ea29c3622751d2332cdaf540b3fe35074ebad68127bde37187d69ea0ea5935'],
  web_broadcast_schema: ['1508f562a67aef6bb6a0106f814529316213ec03fd31e3dfa1b8f6c3bcb3c6df'],
  web_broadcast_image_schema: ['d2555b9fd38b0dfcae0519ee1d17f7575ccbc963f2e704396c829fc3fd8c3d2c'],
  web_share_schema: ['6d41de56c2710f81c22fd2e98c1dcb314a11f72a941adb444020b7de5803f374'],
  web_clip_takes_schema: ['da9734f02943d667ee3e29a1f009974124b92ac36b9cb861d87c6ea26c2434b1'],
  web_profile_schema: ['e06181cae6ba5493774e2e1da1c2dbf57a129decb9a998b7260f5df6361f15e7'],
  web_availability_schema: ['017763bb1f965d3a7ae5c5ff2d225ce4621f7dd602c247803b8f119ae0b7bc1e'],
  web_cocreation_marks_schema: ['6297218da35e23411ee9c0cdc263dc2b5e52bb073eda0d2a9a1741d6da949f99'],
  web_cocreation_relation_schema: ['7f9b0bc500dec9aeb103d105d9eabbf3224f11609908cb2a50d7b66ddd6046db'],
  web_cocreation_wording_schema: ['e5e86f148906cfdf57829c06d367d5979a81ac05e966398e10bdacb58c631d7c'],
  web_cocreation_worldbg_schema: ['a7697d007281b0118255719b94f4d3cc15f8710d1eedbd864941ffc3676b69b1'],
  web_card_tidy_schema: ['8dcd76113abd12ea1fa2401e408b744c360a8a9a4a76ba0549af95dc724e9ee3'],
  web_card_desk_schema: ['04662913c7fcb12061073ca45eb86e4c2d7b0316d4ef7a0ad8f830930787e483'],
  web_character_preview_schema: ['1dad662502c7c29e52353fa73fee5180500f7238eb859e1840ad9ebb7943cc37'],
  web_preview_draft_model_schema: ['ca4056361afc1390dea2fc6153edf4843556c1aad91c1e3190d8831f0838f9cb'],
  web_owner_ops_schema: ['51e3a7cebbef901c5b23b5dc02cb2e24f196ad41acfa6d07287a6cc1b1f03c85'],
  web_rehearsal_schema: ['1255476c9d3fca1a8fd9beb6382645d0e05efa7bfd35700b2ed748005753ee1b'],
  web_rehearsal_erase_schema: ['7e0734049e830dd95f090d778d9fa5fb8007eb43e0e22a15171771f1a8cd7f96'],
  web_review_compare_schema: ['de15ecbaa4b636a97b5504dcba4d83d59c72e2cc87869f8a4e2448d9c504e20e'],
  web_speech_admin_schema: ['51600517a09b541b9b6701acc6d1d86ba04ee1d65c225253e12665c8b54ed56e'],
};

test('every marker table of the business object holds its pinned digest', async (t) => {
  const runtime = localRuntime(
    t,
    'tests/web/fixtures/cloudflare-runtime-steps-worker.ts',
    { STATE: 'WebRuntimeStepsFixture' },
    ['MEDIA'],
  );
  const started = await runtime.call<Started>('/start?byok=on');
  const found: Record<string, string[]> = {};
  for (const [marker, rows] of Object.entries(started.markers)) {
    assert.deepEqual(
      rows.map((row) => row.version),
      rows.map((_, at) => at + 1),
      `${marker}: versions 1..n`,
    );
    found[marker] = rows.map((row) => String(row.sha256));
  }
  assert.deepEqual(found, PINNED);
});
