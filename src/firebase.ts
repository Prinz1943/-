import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  getFirestore,
  doc,
  getDocFromServer,
  collection,
  onSnapshot,
  setDoc,
  deleteDoc,
  getDocs,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { Executive, ScheduleItem, DocumentSettings } from './types/schedule';
import { INITIAL_EXECUTIVES, INITIAL_SCHEDULES, INITIAL_SETTINGS } from './data/initialData';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Test Connection per critical requirement
export async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();

// --- Firestore Data Operations ---

export const CLEANUP_MANOON_KEY = 'lopburi_cleanup_manoon_v1';

export function isManoonOmchon(exec: { id?: string; name?: string }): boolean {
  if (exec.id === 'exec-6') return true;
  if (!exec.name) return false;
  return exec.name.replace(/\s+/g, '').includes('มนูญโอมชล');
}

/**
 * Seed initial data if collections are empty in Firestore.
 * Also performs a one-time cleanup of the removed executive (นายมนูญ โอมชล) and his schedules,
 * without re-adding deleted executives on subsequent reloads.
 */
export async function seedInitialDataIfEmpty(): Promise<void> {
  try {
    const [execSnap, schedSnap, settingsSnap] = await Promise.all([
      getDocs(collection(db, 'executives')),
      getDocs(collection(db, 'schedules')),
      getDocs(collection(db, 'settings')),
    ]);

    const removedExecIds = new Set<string>(['exec-6']);
    const needsManoonCleanup =
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(CLEANUP_MANOON_KEY) !== 'done';

    if (execSnap.empty) {
      console.log('Seeding initial executives to Firestore...');
      const batch = writeBatch(db);
      for (const exec of INITIAL_EXECUTIVES) {
        batch.set(doc(db, 'executives', exec.id), exec);
      }
      await batch.commit();
    } else if (needsManoonCleanup) {
      const cleanupBatch = writeBatch(db);
      let deleteCount = 0;

      execSnap.forEach((d) => {
        const data = d.data() as Executive;
        if (isManoonOmchon({ id: d.id, name: data?.name })) {
          removedExecIds.add(d.id);
          cleanupBatch.delete(doc(db, 'executives', d.id));
          deleteCount++;
        }
      });

      schedSnap.forEach((d) => {
        const data = d.data() as ScheduleItem;
        if (data?.executiveId && removedExecIds.has(data.executiveId)) {
          cleanupBatch.delete(doc(db, 'schedules', d.id));
          deleteCount++;
        }
      });

      if (deleteCount > 0) {
        await cleanupBatch.commit();
      }
    }

    if (schedSnap.empty) {
      console.log('Seeding initial schedules to Firestore...');
      const batch = writeBatch(db);
      for (const item of INITIAL_SCHEDULES) {
        batch.set(doc(db, 'schedules', item.id), item);
      }
      await batch.commit();
    }

    if (settingsSnap.empty) {
      console.log('Seeding initial settings to Firestore...');
      await setDoc(doc(db, 'settings', 'config'), INITIAL_SETTINGS);
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(CLEANUP_MANOON_KEY, 'done');
    }
  } catch (error) {
    console.warn('Initial seeding note:', error);
  }
}

/**
 * Save single schedule item to Firestore
 */
export async function saveScheduleToFirestore(item: ScheduleItem): Promise<void> {
  const path = `schedules/${item.id}`;
  try {
    await setDoc(doc(db, 'schedules', item.id), {
      ...item,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Delete schedule item from Firestore
 */
export async function deleteScheduleFromFirestore(id: string): Promise<void> {
  const path = `schedules/${id}`;
  try {
    await deleteDoc(doc(db, 'schedules', id));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Save executive to Firestore
 */
export async function saveExecutiveToFirestore(exec: Executive): Promise<void> {
  const path = `executives/${exec.id}`;
  try {
    await setDoc(doc(db, 'executives', exec.id), exec);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Delete executive from Firestore along with any associated schedule items
 */
export async function deleteExecutiveFromFirestore(id: string, scheduleIds: string[] = []): Promise<void> {
  const path = `executives/${id}`;
  try {
    if (scheduleIds.length === 0) {
      await deleteDoc(doc(db, 'executives', id));
      return;
    }
    const batch = writeBatch(db);
    batch.delete(doc(db, 'executives', id));
    for (const sid of scheduleIds) {
      batch.delete(doc(db, 'schedules', sid));
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Batch delete multiple executives and optional associated schedules from Firestore
 */
export async function deleteExecutivesBatchFromFirestore(
  execIds: string[],
  scheduleIds: string[] = []
): Promise<void> {
  if (execIds.length === 0 && scheduleIds.length === 0) return;
  const path = 'executives';
  try {
    const batch = writeBatch(db);
    for (const id of execIds) {
      batch.delete(doc(db, 'executives', id));
    }
    for (const sid of scheduleIds) {
      batch.delete(doc(db, 'schedules', sid));
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

/**
 * Save settings to Firestore
 */
export async function saveSettingsToFirestore(settings: DocumentSettings): Promise<void> {
  const path = 'settings/config';
  try {
    await setDoc(doc(db, 'settings', 'config'), settings);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Batch save executives (e.g. after reordering)
 */
export async function batchSaveExecutivesToFirestore(execs: Executive[]): Promise<void> {
  const path = 'executives';
  try {
    const batch = writeBatch(db);
    for (const e of execs) {
      batch.set(doc(db, 'executives', e.id), e);
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Batch save schedules (e.g. after drag-and-drop reordering)
 */
export async function batchSaveSchedulesToFirestore(scheds: ScheduleItem[]): Promise<void> {
  const path = 'schedules';
  try {
    const batch = writeBatch(db);
    for (const s of scheds) {
      batch.set(doc(db, 'schedules', s.id), s);
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}


/**
 * Batch restore data to Firestore
 */
export async function batchRestoreDataToFirestore(
  execs: Executive[],
  scheds: ScheduleItem[],
  setts: DocumentSettings
): Promise<void> {
  try {
    const batch = writeBatch(db);
    for (const e of execs) {
      batch.set(doc(db, 'executives', e.id), e);
    }
    for (const s of scheds) {
      batch.set(doc(db, 'schedules', s.id), s);
    }
    batch.set(doc(db, 'settings', 'config'), setts);
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'batch-restore');
  }
}

