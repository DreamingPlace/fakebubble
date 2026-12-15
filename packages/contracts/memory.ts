export interface MemoryCorrection {
  id: string;
  memoryId: string;
  topicKey: string;
  revision: number;
  summary: string;
  reason: string;
  evidenceMessageIds: string[];
  recordedAt: number;
  source: 'player_correction';
}
