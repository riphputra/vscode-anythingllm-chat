import * as vscode from 'vscode';
import { Config } from './config';
import type { AnythingLLMThread, AnythingLLMWorkspace } from './types';

/**
 * Global extension state: active workspace + cached workspace list.
 */
export class StateManager {
  private static _instance: StateManager;
  private _activeWorkspace: string = '';
  private readonly _activeThreads = new Map<string, string>();
  private readonly _knownThreads = new Map<string, Map<string, AnythingLLMThread>>();
  private _workspacesCache: AnythingLLMWorkspace[] = [];
  private _onDidChangeWorkspace = new vscode.EventEmitter<string>();
  private _onDidChangeThread = new vscode.EventEmitter<{ workspaceSlug: string; threadSlug: string }>();
  private _onDidChangeWorkspaces = new vscode.EventEmitter<AnythingLLMWorkspace[]>();

  readonly onDidChangeWorkspace = this._onDidChangeWorkspace.event;
  readonly onDidChangeThread = this._onDidChangeThread.event;
  readonly onDidChangeWorkspaces = this._onDidChangeWorkspaces.event;

  private constructor() {
    this._activeWorkspace = Config.defaultWorkspace;
  }

  static get instance(): StateManager {
    if (!this._instance) this._instance = new StateManager();
    return this._instance;
  }

  get activeWorkspaceSlug(): string {
    return this._activeWorkspace;
  }

  get activeThreadSlug(): string {
    return this.getActiveThreadSlug();
  }

  getActiveThreadSlug(workspaceSlug = this._activeWorkspace): string {
    return this._activeThreads.get(workspaceSlug) ?? 'default';
  }

  setActiveThread(workspaceSlug: string, threadSlug: string): void {
    const activeThreadSlug = threadSlug || 'default';
    if (this.getActiveThreadSlug(workspaceSlug) === activeThreadSlug) return;
    this._activeThreads.set(workspaceSlug, activeThreadSlug);
    this._onDidChangeThread.fire({ workspaceSlug, threadSlug: activeThreadSlug });
  }

  rememberThread(workspaceSlug: string, thread: AnythingLLMThread): void {
    let threads = this._knownThreads.get(workspaceSlug);
    if (!threads) {
      threads = new Map();
      this._knownThreads.set(workspaceSlug, threads);
    }
    threads.set(thread.slug, thread);
  }

  getKnownThreads(workspaceSlug: string): AnythingLLMThread[] {
    return Array.from(this._knownThreads.get(workspaceSlug)?.values() ?? []);
  }

  setActiveWorkspace(slug: string): void {
    if (this._activeWorkspace === slug) return;
    this._activeWorkspace = slug;
    Config.setDefaultWorkspace(slug);
    this._onDidChangeWorkspace.fire(slug);
  }

  get workspaces(): AnythingLLMWorkspace[] {
    return this._workspacesCache;
  }

  setWorkspaces(workspaces: AnythingLLMWorkspace[]): void {
    this._workspacesCache = workspaces;
    this._onDidChangeWorkspaces.fire(workspaces);
  }

  get activeWorkspace(): AnythingLLMWorkspace | undefined {
    return this._workspacesCache.find((w) => w.slug === this._activeWorkspace);
  }
}
