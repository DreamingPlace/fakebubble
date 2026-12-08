export interface RecoveryPoint {
  version: 1;
  epoch: string;
  snapshotAt: number;
  restoredAt: number;
}
