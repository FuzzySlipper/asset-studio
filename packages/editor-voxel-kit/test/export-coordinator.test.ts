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

  it('continues exporting remaining prop sets and queued revisions after dispose() while detaching UI callbacks', async () => {
    // 1. Multi-set file: dispose() while the first set is packing must still export the second set.
    const packedMulti: string[] = [];
    const pendingMulti: Deferred<ExportOutcome>[] = [];
    let updatesAfterDispose = 0;
    let toastsAfterDispose = 0;
    let errorsAfterDispose = 0;
    let multiDisposed = false;

    const multi = new ExportCoordinator({
      exportProps: (setId) => {
        packedMulti.push(`${setId}@A`);
        const call = deferred<ExportOutcome>();
        pendingMulti.push(call);
        return call.promise;
      },
      propSetIds: () => ['trees', 'benches'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {
        if (multiDisposed) updatesAfterDispose += 1;
      },
      onToast: () => {
        if (multiDisposed) toastsAfterDispose += 1;
      },
      onError: () => {
        if (multiDisposed) errorsAfterDispose += 1;
      },
    });

    const multiSave = multi.recordSave({ trees: true, benches: true });
    expect(packedMulti).toEqual(['trees@A']);

    // Switch files -> disposes the old lab's coordinator while 'trees' is packing.
    multiDisposed = true;
    multi.dispose();

    pendingMulti[0].resolve({ message: 'Exported trees', exportNeeded: { trees: false, benches: true } });
    await Promise.resolve();
    await Promise.resolve();

    expect(packedMulti).toEqual(['trees@A', 'benches@A']);
    pendingMulti[1].resolve({ message: 'Exported benches', exportNeeded: { trees: false, benches: false } });
    await multiSave;

    expect(packedMulti).toEqual(['trees@A', 'benches@A']);
    expect(updatesAfterDispose).toBe(0);
    expect(toastsAfterDispose).toBe(0);
    expect(errorsAfterDispose).toBe(0);

    // 2. Single-set file with queued revision B: dispose() before A finishes must still pack B.
    let revision = 'A';
    const packedSingle: string[] = [];
    const pendingSingle: Deferred<ExportOutcome>[] = [];
    let singleUiCallsAfterDispose = 0;
    let singleDisposed = false;

    const single = new ExportCoordinator({
      exportProps: (setId) => {
        packedSingle.push(`${setId}@${revision}`);
        const call = deferred<ExportOutcome>();
        pendingSingle.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {
        if (singleDisposed) singleUiCallsAfterDispose += 1;
      },
      onToast: () => {
        if (singleDisposed) singleUiCallsAfterDispose += 1;
      },
      onError: () => {
        if (singleDisposed) singleUiCallsAfterDispose += 1;
      },
    });

    const saveA = single.recordSave({ props: true });
    revision = 'B';
    const saveB = single.recordSave({ props: true });
    expect(packedSingle).toEqual(['props@A']);

    singleDisposed = true;
    single.dispose();

    pendingSingle[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
    await Promise.resolve();
    await Promise.resolve();

    expect(packedSingle).toEqual(['props@A', 'props@B']);
    pendingSingle[1].resolve({ message: 'Exported B', exportNeeded: { props: false } });
    await Promise.all([saveA, saveB]);

    expect(packedSingle).toEqual(['props@A', 'props@B']);
    expect(singleUiCallsAfterDispose).toBe(0);

    // 3. exportOne with queued save B and dispose() before exportOne finishes must still pack B.
    let oneRev = 'A';
    const packedOne: string[] = [];
    const pendingOne: Deferred<ExportOutcome>[] = [];
    const oneCoord = new ExportCoordinator({
      exportProps: (setId) => {
        packedOne.push(`${setId}@${oneRev}`);
        const call = deferred<ExportOutcome>();
        pendingOne.push(call);
        return call.promise;
      },
      propSetIds: () => ['props'],
      saveBeforeManualExport: async () => true,
      initialExportOnSave: true,
      onUpdate: () => {},
      onToast: () => {},
      onError: () => {},
    });

    const oneRun = oneCoord.exportOne('props', true);
    await Promise.resolve();
    oneRev = 'B';
    const queuedSave = oneCoord.recordSave({ props: true });
    oneCoord.dispose();

    pendingOne[0].resolve({ message: 'Exported A', exportNeeded: { props: false } });
    expect(await oneRun).toBe('Exported A');
    await Promise.resolve();
    expect(packedOne).toEqual(['props@A', 'props@B']);
    pendingOne[1].resolve({ message: 'Exported B', exportNeeded: { props: false } });
    await queuedSave;
    expect(packedOne).toEqual(['props@A', 'props@B']);
  });
});
