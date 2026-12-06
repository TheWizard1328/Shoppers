import { stampFamily } from './familyScope';

/**
 * installFamilyWriteStamp — every create in the app carries the family id.
 *
 * OWNER REQUEST (Dec 6 2026): records must be linkable and filterable per family.
 * Stamping at ~100 individual call sites would rot the moment someone adds a new
 * form, so the write path is patched once here, the same way entityReadCoalescer
 * patches reads. Only creates are stamped: an update must never move a row into a
 * different family.
 *
 * Installed from api/base44Client.js, after the read coalescer.
 */
export function installFamilyWriteStamp(base44) {
  if (!base44 || !base44.entities) return () => {};
  if (base44.__familyWriteStampInstalled) return base44.__familyWriteStampTeardown || (() => {});

  const originals = [];

  const stampOne = (entityName, prop) => {
    const entity = base44.entities[entityName];
    if (!entity || typeof entity[prop] !== 'function') return;
    const original = entity[prop].bind(entity);
    const wrapped = (...args) => {
      try {
        if (entityName === 'Family') return original(...args);
        if (prop === 'bulkCreate') {
          const rows = args[0];
          if (Array.isArray(rows)) args[0] = rows.map((row) => stampFamily(row));
          else if (rows && typeof rows === 'object') args[0] = stampFamily(rows);
        } else {
          const data = args[0];
          if (data && typeof data === 'object' && !Array.isArray(data)) args[0] = stampFamily(data);
        }
      } catch {
        // Never block a write because stamping failed; the row is simply unscoped
        // and the backfill will pick it up.
      }
      return original(...args);
    };
    originals.push({ entity, prop, original: entity[prop] });
    try { entity[prop] = wrapped; } catch { /* frozen entity map */ }
  };

  Object.keys(base44.entities).forEach((entityName) => {
    stampOne(entityName, 'create');
    stampOne(entityName, 'bulkCreate');
  });

  base44.__familyWriteStampInstalled = true;
  const teardown = () => {
    originals.forEach(({ entity, prop, original }) => {
      try { entity[prop] = original; } catch { /* ignore */ }
    });
    base44.__familyWriteStampInstalled = false;
    base44.__familyWriteStampTeardown = null;
  };
  base44.__familyWriteStampTeardown = teardown;
  return teardown;
}

export default installFamilyWriteStamp;
