import type { FishModel } from './audio.ts';

/** Names of the two voice models the owner can choose between (模型与价格 → 语音模型). */
export const VOICE_MODEL_LABELS: Readonly<Record<'s3-pro' | 'drama-3', string>> = Object.freeze({
  's3-pro': 'S3 Pro',
  'drama-3': 'Drama 3',
});
export interface VoiceModelOption {
  id: FishModel;
  label: string;
  /** What the budget reserves per UTF-8 byte for this model, in micro-USD (= USD per million bytes); null while no price row is in force. */
  microsPerByte: number | null;
}
export interface VoiceModelView {
  /** The model every voice that is not pinned speaks with. */
  current: FishModel;
  /** True while the owner has never chosen: the default is in force. */
  unset: boolean;
  options: VoiceModelOption[];
  /** When and by whom (the administrator's label, never an id) the live choice was set; null while unset. */
  changedAt: number | null;
  changedBy: string | null;
  /** False on a database that has not run the setting's step: the console cannot change it. */
  available: boolean;
}
export interface VoiceModelSaveResult extends VoiceModelView {
  duplicate: boolean;
}
