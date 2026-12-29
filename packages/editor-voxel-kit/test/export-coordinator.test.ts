import { describe, expect, it } from 'vitest';
import { ExportCoordinator, type ExportOutcome } from '../src/export-coordinator.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ExportCoordinator', () => {
  it('queues a follow-up export when edit B saves during delayed export A with Export on save enabled', async () => {
    let savedRevision = 'A';
    const packedRevisions: string[] = [];
    const pending: Deferred<ExportOutcome>[] = [];
    const toasts: string[] = [];
    const errors: Array<string | null> = [];

    const coordinator = new ExportCoordinator({
      exportProps: () => {
        packedRevisions.push(savedRevision);
        const call = deferred<ExportOutcome>();
        pending.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {},
      onToast: (m) => toasts.push(m),
      onError: (e) => errors.push(e),
    });

    // Save edit A -> starts delayed export A.
    const saveA = coordinator.recordSave({ props: true });
    expect(packedRevisions).toEqual(['A']);
    expect(coordinator.exporting).toBe(true);
    expect(coordinator.isNeeded('props')).toBe(true);

    // While A is still packing, save edit B -> coalesces a pending export and keeps needed=true.
    savedRevision = 'B';
    const saveB = coordinator.recordSave({ props: true });
    expect(packedRevisions).toEqual(['A']);
    expect(coordinator.isNeeded('props')).toBe(true);

    // Resolve delayed export A even with a stale server payload saying exportNeeded=false.
    pending[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
    await Promise.resolve();
    await Promise.resolve();

    // Stale A must not clear B's Export needed state, and B must start packing next.
    expect(packedRevisions).toEqual(['A', 'B']);
    expect(coordinator.isNeeded('props')).toBe(true);
    expect(coordinator.exporting).toBe(true);

    // Resolve export B -> clears Export needed and finishes both save promises.
    pending[1].resolve({ message: 'Exported B', exportNeeded: { props: false } });
    await Promise.all([saveA, saveB]);

    expect(coordinator.exporting).toBe(false);
    expect(coordinator.isNeeded('props')).toBe(false);
    expect(toasts).toEqual(['Exported A', 'Exported B']);
    expect(errors[errors.length - 1]).toBeNull();
  });

  it('coalesces multiple saves (B then C) during delayed export A into a single follow-up export of C', async () => {
    let savedRevision = 'A';
    const packedRevisions: string[] = [];
    const pending: Deferred<ExportOutcome>[] = [];

    const coordinator = new ExportCoordinator({
      exportProps: () => {
        packedRevisions.push(savedRevision);
        const call = deferred<ExportOutcome>();
        pending.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {},
      onToast: () => {},
      onError: () => {},
    });

    const saveA = coordinator.recordSave({ props: true });
    savedRevision = 'B';
    const saveB = coordinator.recordSave({ props: true });
    savedRevision = 'C';
    const saveC = coordinator.recordSave({ props: true });
    expect(packedRevisions).toEqual(['A']);

    pending[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
    await Promise.resolve();
    await Promise.resolve();

    expect(packedRevisions).toEqual(['A', 'C']);
    expect(coordinator.isNeeded('props')).toBe(true);

    pending[1].resolve({ message: 'Exported C', exportNeeded: { props: false } });
    await Promise.all([saveA, saveB, saveC]);

    expect(packedRevisions).toEqual(['A', 'C']);
    expect(coordinator.isNeeded('props')).toBe(false);
  });

  it('keeps edit B marked as needing export when a delayed manual export A finishes with automation off', async () => {
    let savedRevision = 'A';
    const packedRevisions: string[] = [];
    const pending: Deferred<ExportOutcome>[] = [];

    const coordinator = new ExportCoordinator({
      exportProps: () => {
        packedRevisions.push(savedRevision);
        const call = deferred<ExportOutcome>();
        pending.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: false,
      onUpdate: () => {},
      onToast: () => {},
      onError: () => {},
    });

    // Save edit A with automation off -> marked as needing export, no export runs yet.
    await coordinator.recordSave({ props: true });
    expect(packedRevisions).toEqual([]);
    expect(coordinator.isNeeded('props')).toBe(true);

    // Trigger manual export A.
    const manualExport = coordinator.exportAll(true);
    await Promise.resolve();
    expect(packedRevisions).toEqual(['A']);
    expect(coordinator.exporting).toBe(true);

    // While manual export A is packing, save edit B.
    savedRevision = 'B';
    await coordinator.recordSave({ props: true });
    expect(coordinator.isNeeded('props')).toBe(true);

    // Manual export A completes with stale exportNeeded=false -> must NOT clear B's badge or auto-export B.
    pending[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
    await manualExport;

    expect(coordinator.exporting).toBe(false);
    expect(packedRevisions).toEqual(['A']);
    expect(coordinator.isNeeded('props')).toBe(true);
  });

  it('protects newer saves during PropTab exportOne both with automation off and on', async () => {
    for (const exportOnSave of [false, true]) {
      let savedRevision = 'A';
      const packedRevisions: string[] = [];
      const pending: Deferred<ExportOutcome>[] = [];

      const coordinator = new ExportCoordinator({
        exportProps: () => {
          packedRevisions.push(savedRevision);
          const call = deferred<ExportOutcome>();
          pending.push(call);
          return call.promise;
        },
        propSetIds: () => ['props'],
        saveBeforeManualExport: async () => true,
        initialExportOnSave: exportOnSave,
        onUpdate: () => {},
        onToast: () => {},
        onError: () => {},
      });

      const one = coordinator.exportOne('props', true);
      await Promise.resolve();
      expect(packedRevisions).toEqual(['A']);

      savedRevision = 'B';
      const saveB = coordinator.recordSave({ props: true });

      pending[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
      expect(await one).toBe('Exported A');

      if (exportOnSave) {
        await Promise.resolve();
        expect(packedRevisions).toEqual(['A', 'B']);
        expect(coordinator.isNeeded('props')).toBe(true);
        pending[1].resolve({ message: 'Exported B', exportNeeded: { props: false } });
        await saveB;
        expect(coordinator.isNeeded('props')).toBe(false);
      } else {
        await saveB;
        expect(packedRevisions).toEqual(['A']);
        expect(coordinator.isNeeded('props')).toBe(true);
      }
    }
  });

  it('still packs queued edit B and clears inline error when delayed export A fails', async () => {
    let savedRevision = 'A';
    const packedRevisions: string[] = [];
    const pending: Deferred<ExportOutcome>[] = [];
    const errors: Array<string | null> = [];

    const coordinator = new ExportCoordinator({
      exportProps: () => {
        packedRevisions.push(savedRevision);
        const call = deferred<ExportOutcome>();
        pending.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {},
      onToast: () => {},
      onError: (e) => errors.push(e),
    });

    const saveA = coordinator.recordSave({ props: true });
    savedRevision = 'B';
    const saveB = coordinator.recordSave({ props: true });

    pending[0].reject(new Error('transient pack error'));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toContain('Export failed (props: transient pack error)');
    expect(packedRevisions).toEqual(['A', 'B']);
    expect(coordinator.isNeeded('props')).toBe(true);

    pending[1].resolve({ message: 'Exported B', exportNeeded: { props: false } });
    await Promise.all([saveA, saveB]);

    expect(coordinator.isNeeded('props')).toBe(false);
    expect(errors[errors.length - 1]).toBeNull();
  });
});
