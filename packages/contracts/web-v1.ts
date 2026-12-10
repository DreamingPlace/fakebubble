export type WebOperationStatus =
  | 'queued'
  | 'text_running'
  | 'text_ready'
  | 'audio_pending'
  | 'audio_running'
  | 'ready_to_publish'
  | 'published'
  | 'retryable_failed'
  | 'failed'
  | 'cancelled'
  | 'unknown';
export type WebAudioStatus = 'pending' | 'generating' | 'ready' | 'failed' | 'unknown';
export type WebErrorCode =
  | 'INVALID_REQUEST'
  | 'IDEMPOTENCY_CONFLICT'
  | 'TRIAL_EXHAUSTED'
  | 'TRIAL_CHARACTER_LOCKED'
  | 'GUEST_CHARACTER_LOCKED'
  | 'QUEUE_FULL'
  | 'WEB_DAILY_LIMIT_REACHED'
  | 'REGION_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'SESSION_EXPIRED'
  | 'OPERATION_EXPIRED'
  | 'OPERATION_UNKNOWN'
  | 'VOICE_UNAVAILABLE'
  | 'READ_ONLY_ARCHIVE'
  | 'NOT_FOUND'
  | 'INVALID_CURSOR'
  | 'MEMORY_CONFLICT'
  | 'INTERNAL_ERROR';

export interface WebTheme {
  themeVersion: number;
  pageBackground: string;
  sourceColor: string | null;
  resolvedColor: string;
  adjustment: number | null;
  approved: boolean;
  cardSurface: string;
  messageSurface: string;
  inputSurface: string;
  textColor: string;
  border: string;
  shadow: string;
}
