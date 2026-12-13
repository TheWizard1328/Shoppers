import { offlineDB } from './offlineDatabase';
import { getOfflineStoreName, OFFLINE_SYNC_ENTITY_CLIENTS } from './offlineEntityRegistry';

const buildTempEntityId = (entityName) => `temp_${entityName.toLowerCase()}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

// COMPANY STAMP (owner report Dec 2 2026): every entity that carries a company_id
// must be born with one. Store/AppUser/Payroll all go through here from their admin
// pages, and the forms do not always carry the field.
const COMPANY_SCOPED_ENTITIES = ['Store', 'AppUser', 'Payroll', 'InterStoreLocation'];

export const createGenericEntityLocal = async ({ entityName, entityData, mutationsPaused, notifyMutation }) => {
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  let stampedData = entityData;
  // OWNER REPORT (Dec 13 2026): a store's company must be a real choice. An explicit
  // null (the form's "No company") is honoured; only a MISSING or empty company_id is
  // stamped with the default, so programmatic creates keep the Dec 2 invariant.
  const _companyChosenAsNone = entityData && Object.prototype.hasOwnProperty.call(entityData, 'company_id') && entityData.company_id === null;
  if (COMPANY_SCOPED_ENTITIES.includes(entityName) && !_companyChosenAsNone && !String(entityData?.company_id || '').trim()) {
    const { resolveDeliveryCompanyId } = await import('./deliveryIdentity');
    stampedData = { ...entityData, company_id: resolveDeliveryCompanyId() };
  }

  const Entity = OFFLINE_SYNC_ENTITY_CLIENTS[entityName];
  const storeName = getOfflineStoreName(offlineDB, entityName);
  if (!Entity || !storeName) {
    throw new Error(`Unsupported offline entity: ${entityName}`);
  }

  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    const tempId = entityData.id || buildTempEntityId(entityName);
    const localRecord = {
      ...stampedData,
      id: tempId,
      created_date: new Date().toISOString(),
      updated_date: new Date().toISOString(),
      _isLocal: true
    };

    await offlineDB.bulkSave(storeName, [localRecord]);
    notifyMutation({ type: 'create', entity: entityName, id: tempId, data: localRecord });

    try {
      const backendRecord = await Entity.create(stampedData);
      await offlineDB.deleteRecord(storeName, tempId);
      await offlineDB.bulkSave(storeName, [backendRecord]);
      notifyMutation({ type: 'replace', entity: entityName, oldId: tempId, newId: backendRecord.id, data: backendRecord });
      smartRefreshManager.restart();
      return backendRecord;
    } catch {
      await offlineDB.addPendingMutation({
        operation: 'create',
        entity: entityName,
        recordId: tempId,
        payload: stampedData
      });
      smartRefreshManager.restart();
      return localRecord;
    }
  } catch (error) {
    smartRefreshManager.restart();
    throw error;
  }
};

export const updateGenericEntityLocal = async ({ entityName, recordId, updates, mutationsPaused, notifyMutation }) => {
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  const Entity = OFFLINE_SYNC_ENTITY_CLIENTS[entityName];
  const storeName = getOfflineStoreName(offlineDB, entityName);
  if (!Entity || !storeName) {
    throw new Error(`Unsupported offline entity: ${entityName}`);
  }

  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    const existingRecord = await offlineDB.getById(storeName, recordId);
    if (!existingRecord) {
      throw new Error(`${entityName} ${recordId} not found in local database`);
    }

    const updatedRecord = {
      ...existingRecord,
      ...updates,
      updated_date: new Date().toISOString()
    };

    await offlineDB.bulkSave(storeName, [updatedRecord]);
    notifyMutation({ type: 'update', entity: entityName, id: recordId, data: updatedRecord });

    try {
      await Entity.update(recordId, updates);
    } catch {
      await offlineDB.addPendingMutation({
        operation: 'update',
        entity: entityName,
        recordId,
        payload: updates
      });
    }

    smartRefreshManager.restart();
    return updatedRecord;
  } catch (error) {
    smartRefreshManager.restart();
    throw error;
  }
};

export const deleteGenericEntityLocal = async ({ entityName, recordId, mutationsPaused, notifyMutation }) => {
  if (mutationsPaused) {
    throw new Error('Mutations are paused during route optimization');
  }

  const Entity = OFFLINE_SYNC_ENTITY_CLIENTS[entityName];
  const storeName = getOfflineStoreName(offlineDB, entityName);
  if (!Entity || !storeName) {
    throw new Error(`Unsupported offline entity: ${entityName}`);
  }

  const { smartRefreshManager } = await import('./smartRefreshManager');
  smartRefreshManager.pause();

  try {
    await offlineDB.deleteRecord(storeName, recordId);
    notifyMutation({ type: 'delete', entity: entityName, id: recordId, data: null });

    try {
      await Entity.delete(recordId);
    } catch (error) {
      if (!(error.response?.status === 404 || error.message?.includes('404') || error.message?.includes('not found'))) {
        await offlineDB.addPendingMutation({
          operation: 'delete',
          entity: entityName,
          recordId
        });
      }
    }

    smartRefreshManager.restart();
    return true;
  } catch (error) {
    smartRefreshManager.restart();
    throw error;
  }
};