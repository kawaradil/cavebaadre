import { doc, runTransaction, type Firestore } from 'firebase/firestore';

export const IRAQ_TIMEZONE = 'Asia/Baghdad';
export const TRACKING_CODE_PREFIX = 'BDR';
export const REPORT_COUNTERS_COLLECTION = 'report_counters';
export const GLOBAL_REPORT_ID_COUNTER_DOC = 'global_report_id';
export const DAILY_DATE_KEY_REGEX = /^\d{8}$/;
export const MAX_COLLISION_ID_SKIP_ATTEMPTS = 25;

export interface CounterDocData {
  counterId: string;
  dateKey?: string;
  lastSeq: number;
  updatedAt: string;
  lastReportId?: string;
}

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
}

export interface TransactionDocumentSnapshot<T = Record<string, any>> {
  exists: () => boolean;
  data: () => T | undefined;
}

export interface ReportCounterTx {
  get: <T = Record<string, any>>(
    collectionName: string,
    docId: string
  ) => Promise<TransactionDocumentSnapshot<T>>;
  set: (
    collectionName: string,
    docId: string,
    data: Record<string, any>
  ) => void;
  update: (
    collectionName: string,
    docId: string,
    data: Record<string, any>
  ) => void;
}

export interface ReportCounterTransactionStore {
  runTransaction: <T>(
    updateFunction: (tx: ReportCounterTx) => Promise<T>
  ) => Promise<T>;
}

export interface AllocateAndCreateReportParams<
  TReport extends Record<string, any> & {
    id: string;
    trackingCode: string;
    createdAt: string;
    updatedAt: string;
  }
> {
  store: ReportCounterTransactionStore;
  reportsCollection?: string;
  countersCollection?: string;
  globalCounterDocId?: string;
  now?: Date;
  seedMinSeq?: number;
  seedMinNumericId?: number;
  buildReport: (allocated: {
    reportId: string;
    trackingCode: string;
    dateKey: string;
    sequence: number;
    nowIso: string;
  }) => TReport;
  retryOptions?: RetryOptions;
}

export interface AllocatedReportResult<TReport> {
  report: TReport;
  reportId: string;
  trackingCode: string;
  dateKey: string;
  sequence: number;
  attempts: number;
}

/**
 * Formats a Date into YYYYMMDD strictly in Iraq local timezone (Asia/Baghdad, UTC+3).
 */
export function getIraqDateKey(date: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IRAQ_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;

  if (!year || !month || !day) {
    // Fallback using fixed Iraq UTC+3 offset (Iraq does not observe DST).
    const iraqMs = date.getTime() + 3 * 60 * 60 * 1000;
    const iraqDate = new Date(iraqMs);
    return `${iraqDate.getUTCFullYear()}${String(iraqDate.getUTCMonth() + 1).padStart(
      2,
      '0'
    )}${String(iraqDate.getUTCDate()).padStart(2, '0')}`;
  }

  return `${year}${month}${day}`;
}

/**
 * Converts a timestamp (ISO string or Date) to Iraq date key YYYYMMDD, or null if invalid.
 */
export function getIraqDateKeyFromValue(value?: string | Date | null): string | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return getIraqDateKey(parsed);
}

/**
 * Builds the canonical tracking code: BDR-YYYYMMDD-N
 */
export function formatTrackingCode(dateKey: string, sequence: number): string {
  if (!DAILY_DATE_KEY_REGEX.test(dateKey)) {
    throw new Error(`Invalid Iraq dateKey for tracking code: ${dateKey}`);
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(`Invalid daily sequence number: ${sequence}`);
  }
  return `${TRACKING_CODE_PREFIX}-${dateKey}-${sequence}`;
}

/**
 * Parses sequence N strictly for the given dateKey (BDR-YYYYMMDD-N).
 * Safely ignores legacy formats like BDR-2026-XXXX or codes from other days.
 */
export function parseTrackingCodeSequenceForDate(
  trackingCode: string | undefined | null,
  dateKey: string
): number | null {
  if (!trackingCode || !DAILY_DATE_KEY_REGEX.test(dateKey)) return null;
  const prefix = `${TRACKING_CODE_PREFIX}-${dateKey}-`;
  if (!trackingCode.startsWith(prefix)) return null;
  const suffix = trackingCode.slice(prefix.length).trim();
  if (!/^\d+$/.test(suffix)) return null;
  const parsed = Number.parseInt(suffix, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

/**
 * Computes the highest existing sequence for a given Iraq dateKey.
 * Used only when initializing a missing daily counter doc so existing reports stay safe.
 */
export function getMaxSequenceForDateKey(
  reports: Array<{ trackingCode?: string | null }>,
  dateKey: string
): number {
  let maxSeq = 0;
  for (const report of reports) {
    const seq = parseTrackingCodeSequenceForDate(report?.trackingCode, dateKey);
    if (seq !== null && seq > maxSeq) {
      maxSeq = seq;
    }
  }
  return maxSeq;
}

/**
 * Computes the highest pure numeric report ID from an array of existing reports.
 */
export function getMaxNumericReportId(
  reports: Array<{ id?: string | number | null }>
): number {
  let maxId = 0;
  for (const report of reports) {
    if (report?.id === undefined || report?.id === null) continue;
    const raw = String(report.id).trim();
    if (!/^\d+$/.test(raw)) continue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed > maxId) {
      maxId = parsed;
    }
  }
  return maxId;
}

const RETRYABLE_ERROR_CODES = new Set([
  'aborted',
  'failed-precondition',
  'unavailable',
  'deadline-exceeded',
  'resource-exhausted',
  'internal',
]);

/**
 * Identifies transient/contention Firestore errors eligible for bounded retry.
 */
export function isRetryableTransactionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  const rawCode = typeof err.code === 'string' ? err.code.toLowerCase().trim() : '';
  const normalizedCode = rawCode.replace(/^firestore\//, '');

  if (normalizedCode && RETRYABLE_ERROR_CODES.has(normalizedCode)) {
    return true;
  }

  // Explicitly never retry authorization or schema errors.
  if (
    normalizedCode === 'permission-denied' ||
    normalizedCode === 'unauthenticated' ||
    normalizedCode === 'invalid-argument' ||
    normalizedCode === 'not-found' ||
    normalizedCode === 'already-exists'
  ) {
    return false;
  }

  const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
  return (
    msg.includes('too much contention') ||
    msg.includes('transaction was aborted') ||
    msg.includes('cross-transaction contention') ||
    msg.includes('aborted due to')
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRetryableError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'aborted';
  return err;
}

/**
 * Executes an async transaction operation with bounded exponential backoff + jitter.
 */
export async function runWithTransactionRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<{ result: T; attempts: number }> {
  const maxRetries = Math.max(0, options.maxRetries ?? 5);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 45);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 1200);
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const result = await operation(attempt);
      return { result, attempts: attempt };
    } catch (error) {
      if (attempt > maxRetries || !isRetryableTransactionError(error)) {
        throw error;
      }
      const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
      const jitter = Math.floor(random() * exponential * 0.4);
      const delayMs = Math.min(maxDelayMs, exponential + jitter);
      options.onRetry?.(attempt, error, delayMs);
      await sleep(delayMs);
    }
  }
}

/**
 * Atomically allocates a unique daily Iraq-timezone tracking code (BDR-YYYYMMDD-N)
 * and a unique numeric report ID, then creates the report document inside one transaction.
 * Existing reports are never mutated or overwritten.
 */
export async function allocateTrackingCodeAndCreateReportWithStore<
  TReport extends Record<string, any> & {
    id: string;
    trackingCode: string;
    createdAt: string;
    updatedAt: string;
  }
>(
  params: AllocateAndCreateReportParams<TReport>
): Promise<AllocatedReportResult<TReport>> {
  const reportsCollection = params.reportsCollection ?? 'reports';
  const countersCollection = params.countersCollection ?? REPORT_COUNTERS_COLLECTION;
  const globalCounterDocId = params.globalCounterDocId ?? GLOBAL_REPORT_ID_COUNTER_DOC;
  const seedMinSeq = Math.max(0, Math.floor(params.seedMinSeq ?? 0));
  const seedMinNumericId = Math.max(0, Math.floor(params.seedMinNumericId ?? 0));

  const { result, attempts } = await runWithTransactionRetry(
    async () => {
      const nowDate = params.now ?? new Date();
      const dateKey = getIraqDateKey(nowDate);
      const nowIso = nowDate.toISOString();

      return params.store.runTransaction(async (tx) => {
        // Firestore rule: ALL reads MUST happen before ANY writes.
        const dailySnap = await tx.get<CounterDocData>(countersCollection, dateKey);
        const globalSnap = await tx.get<CounterDocData>(
          countersCollection,
          globalCounterDocId
        );

        const dailyExists = dailySnap.exists();
        const rawDailySeq = Number(dailySnap.data()?.lastSeq ?? 0);
        const validDailySeq =
          Number.isFinite(rawDailySeq) && rawDailySeq >= 0 ? Math.floor(rawDailySeq) : 0;
        const nextDailySeq = dailyExists ? validDailySeq + 1 : seedMinSeq + 1;

        const globalExists = globalSnap.exists();
        const rawGlobalId = Number(globalSnap.data()?.lastSeq ?? 0);
        const validGlobalId =
          Number.isFinite(rawGlobalId) && rawGlobalId >= 0 ? Math.floor(rawGlobalId) : 0;

        let candidateNumericId = globalExists ? validGlobalId + 1 : seedMinNumericId + 1;
        let foundFreeId = false;

        for (let hop = 0; hop < MAX_COLLISION_ID_SKIP_ATTEMPTS; hop += 1) {
          const existingReportSnap = await tx.get(
            reportsCollection,
            String(candidateNumericId)
          );
          if (!existingReportSnap.exists()) {
            foundFreeId = true;
            break;
          }
          candidateNumericId += 1;
        }

        if (!foundFreeId) {
          throw createRetryableError(
            'Unable to locate a free numeric report ID within retry window.'
          );
        }

        const reportId = String(candidateNumericId);
        const trackingCode = formatTrackingCode(dateKey, nextDailySeq);
        const reportData = params.buildReport({
          reportId,
          trackingCode,
          dateKey,
          sequence: nextDailySeq,
          nowIso,
        });

        // Atomic writes: daily counter + global numeric ID counter + report document.
        const dailyPayload: CounterDocData = {
          counterId: dateKey,
          dateKey,
          lastSeq: nextDailySeq,
          updatedAt: nowIso,
          lastReportId: reportId,
        };
        if (dailyExists) {
          tx.update(countersCollection, dateKey, {
            lastSeq: nextDailySeq,
            updatedAt: nowIso,
            lastReportId: reportId,
          });
        } else {
          tx.set(countersCollection, dateKey, dailyPayload);
        }

        const globalPayload: CounterDocData = {
          counterId: globalCounterDocId,
          lastSeq: candidateNumericId,
          updatedAt: nowIso,
          lastReportId: reportId,
        };
        if (globalExists) {
          tx.update(countersCollection, globalCounterDocId, {
            lastSeq: candidateNumericId,
            updatedAt: nowIso,
            lastReportId: reportId,
          });
        } else {
          tx.set(countersCollection, globalCounterDocId, globalPayload);
        }

        tx.set(reportsCollection, reportId, reportData);

        return {
          report: reportData,
          reportId,
          trackingCode,
          dateKey,
          sequence: nextDailySeq,
        };
      });
    },
    params.retryOptions
  );

  return {
    ...result,
    attempts,
  };
}

/**
 * Creates a Firestore-backed transaction store adapter using Firebase SDK `runTransaction`.
 */
export function createFirestoreCounterStore(
  firestoreDb: Firestore
): ReportCounterTransactionStore {
  return {
    runTransaction: async <T>(updateFunction: (tx: ReportCounterTx) => Promise<T>) => {
      return runTransaction(firestoreDb, async (firebaseTx) => {
        const txAdapter: ReportCounterTx = {
          get: async <TDoc = Record<string, any>>(
            collectionName: string,
            docId: string
          ): Promise<TransactionDocumentSnapshot<TDoc>> => {
            const snap = await firebaseTx.get(doc(firestoreDb, collectionName, docId));
            return {
              exists: () => snap.exists(),
              data: () => snap.data() as TDoc | undefined,
            };
          },
          set: (collectionName: string, docId: string, data: Record<string, any>) => {
            firebaseTx.set(doc(firestoreDb, collectionName, docId), data);
          },
          update: (collectionName: string, docId: string, data: Record<string, any>) => {
            firebaseTx.update(doc(firestoreDb, collectionName, docId), data);
          },
        };
        return updateFunction(txAdapter);
      });
    },
  };
}

/**
 * Production helper: allocates a unique Iraq-timezone daily tracking code and numeric ID
 * centrally via Firestore transaction and creates the report atomically.
 */
export async function submitReportWithCentralTrackingCode<
  TReport extends Record<string, any> & {
    id: string;
    trackingCode: string;
    createdAt: string;
    updatedAt: string;
  }
>(params: {
  db: Firestore;
  reportsCollection?: string;
  existingReports?: Array<{ id?: string | number | null; trackingCode?: string | null }>;
  now?: Date;
  buildReport: (allocated: {
    reportId: string;
    trackingCode: string;
    dateKey: string;
    sequence: number;
    nowIso: string;
  }) => TReport;
  retryOptions?: RetryOptions;
}): Promise<AllocatedReportResult<TReport>> {
  const now = params.now ?? new Date();
  const dateKey = getIraqDateKey(now);
  const existingReports = params.existingReports ?? [];
  const seedMinSeq = getMaxSequenceForDateKey(existingReports, dateKey);
  const seedMinNumericId = getMaxNumericReportId(existingReports);
  const store = createFirestoreCounterStore(params.db);

  return allocateTrackingCodeAndCreateReportWithStore({
    store,
    reportsCollection: params.reportsCollection,
    now,
    seedMinSeq,
    seedMinNumericId,
    buildReport: params.buildReport,
    retryOptions: params.retryOptions,
  });
}
