import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  MAX_EXTRA_DIRS_PER_CONVERSATION,
  normalizeExtraDirPath,
  type ExtraDirAddResult,
} from '../api/extra-dirs';

type PersistedExtraDirsFile = {
  version: '1';
  byConversation: Record<string, string[]>;
};

const STORE_FILENAME = 'conversation-extra-dirs.json';

/**
 * Sohbet başına bağlanan ek klasörleri sürümlü JSON dosyasında saklar.
 * Ana süreçte yaşar; `dataDirectory` verilmezse yalnızca bellekte çalışır (testler için).
 */
export class ConversationExtraDirsStore {
  private readonly filePath: string | null;
  private readonly byConversation = new Map<string, string[]>();
  private readonly verifyLocalDir: (dirPath: string) => boolean;

  constructor(options?: {
    dataDirectory?: string;
    verifyLocalDir?: (dirPath: string) => boolean;
  }) {
    this.filePath = options?.dataDirectory ? join(options.dataDirectory, STORE_FILENAME) : null;
    this.verifyLocalDir =
      options?.verifyLocalDir ??
      ((dirPath) => {
        try {
          return existsSync(dirPath) && statSync(dirPath).isDirectory();
        } catch {
          return false;
        }
      });
    this.load();
  }

  list(conversationId: string): string[] {
    return [...(this.byConversation.get(conversationId) ?? [])];
  }

  add(
    conversationId: string,
    rawPath: string,
    options?: { skipLocalCheck?: boolean }
  ): ExtraDirAddResult {
    const normalized = normalizeExtraDirPath(rawPath, homedir());
    const current = this.list(conversationId);
    if (!normalized) {
      return {
        dirs: current,
        added: false,
        error: 'Geçerli bir tam klasör yolu girin (ör. /Users/selim/Proje).',
      };
    }

    if (current.includes(normalized)) {
      return { dirs: current, added: false };
    }

    if (current.length >= MAX_EXTRA_DIRS_PER_CONVERSATION) {
      return {
        dirs: current,
        added: false,
        error: `Tek sohbette en fazla ${MAX_EXTRA_DIRS_PER_CONVERSATION} ek klasör bağlanabilir.`,
      };
    }

    if (!options?.skipLocalCheck && !this.verifyLocalDir(normalized)) {
      return {
        dirs: current,
        added: false,
        error: 'Belirtilen klasör bulunamadı veya erişilemiyor.',
      };
    }

    const next = [...current, normalized];
    this.byConversation.set(conversationId, next);
    this.save();
    return { dirs: next, added: true };
  }

  remove(conversationId: string, rawPath: string): string[] {
    const normalized = normalizeExtraDirPath(rawPath, homedir()) ?? rawPath.trim();
    const current = this.byConversation.get(conversationId);
    if (!current || current.length === 0) return [];
    const next = current.filter((dir) => dir !== normalized && dir !== rawPath);
    if (next.length === 0) {
      this.byConversation.delete(conversationId);
    } else {
      this.byConversation.set(conversationId, next);
    }
    this.save();
    return next;
  }

  deleteConversation(conversationId: string): void {
    if (!this.byConversation.delete(conversationId)) return;
    this.save();
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedExtraDirsFile>;
      if (parsed.version !== '1' || !parsed.byConversation || typeof parsed.byConversation !== 'object') {
        return;
      }
      for (const [conversationId, dirs] of Object.entries(parsed.byConversation)) {
        if (!Array.isArray(dirs)) continue;
        const clean: string[] = [];
        for (const dir of dirs) {
          if (typeof dir !== 'string') continue;
          const norm = normalizeExtraDirPath(dir, homedir());
          if (norm && !clean.includes(norm)) clean.push(norm);
          if (clean.length >= MAX_EXTRA_DIRS_PER_CONVERSATION) break;
        }
        if (clean.length > 0) {
          this.byConversation.set(conversationId, clean);
        }
      }
    } catch {
      // Bozuk dosya başlangıcı engellemesin; boş devam et.
    }
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: PersistedExtraDirsFile = {
        version: '1',
        byConversation: Object.fromEntries(this.byConversation.entries()),
      };
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmp, this.filePath);
    } catch {
      // Disk hatası konuşma akışını kırmasın.
    }
  }
}
