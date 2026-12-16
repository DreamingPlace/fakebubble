export interface VoiceBinding {
  profileId: string;
  version: number;
  speed: number;
  /** Per-character channel preference, not voice identity. Omitted legacy bindings retain voice-only delivery. */
  messageProbability?: number;
  /** the Fish voice id typed in the 声音 form. Absent on legacy and derived bindings. */
  referenceId?: string;
}
