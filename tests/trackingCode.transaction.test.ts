import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  IRAQ_TIMEZONE,
  GLOBAL_REPORT_ID_COUNTER_DOC,
  REPORT_COUNTERS_COLLECTION,
  getIraqDateKey,
  getIraqDateKeyFromValue,
  formatTrackingCode,
  parseTrackingCodeSequenceForDate,
  getMaxSequenceForDateKey,
  getMaxNumericReportId,
  isRetryableTransactionError,
  runWithTransactionRetry,
  allocateTrackingCodeAndCreateReportWithStore,
  type ReportCounterTransactionStore,
  type ReportCounterTx,
} from '../src/lib/reportTrackingCode';

interface VersionedDoc {
  version: number;
  data: Record<string, any>;
}

interface MockReport {
  id: string;
  trackingCode: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  ownerUid: string;
}

/**
 * In-memory optimistic-concurrency Firestore transaction simulator.
 * Detects read-set version conflicts across concurrent async transactions
 * and aborts conflicting commits with code: 'aborted' (matching real Firestore).
 */
class OptimisticConcurrencyFirestoreMock implements ReportCounterTransactionStore {
  private collections = new Map<string, Map<string, VersionedDoc>>();
  public conflictAborts = 0;
  public committedTransactions = 0;
  private commitBarrierMs: number;
  private injectedTransientFailuresRemaining = 0;

  constructor(options?: { commitBarrierMs?: number }) {
    this.commitBarrierMs = options?.commitBarrierMs ?? 0;
  }

  public seedDoc(collectionName: string, docId: string, data: Record<string, any>): void {
    const col = this.ensureCollection(collectionName);
    col.set(docId, { version: 1, data: structuredClone(data) });
  }

  public getDoc(collectionName: string, docId: string): Record<string, any> | undefined {
    const found = this.collections.get(collectionName)?.get(docId);
    return found ? structuredClone(found.data) : undefined;
  }

  public getAllDocs(collectionName: string): Array<{ id: string; data: Record<string, any> }> {
    const col = this.collections.get(collectionName);
    if (!col) return [];
    return Array.from(col.entries()).map(([id, entry]) => ({
      id,
      data: structuredClone(entry.data),
    }));
  }

  public injectTransientAborts(count: number): void {
    this.injectedTransientFailuresRemaining = count;
  }

  private ensureCollection(name: string): Map<string, VersionedDoc> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  private docKey(collectionName: string, docId: string): string {
    return `${collectionName}::${docId}`;
  }

  public async runTransaction<T>(
    updateFunction: (tx: ReportCounterTx) => Promise<T>
  ): Promise<T> {
    // Allow brief asynchronous interleaving so concurrent callers genuinely overlap.
    if (this.injectedTransientFailuresRemaining > 0) {
      this.injectedTransientFailuresRemaining -= 1;
      const err = new Error('Simulated Firestore aborted due to cross-transaction contention') as Error & {
        code: string;
      };
      err.code = 'aborted';
      throw err;
    }

    const readVersions = new Map<string, number>();
    const pendingWrites = new Map<
      string,
      { collectionName: string; docId: string; mode: 'set' | 'update'; data: Record<string, any> }
    >();

    const tx: ReportCounterTx = {
      get: async <TDoc = Record<string, any>>(collectionName: string, docId: string) => {
        if (this.commitBarrierMs > 0) {
          await new Promise((r) => setTimeout(r, Math.floor(Math.random() * this.commitBarrierMs)));
        }
        const entry = this.collections.get(collectionName)?.get(docId);
        const key = this.docKey(collectionName, docId);
        if (!readVersions.has(key)) {
          readVersions.set(key, entry ? entry.version : 0);
        }
        return {
          exists: () => Boolean(entry),
          data: () => (entry ? (structuredClone(entry.data) as TDoc) : undefined),
        };
      },
      set: (collectionName: string, docId: string, data: Record<string, any>) => {
        pendingWrites.set(this.docKey(collectionName, docId), {
          collectionName,
          docId,
          mode: 'set',
          data: structuredClone(data),
        });
      },
      update: (collectionName: string, docId: string, data: Record<string, any>) => {
        pendingWrites.set(this.docKey(collectionName, docId), {
          collectionName,
          docId,
          mode: 'update',
          data: structuredClone(data),
        });
      },
    };

    const result = await updateFunction(tx);

    // Yield one microtask/tick to maximize realistic overlap before commit check.
    await new Promise((r) => setTimeout(r, 0));

    // Validate all read versions atomically (serializable optimistic commit).
    for (const [key, expectedVersion] of readVersions.entries()) {
      const [collectionName, docId] = key.split('::');
      const currentEntry = this.collections.get(collectionName)?.get(docId);
      const currentVersion = currentEntry ? currentEntry.version : 0;
      if (currentVersion !== expectedVersion) {
        this.conflictAborts += 1;
        const err = new Error(
          `Transaction conflict on ${collectionName}/${docId}: expected v${expectedVersion}, found v${currentVersion}`
        ) as Error & { code: string };
        err.code = 'aborted';
        throw err;
      }
    }

    // Apply all writes atomically.
    for (const write of pendingWrites.values()) {
      const col = this.ensureCollection(write.collectionName);
      const existing = col.get(write.docId);
      if (write.mode === 'update') {
        if (!existing) {
          const err = new Error(
            `Cannot update missing doc ${write.collectionName}/${write.docId}`
          ) as Error & { code: string };
          err.code = 'not-found';
          throw err;
        }
        col.set(write.docId, {
          version: existing.version + 1,
          data: { ...existing.data, ...write.data },
        });
      } else {
        col.set(write.docId, {
          version: (existing?.version ?? 0) + 1,
          data: write.data,
        });
      }
    }

    this.committedTransactions += 1;
    return result;
  }
}

async function runTests(): Promise<void> {
  const results: Array<{ name: string; status: 'PASS' | 'FAIL'; detail?: string }> = [];

  async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
    try {
      await fn();
      results.push({ name, status: 'PASS' });
      console.log(`PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, status: 'FAIL', detail: err?.message || String(err) });
      console.error(`FAIL: ${name} ->`, err?.message || err);
    }
  }

  // 1. Iraq Timezone (Asia/Baghdad, UTC+3) midnight rollover
  await test('Iraq timezone rollover switches day accurately at 21:00:00Z', () => {
    assert.equal(IRAQ_TIMEZONE, 'Asia/Baghdad');
    const beforeBaghdadMidnight = new Date('2026-12-19T20:59:59Z'); // 23:59:59 in Iraq
    const atBaghdadMidnight = new Date('2026-12-19T21:00:00Z'); // 00:00:00 Dec 20 in Iraq
    assert.equal(getIraqDateKey(beforeBaghdadMidnight), '20261219');
    assert.equal(getIraqDateKey(atBaghdadMidnight), '20261220');
    assert.equal(getIraqDateKeyFromValue('2026-12-19T22:30:00Z'), '20261220');
    assert.equal(getIraqDateKeyFromValue('invalid-date'), null);
    assert.equal(formatTrackingCode('20261219', 1), 'BDR-20261219-1');
    assert.equal(formatTrackingCode('20261220', 1), 'BDR-20261220-1');
  });

  // 2. Daily sequence reset across Iraq midnight
  await test('Daily sequence resets to 1 on new Iraq day without affecting previous day', async () => {
    const store = new OptimisticConcurrencyFirestoreMock();
    const day1Late = new Date('2026-12-19T20:55:00Z'); // 20261219 in Iraq
    const day2Early = new Date('2026-12-19T21:05:00Z'); // 20261220 in Iraq

    const r1 = await allocateTrackingCodeAndCreateReportWithStore<MockReport>({
      store,
      now: day1Late,
      buildReport: ({ reportId, trackingCode, nowIso }) => ({
        id: reportId,
        trackingCode,
        title: 'Day 1 Report 1',
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerUid: 'u1',
      }),
    });
    const r2 = await allocateTrackingCodeAndCreateReportWithStore<MockReport>({
      store,
      now: day1Late,
      buildReport: ({ reportId, trackingCode, nowIso }) => ({
        id: reportId,
        trackingCode,
        title: 'Day 1 Report 2',
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerUid: 'u2',
      }),
    });
    const r3 = await allocateTrackingCodeAndCreateReportWithStore<MockReport>({
      store,
      now: day2Early,
      buildReport: ({ reportId, trackingCode, nowIso }) => ({
        id: reportId,
        trackingCode,
        title: 'Day 2 Report 1',
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerUid: 'u3',
      }),
    });

    assert.equal(r1.trackingCode, 'BDR-20261219-1');
    assert.equal(r2.trackingCode, 'BDR-20261219-2');
    assert.equal(r3.trackingCode, 'BDR-20261220-1');
    assert.equal(r1.reportId, '1');
    assert.equal(r2.reportId, '2');
    assert.equal(r3.reportId, '3');
  });

  // 3. Heavy concurrency: 30 simultaneous devices colliding on the same counter
  await test('30 concurrent devices receive strictly unique sequential codes and IDs', async () => {
    const store = new OptimisticConcurrencyFirestoreMock({ commitBarrierMs: 4 });
    const concurrentCount = 30;
    const fixedNow = new Date('2026-12-19T12:00:00Z'); // 20261219 in Iraq

    const tasks = Array.from({ length: concurrentCount }, (_, i) =>
      allocateTrackingCodeAndCreateReportWithStore<MockReport>({
        store,
        now: fixedNow,
        retryOptions: {
          maxRetries: 40,
          baseDelayMs: 1,
          maxDelayMs: 8,
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        },
        buildReport: ({ reportId, trackingCode, nowIso }) => ({
          id: reportId,
          trackingCode,
          title: `Concurrent device #${i + 1}`,
          createdAt: nowIso,
          updatedAt: nowIso,
          ownerUid: `citizen_${i + 1}`,
        }),
      })
    );

    const outcomes = await Promise.all(tasks);
    const trackingCodes = outcomes.map((o) => o.trackingCode);
    const uniqueCodes = new Set(trackingCodes);
    const reportIds = outcomes.map((o) => o.reportId);
    const uniqueIds = new Set(reportIds);

    assert.equal(uniqueCodes.size, concurrentCount, 'Duplicate trackingCode detected!');
    assert.equal(uniqueIds.size, concurrentCount, 'Duplicate reportId detected!');
    assert.ok(store.conflictAborts > 0, 'Expected real optimistic concurrency conflicts during test');

    const sequences = outcomes
      .map((o) => parseTrackingCodeSequenceForDate(o.trackingCode, '20261219'))
      .filter((n): n is number => n !== null)
      .sort((a, b) => a - b);

    assert.deepEqual(
      sequences,
      Array.from({ length: concurrentCount }, (_, i) => i + 1),
      'Sequences must be contiguous 1..30 with zero gaps or duplicates'
    );

    const dailyCounter = store.getDoc(REPORT_COUNTERS_COLLECTION, '20261219');
    assert.equal(dailyCounter?.lastSeq, concurrentCount);

    const globalCounter = store.getDoc(REPORT_COUNTERS_COLLECTION, GLOBAL_REPORT_ID_COUNTER_DOC);
    assert.equal(globalCounter?.lastSeq, concurrentCount);
  });

  // 4. Retry behavior: transient errors retry with backoff, non-retryable fail fast
  await test('Retry logic retries transient aborted errors and fails fast on permission-denied', async () => {
    assert.equal(isRetryableTransactionError({ code: 'aborted' }), true);
    assert.equal(isRetryableTransactionError({ code: 'firestore/unavailable' }), true);
    assert.equal(isRetryableTransactionError({ code: 'permission-denied' }), false);
    assert.equal(isRetryableTransactionError({ code: 'invalid-argument' }), false);

    const recordedDelays: number[] = [];
    let transientCalls = 0;
    const okResult = await runWithTransactionRetry(
      async () => {
        transientCalls += 1;
        if (transientCalls < 3) {
          const err = new Error('contention') as Error & { code: string };
          err.code = 'aborted';
          throw err;
        }
        return 'committed';
      },
      {
        maxRetries: 4,
        baseDelayMs: 10,
        maxDelayMs: 100,
        random: () => 0.5,
        sleep: async (ms) => {
          recordedDelays.push(ms);
        },
      }
    );
    assert.equal(okResult.result, 'committed');
    assert.equal(okResult.attempts, 3);
    assert.equal(recordedDelays.length, 2);
    assert.ok(recordedDelays[1] > recordedDelays[0], 'Expected exponential backoff growth');

    // Non-retryable error must NOT be retried.
    let permCalls = 0;
    await assert.rejects(
      () =>
        runWithTransactionRetry(
          async () => {
            permCalls += 1;
            const err = new Error('denied') as Error & { code: string };
            err.code = 'permission-denied';
            throw err;
          },
          { maxRetries: 5, sleep: async () => {} }
        ),
      /denied/
    );
    assert.equal(permCalls, 1);

    // Exhausted retries should surface the error.
    let alwaysAbortCalls = 0;
    await assert.rejects(
      () =>
        runWithTransactionRetry(
          async () => {
            alwaysAbortCalls += 1;
            const err = new Error('still aborted') as Error & { code: string };
            err.code = 'aborted';
            throw err;
          },
          { maxRetries: 2, sleep: async () => {} }
        ),
      /still aborted/
    );
    assert.equal(alwaysAbortCalls, 3);
  });

  // 5. Preserving old/legacy reports & safe seeding on transition day
  await test('Legacy reports remain untouched and transition day continues from highest existing sequence', async () => {
    const store = new OptimisticConcurrencyFirestoreMock();
    const legacyReports = [
      {
        id: '101',
        trackingCode: 'BDR-2026-0042',
        title: 'Legacy Report',
        createdAt: '2026-05-10T10:00:00Z',
        updatedAt: '2026-05-10T10:00:00Z',
        ownerUid: 'legacy_u',
      },
      {
        id: '102',
        trackingCode: 'BDR-20261219-5',
        title: 'Earlier Today Report',
        createdAt: '2026-12-19T08:00:00Z',
        updatedAt: '2026-12-19T08:00:00Z',
        ownerUid: 'today_u',
      },
      {
        id: '103',
        trackingCode: 'BDR-20261219-2',
        title: 'Another Today Report',
        createdAt: '2026-12-19T07:00:00Z',
        updatedAt: '2026-12-19T07:00:00Z',
        ownerUid: 'today_u2',
      },
    ];
    for (const rep of legacyReports) {
      store.seedDoc('reports', rep.id, rep);
    }
    // Also place an un-indexed doc at 104 to verify collision hopping never overwrites existing docs.
    store.seedDoc('reports', '104', {
      id: '104',
      trackingCode: 'BDR-2026-9999',
      title: 'Protected Unindexed Old Report',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      ownerUid: 'old_owner',
    });

    const todayIraq = getIraqDateKey(new Date('2026-12-19T15:00:00Z'));
    assert.equal(getMaxSequenceForDateKey(legacyReports, todayIraq), 5);
    assert.equal(getMaxNumericReportId(legacyReports), 103);

    const created = await allocateTrackingCodeAndCreateReportWithStore<MockReport>({
      store,
      now: new Date('2026-12-19T15:00:00Z'),
      seedMinSeq: getMaxSequenceForDateKey(legacyReports, todayIraq),
      seedMinNumericId: getMaxNumericReportId(legacyReports),
      buildReport: ({ reportId, trackingCode, nowIso }) => ({
        id: reportId,
        trackingCode,
        title: 'First Transactional Report',
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerUid: 'new_u',
      }),
    });

    assert.equal(created.trackingCode, 'BDR-20261219-6');
    assert.equal(created.reportId, '105', 'Must skip occupied ID 104 without overwriting it');
    assert.equal(store.getDoc('reports', '101')?.trackingCode, 'BDR-2026-0042');
    assert.equal(store.getDoc('reports', '102')?.trackingCode, 'BDR-20261219-5');
    assert.equal(store.getDoc('reports', '104')?.trackingCode, 'BDR-2026-9999');
  });

  // 6. Store recovers cleanly from injected transient contention aborts
  await test('Allocator succeeds transparently after injected Firestore contention aborts', async () => {
    const store = new OptimisticConcurrencyFirestoreMock();
    store.injectTransientAborts(2);
    const outcome = await allocateTrackingCodeAndCreateReportWithStore<MockReport>({
      store,
      now: new Date('2026-12-19T09:00:00Z'),
      retryOptions: {
        maxRetries: 5,
        baseDelayMs: 1,
        maxDelayMs: 5,
        sleep: async () => {},
      },
      buildReport: ({ reportId, trackingCode, nowIso }) => ({
        id: reportId,
        trackingCode,
        title: 'Recovered Report',
        createdAt: nowIso,
        updatedAt: nowIso,
        ownerUid: 'u_retry',
      }),
    });
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.trackingCode, 'BDR-20261219-1');
    assert.equal(outcome.reportId, '1');
  });

  // 7. Static security check on local firestore.rules (not deployed)
  await test('firestore.rules secures report_counters with strict +1 increment and no delete', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rulesText = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(
      rulesText.includes('match /report_counters/{counterId}'),
      'Missing match /report_counters/{counterId} rule'
    );
    assert.ok(
      rulesText.includes('request.resource.data.lastSeq == resource.data.lastSeq + 1'),
      'Daily counter must enforce strict +1 monotonic increment'
    );
    assert.ok(
      rulesText.includes('allow delete: if false;'),
      'Counters must forbid delete'
    );
  });

  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\nTracking Code Tests Summary: ${results.length - failed.length}/${results.length} passed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test failure:', err);
  process.exit(1);
});
