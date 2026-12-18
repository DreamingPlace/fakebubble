import type { FishModel } from '../../../packages/contracts/audio.ts';
import type { BusinessStore } from '../../../apps/server/platform/store-contract.ts';
import { installVoiceModelSetting, writeVoiceModel } from '../../../apps/server/generation/web-voice-model-setting.ts';

/** The owner's 语音模型 choice, set the way the console sets it (the table is installed as at business-object start). */
export function chooseSiteVoiceModel(store: BusinessStore, model: FishModel, now = 1) {
  installVoiceModelSetting(store);
  writeVoiceModel(store, now, 'fixture-owner', model);
}
