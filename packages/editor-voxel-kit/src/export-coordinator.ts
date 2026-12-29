/**
 * Coordinates prop-set exports, unexported-changes tracking, and "Export on save" coalescing.
 * Ensures a save arriving while an older export is in flight never loses its automatic export
 * and never has its "Export needed" state cleared by the stale export response.
 */

export type ExportOutcome = string | { message: string; exportNeeded?: Record<string, boolean> };

export interface ExportCoordinatorOptions {
  exportProps: ((set: string) => Promise<ExportOutcome>) | null;
  propSetIds: () => string[];
  /** Called before a manual export to save unsaved changes first; returns true when clean/saved. */
  saveBeforeManualExport: () => Promise<boolean>;
  initialExportNeeded?: Record<string, boolean>;
  initialExportOnSave?: boolean;
  onExportOnSaveChange?: (on: boolean) => void;
  onUpdate: () => void;
  onToast: (message: string) => void;
  onError: (message: string | null) => void;
}

export class ExportCoordinator {
  private needed: Record<string, boolean>;
  private onSave: boolean;
  private active = false;
  private saveGeneration = 0;
  private pendingAutoExport = false;
  private activeRun: Promise<void> | null = null;
  private disposed = false;

  constructor(private readonly options: ExportCoordinatorOptions) {
    this.needed = { ...(options.initialExportNeeded ?? {}) };
    this.onSave = options.initialExportOnSave === true;
  }

  get exporting(): boolean {
    return this.active;
  }

  get exportOnSave(): boolean {
    return this.onSave;
  }

  setExportOnSave(on: boolean): void {
    this.onSave = on;
    if (!on) this.pendingAutoExport = false;
    if (!this.disposed) this.options.onExportOnSaveChange?.(on);
  }

  isNeeded(setId?: string): boolean {
    const ids = this.options.propSetIds();
    if (!this.options.exportProps || !ids.length) return false;
    if (setId !== undefined) return this.needed[setId] === true;
    return ids.some((id) => this.needed[id] === true);
  }

  /** Records a completed source save and schedules/coalesces automatic export when Export on save is enabled. */
  recordSave(serverExportNeeded?: Record<string, boolean>, allowAutoExport = true): Promise<void> {
    this.saveGeneration += 1;
    if (serverExportNeeded) {
      this.needed = { ...this.needed, ...serverExportNeeded };
    } else if (this.options.exportProps) {
      for (const id of this.options.propSetIds()) this.needed[id] = true;
    }
    if (!this.disposed) this.options.onUpdate();
    if (allowAutoExport && this.onSave && this.options.exportProps && this.options.propSetIds().length > 0) {
      if (this.active || this.activeRun) {
        this.pendingAutoExport = true;
        return this.activeRun ?? Promise.resolve();
      }
      return this.exportAll(false);
    }
    return Promise.resolve();
  }

  /** Exports a single prop set (triggered from PropTab), guarding against concurrent saves. */
  async exportOne(setId: string, saveFirst: boolean): Promise<string> {
    if (!this.options.exportProps) throw new Error('export is not configured');
    if (this.active || this.activeRun) throw new Error('an export is already running');
    let finishOne!: (followUp: Promise<void> | null) => void;
    const tracked = new Promise<void>((resolve) => {
      finishOne = (followUp) => {
        if (followUp) void followUp.finally(resolve);
        else resolve();
      };
    });
    this.activeRun = tracked;
    let started = false;
    try {
      if (saveFirst) {
        const ok = await this.options.saveBeforeManualExport();
        if (!ok) throw new Error('the file could not be saved first');
      }
      const startGen = this.saveGeneration;
      started = true;
      this.active = true;
      if (!this.disposed) this.options.onUpdate();
      const outcome = await this.options.exportProps(setId);
      const message = typeof outcome === 'string' ? outcome : outcome.message;
      this.applyOutcome(setId, outcome, startGen);
      if (this.saveGeneration === startGen && !this.disposed) this.options.onError(null);
      return message;
    } catch (error) {
      if (started) {
        const message = error instanceof Error ? error.message : String(error);
        this.needed[setId] = true;
        if (!this.disposed) this.options.onError(`Export failed for ${setId}: ${message}`);
      }
      throw error;
    } finally {
      this.active = false;
      if (this.activeRun === tracked) this.activeRun = null;
      let followUp: Promise<void> | null = null;
      if (this.pendingAutoExport && this.onSave) {
        followUp = this.exportAll(false);
      } else if (started && !this.disposed) {
        this.options.onUpdate();
      }
      finishOne(followUp);
    }
  }

  /** Exports every prop set in the document, draining any coalesced auto-exports queued during packing. */
  exportAll(saveFirst: boolean): Promise<void> {
    if (!this.options.exportProps || !this.options.propSetIds().length) return Promise.resolve();
    if (this.active || this.activeRun) {
      if (!saveFirst && this.onSave) this.pendingAutoExport = true;
      return this.activeRun ?? Promise.resolve();
    }
    const run = this.runAllLoop(saveFirst);
    this.activeRun = run;
    void run.finally(() => {
      if (this.activeRun === run) this.activeRun = null;
    });
    return run;
  }

  /** Detaches UI callbacks on unmount while letting already-requested exports finish for the original file. */
  dispose(): void {
    this.disposed = true;
  }

  private async runAllLoop(saveFirst: boolean): Promise<void> {
    if (!this.options.exportProps) return;
    if (saveFirst) {
      const ok = await this.options.saveBeforeManualExport();
      if (!ok) return;
    }
    if (!this.options.propSetIds().length) return;
    this.active = true;
    if (!this.disposed) this.options.onUpdate();
    try {
      do {
        this.pendingAutoExport = false;
        const ids = this.options.propSetIds();
        if (!ids.length) break;

        const messages: string[] = [];
        const errors: string[] = [];
        let passGen = this.saveGeneration;

        for (const setId of ids) {
          const startGen = this.saveGeneration;
          passGen = startGen;
          try {
            const outcome = await this.options.exportProps(setId);
            messages.push(typeof outcome === 'string' ? outcome : outcome.message);
            this.applyOutcome(setId, outcome, startGen);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.needed[setId] = true;
            errors.push(`${setId}: ${msg}`);
          }
          // If a newer auto-export was queued mid-pass, restart immediately so the latest saved state is packed.
          if (this.pendingAutoExport && this.onSave) break;
        }

        if (!this.disposed) {
          if (errors.length) {
            const text = `Export failed (${errors.join('; ')})`;
            this.options.onError(text);
            this.options.onToast(text);
          } else if (messages.length) {
            if (this.saveGeneration === passGen) this.options.onError(null);
            this.options.onToast(messages.join(' '));
          }
        }
      } while (this.pendingAutoExport && this.onSave);
    } finally {
      this.active = false;
      if (!this.disposed) this.options.onUpdate();
    }
  }

  private applyOutcome(setId: string, outcome: ExportOutcome, startGen: number): void {
    // Only let this export response clear "Export needed" if no newer save completed while it was running.
    if (this.saveGeneration !== startGen) {
      this.needed[setId] = true;
      return;
    }
    if (typeof outcome !== 'string' && outcome.exportNeeded) {
      this.needed = { ...this.needed, ...outcome.exportNeeded };
    } else {
      this.needed[setId] = false;
    }
  }
}
