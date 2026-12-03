import { create } from 'zustand';
import type { AssistantCompanionPet } from '../api';
import type { KittenMood } from './kitten-moods';

/** 内置小猫也是同一套数据结构，页面上不用为两种来源写两套分支。 */
export const BUILTIN_COMPANION_PET: AssistantCompanionPet = {
  id: 'builtin',
  name: '内置小猫',
  source: 'builtin',
  columns: 8,
  rows: 9,
  frameCounts: [6, 8, 8, 4, 5, 8, 6, 6, 6],
};

/**
 * Codex Pet 8×9 atlas 的行序（codexpets.net 实测）：
 * idle / run-right / run-left / waving / jumping / failed / waiting / running / review。
 * 主会话心情映射到最接近的一行动画；帧数优先用宠物包 validation.json 里的实际 used cells。
 */
const PET_MOOD_ROW: Record<KittenMood, { row: number; frames: number }> = {
  idle: { row: 0, frames: 6 },
  curious: { row: 0, frames: 6 },
  sleepy: { row: 0, frames: 6 },
  night: { row: 0, frames: 6 },
  thinking: { row: 7, frames: 6 },
  busy: { row: 7, frames: 6 },
  delegating: { row: 7, frames: 6 },
  tidying: { row: 8, frames: 6 },
  reviewing: { row: 8, frames: 6 },
  waiting: { row: 6, frames: 6 },
  alert: { row: 6, frames: 6 },
  error: { row: 5, frames: 8 },
  sad: { row: 5, frames: 8 },
  happy: { row: 3, frames: 4 },
  celebrating: { row: 4, frames: 5 },
};

export function petFrame(pet: AssistantCompanionPet, mood: KittenMood) {
  const spec = PET_MOOD_ROW[mood] ?? PET_MOOD_ROW.idle;
  const reported = pet.frameCounts?.[spec.row];
  const frames = Number.isFinite(reported) && reported! > 0
    ? Math.min(8, Math.max(1, Math.round(reported!)))
    : spec.frames;
  return { row: spec.row, frames };
}

type CompanionPetStore = {
  active: AssistantCompanionPet;
  setActive(pet?: AssistantCompanionPet | null): void;
};

export const useCompanionPetStore = create<CompanionPetStore>(set => ({
  active: BUILTIN_COMPANION_PET,
  setActive: pet => {
    const next = pet?.source === 'custom' && pet.spriteUrl ? pet : BUILTIN_COMPANION_PET;
    set(state => state.active.id === next.id && state.active.spriteUrl === next.spriteUrl && state.active.name === next.name
      ? state
      : { active: next });
  },
}));

export const useActiveCompanionPet = () => useCompanionPetStore(store => store.active);
