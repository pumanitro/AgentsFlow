// What one voice session leaves for the next. A dropped link, or a call a few
// minutes later, continues the conversation instead of starting an empty one.
// Kept in memory only: spoken words are never written to disk here.

import type { LedgerEntry } from './ledger';

export interface Task { conversationId: string; title: string; outcome: string | null }
export interface HistoryLine { role: 'user' | 'assistant'; text: string }
export interface Carry { at: number; turns: number; history: HistoryLine[]; pending: LedgerEntry[]; tasks: Task[] }

/** After this long a new call is a new conversation. */
export const CARRY_MS = 30 * 60_000;
const HISTORY_LINES = 40;
const HISTORY_CHARS = 6_000;

export interface History { add(speaker: 'user' | 'assistant' | 'typed', text: string): void; lines(): HistoryLine[] }

export function createHistory(before: HistoryLine[] = []): History {
  let lines = before.map((l) => ({ ...l }));
  return {
    add(speaker, text) {
      const role = speaker === 'assistant' ? 'assistant' : 'user';
      const last = lines[lines.length - 1];
      if (last?.role === role && speaker !== 'typed') last.text += text; else lines.push({ role, text });
      if (lines.length > HISTORY_LINES * 2) lines = lines.slice(-HISTORY_LINES);
    },
    lines() {
      const out: HistoryLine[] = [];
      let chars = 0;
      for (const l of lines.slice(-HISTORY_LINES).reverse()) {
        const text = l.text.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        chars += text.length;
        if (chars > HISTORY_CHARS) break;
        out.unshift({ role: l.role, text });
      }
      return out;
    },
  };
}
