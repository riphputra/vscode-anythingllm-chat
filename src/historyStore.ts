import * as vscode from 'vscode';
import { Logger } from './logger';
import type { ChatMessage, ChatSession } from './types';

/**
 * Chat history persistence to VS Code globalState.
 *
 * - One active session per workspace and AnythingLLM thread
 * - Auto-saves on every new message
 * - Multi-turn context: sends the last N messages to the LLM as history
 * - Supports pin / bookmark
 * - Supports export to Markdown / JSON
 */

const STORAGE_KEY_PREFIX = 'anythingllm.chatHistory.';
const ACTIVE_SESSION_KEY_PREFIX = 'anythingllm.activeSession.';
const MAX_SESSIONS_PER_WORKSPACE = 5;
const MAX_MESSAGES_PER_SESSION = 200;
const MAX_CONTEXT_MESSAGES = 10; // Last N messages sent as multi-turn context

export class HistoryStore {
  constructor(private context: vscode.ExtensionContext) {}

  // ─────────────────────────────────────────────────────────────────────────────
  // Session management
  // ─────────────────────────────────────────────────────────────────────────────

  private threadSuffix(threadSlug: string): string {
    return threadSlug === 'default' ? '' : `.${encodeURIComponent(threadSlug)}`;
  }

  private sessionKey(workspaceSlug: string, threadSlug: string): string {
    return `${STORAGE_KEY_PREFIX}${workspaceSlug}${this.threadSuffix(threadSlug)}`;
  }

  private activeKey(workspaceSlug: string, threadSlug: string): string {
    return `${ACTIVE_SESSION_KEY_PREFIX}${workspaceSlug}${this.threadSuffix(threadSlug)}`;
  }

  /**
   * Get or create active session for a workspace.
   */
  async getOrCreateSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession> {
    const activeId = this.context.globalState.get<string | undefined>(this.activeKey(workspaceSlug, threadSlug));
    const sessions = await this.listSessions(workspaceSlug, threadSlug);

    if (activeId) {
      const existing = sessions.find((s) => s.id === activeId);
      if (existing) return existing;
    }

    // Create new session
    const session: ChatSession = {
      id: this.generateId(),
      workspaceSlug,
      threadSlug,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      title: 'New Chat',
      messages: [],
    };
    sessions.unshift(session);
    await this.saveSessions(workspaceSlug, threadSlug, sessions);
    await this.setActiveSession(workspaceSlug, session.id, threadSlug);
    return session;
  }

  /**
   * Start a brand new session (clearing active).
   */
  async newSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession> {
    const session: ChatSession = {
      id: this.generateId(),
      workspaceSlug,
      threadSlug,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      title: 'New Chat',
      messages: [],
    };
    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    sessions.unshift(session);
    // Trim old sessions
    const trimmed = sessions.slice(0, MAX_SESSIONS_PER_WORKSPACE);
    await this.saveSessions(workspaceSlug, threadSlug, trimmed);
    await this.setActiveSession(workspaceSlug, session.id, threadSlug);
    return session;
  }

  async listSessions(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession[]> {
    return this.context.globalState.get<ChatSession[]>(this.sessionKey(workspaceSlug, threadSlug), []);
  }

  async setActiveSession(workspaceSlug: string, sessionId: string, threadSlug = 'default'): Promise<void> {
    await this.context.globalState.update(this.activeKey(workspaceSlug, threadSlug), sessionId);
  }

  private async saveSessions(workspaceSlug: string, threadSlug: string, sessions: ChatSession[]): Promise<void> {
    await this.context.globalState.update(this.sessionKey(workspaceSlug, threadSlug), sessions);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Message management
  // ─────────────────────────────────────────────────────────────────────────────

  async addMessage(workspaceSlug: string, message: ChatMessage, threadSlug = 'default'): Promise<void> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    session.messages.push(message);
    session.updatedAt = Date.now();

    // Auto-title from first user message
    if (session.title === 'New Chat' && message.role === 'user') {
      session.title = message.content.slice(0, 60) + (message.content.length > 60 ? '...' : '');
    }

    // Trim if exceeds max
    if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
      session.messages = session.messages.slice(-MAX_MESSAGES_PER_SESSION);
    }

    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
      await this.saveSessions(workspaceSlug, threadSlug, sessions);
    }
  }

  async updateMessage(
    workspaceSlug: string,
    messageId: string,
    patch: Partial<ChatMessage>,
    threadSlug = 'default'
  ): Promise<void> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    const idx = session.messages.findIndex((m) => m.id === messageId);
    if (idx >= 0) {
      session.messages[idx] = { ...session.messages[idx], ...patch };
      const sessions = await this.listSessions(workspaceSlug, threadSlug);
      const sIdx = sessions.findIndex((s) => s.id === session.id);
      if (sIdx >= 0) {
        sessions[sIdx] = session;
        await this.saveSessions(workspaceSlug, threadSlug, sessions);
      }
    }
  }

  async togglePin(workspaceSlug: string, messageId: string, threadSlug = 'default'): Promise<boolean> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    const msg = session.messages.find((m) => m.id === messageId);
    if (!msg) return false;
    msg.pinned = !msg.pinned;
    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
      await this.saveSessions(workspaceSlug, threadSlug, sessions);
    }
    return !!msg.pinned;
  }

  async clearSession(workspaceSlug: string, threadSlug = 'default'): Promise<void> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    // Keep bookmarks visible without replaying their pre-reset content.
    session.messages = session.messages
      .filter((m) => m.pinned)
      .map((m) => ({ ...m, excludeFromContext: true }));
    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
      await this.saveSessions(workspaceSlug, threadSlug, sessions);
    }
  }

  /**
   * Get the most recent N messages for multi-turn context.
   * Excludes system messages and only returns those with content.
   */
  async getMultiTurnContext(
    workspaceSlug: string,
    n: number = MAX_CONTEXT_MESSAGES,
    threadSlug = 'default'
  ): Promise<ChatMessage[]> {
    const session = await this.getOrCreateSession(workspaceSlug, threadSlug);
    return session.messages
      .filter((m) => !m.excludeFromContext && m.role !== 'system' && (m.content || m.toolCalls))
      .slice(-n);
  }

  /**
   * Get full session including pinned messages.
   */
  async getSession(workspaceSlug: string, threadSlug = 'default'): Promise<ChatSession | undefined> {
    const sessions = await this.listSessions(workspaceSlug, threadSlug);
    const activeId = this.context.globalState.get<string | undefined>(this.activeKey(workspaceSlug, threadSlug));
    return sessions.find((s) => s.id === activeId);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Export
  // ─────────────────────────────────────────────────────────────────────────────

  async exportToMarkdown(workspaceSlug: string, threadSlug = 'default'): Promise<string> {
    const session = await this.getSession(workspaceSlug, threadSlug);
    if (!session) return '_(no session)_';

    const lines: string[] = [];
    lines.push(`# AnythingLLM Chat Export`);
    lines.push('');
    lines.push(`**Workspace:** ${workspaceSlug}  `);
    if (threadSlug !== 'default') lines.push(`**Thread:** ${threadSlug}  `);
    lines.push(`**Session:** ${session.title}  `);
    lines.push(`**Created:** ${new Date(session.createdAt).toLocaleString('en-US')}  `);
    lines.push(`**Messages:** ${session.messages.length}  `);
    lines.push('');
    lines.push('---');
    lines.push('');

    for (const msg of session.messages) {
      const time = new Date(msg.timestamp).toLocaleString('en-US');
      const role = msg.role === 'user' ? '🧑 User' : msg.role === 'assistant' ? '⚡ AnythingLLM' : msg.role;
      const pin = msg.pinned ? ' 📌' : '';
      const cmd = msg.command ? `  /${msg.command}` : '';
      lines.push(`## ${role}${cmd}${pin}`);
      lines.push(`_${time}_`);
      lines.push('');
      if (msg.reasoning) {
        lines.push('<details><summary>💭 Reasoning</summary>');
        lines.push('');
        lines.push('```');
        lines.push(msg.reasoning);
        lines.push('```');
        lines.push('');
        lines.push('</details>');
        lines.push('');
      }
      lines.push(msg.content);
      if (msg.sources && msg.sources.length > 0) {
        lines.push('');
        lines.push('**📚 Sources:**');
        for (const s of msg.sources) {
          lines.push(`- ${s.title ?? s.source}`);
        }
      }
      lines.push('');
      lines.push('---');
      lines.push('');
    }

    return lines.join('\n');
  }

  async exportToJson(workspaceSlug: string, threadSlug = 'default'): Promise<string> {
    const session = await this.getSession(workspaceSlug, threadSlug);
    return JSON.stringify(session ?? {}, null, 2);
  }

  /**
   * Save export to file in workspace.
   */
  async exportToFile(
    workspaceSlug: string,
    format: 'md' | 'json',
    threadSlug = 'default'
  ): Promise<vscode.Uri | undefined> {
    const content = format === 'md'
      ? await this.exportToMarkdown(workspaceSlug, threadSlug)
      : await this.exportToJson(workspaceSlug, threadSlug);

    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const threadPart = threadSlug === 'default' ? '' : `-${threadSlug}`;
    const filename = `anythingllm-chat-${workspaceSlug}${threadPart}-${ts}.${format}`;
    const uri = await vscode.window.showSaveDialog({
      defaultUri: vscode.Uri.file(filename),
      filters: { [format === 'md' ? 'Markdown' : 'JSON']: [format] },
    });
    if (!uri) return undefined;

    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
    Logger.info(`Chat exported to ${uri.fsPath}`);
    return uri;
  }

  private generateId(): string {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

/**
 * Generate a new unique message ID.
 */
export function newMessageId(): string {
  return `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
