/**
 * 回复写法. 'v7' is 旧, 'v8' is 新 (the plain-text writer).
 * 'v8p' is 新+档案: 新 plus the character's own 核心卡 and examples (the 多轮预演 column's path: same pins, same policy hash).
 */
export type WriterLine = 'v7' | 'v8';
/** 'v8m' is 新+档案+梗: 新+档案 plus the matched internet-meme meanings and the selected cast context. */
export type WriterChoice = WriterLine | 'v8p' | 'v8m';
export const WRITER_CHOICES: readonly WriterChoice[] = ['v7', 'v8', 'v8p', 'v8m'];
export const isWriterChoice = (value: unknown): value is WriterChoice =>
  value === 'v7' || value === 'v8' || value === 'v8p' || value === 'v8m';
export interface WriterSettingView {
  writer: WriterChoice;
  /** Whether the game's data lets the console change it (false on a database without the table). */
  available: boolean;
}
export interface WriterSaveResult extends WriterSettingView {
  duplicate: boolean;
}

/** 自然度新版 (实验): an extra switch on 新+档案 and 新+档案+梗. Any administrator may read it; only the owner changes it. */
export const NATURAL_WRITER_WRITERS: readonly WriterChoice[] = ['v8p', 'v8m'];
export interface NaturalWriterView {
  enabled: boolean;
  /** The 回复写法 in force now: the switch takes effect only on 新+档案 and 新+档案+梗. */
  writer: WriterChoice;
  /** Whether this administrator may change it (the owner). */
  canChange: boolean;
}
export interface NaturalWriterSaveResult {
  enabled: boolean;
  duplicate: boolean;
}
