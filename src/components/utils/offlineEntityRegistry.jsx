import { Patient } from '@/entities/Patient';
import { Delivery } from '@/entities/Delivery';
import { AppUser } from '@/entities/AppUser';
import { City } from '@/entities/City';
import { Store } from '@/entities/Store';
import { Company } from '@/entities/Company';
import { InterStoreLocation } from '@/entities/InterStoreLocation';
import { Payroll } from '@/entities/Payroll';

export const OFFLINE_ENTITY_STORE_KEYS = {
  Patient: 'PATIENTS',
  Delivery: 'DELIVERIES',
  AppUser: 'APP_USERS',
  City: 'CITIES',
  Store: 'STORES',
  Company: 'COMPANIES',
  InterStoreLocation: 'INTER_STORE_LOCATIONS',
  Payroll: 'PAYROLL',
  DemoPatient: 'PATIENTS',
  DemoRoute: 'DELIVERIES',
  DemoAppUser: 'APP_USERS',
  DemoStore: 'STORES',
  DemoCompany: 'COMPANIES',
  StatHoliday: 'STAT_HOLIDAYS'
};

export const OFFLINE_SYNC_ENTITY_CLIENTS = {
  Patient,
  Delivery,
  AppUser,
  City,
  Store,
  Company,
  InterStoreLocation,
  Payroll
};

export const OFFLINE_MUTATION_ENTITY_NAMES = ['Patient', 'Delivery', 'AppUser', 'City', 'Store', 'Company', 'Payroll'];

export const getOfflineStoreName = (offlineDB, entityName) => {
  const storeKey = OFFLINE_ENTITY_STORE_KEYS[entityName];
  return storeKey ? offlineDB.STORES[storeKey] : null;
};

export const isOfflineManagedEntity = (entityName) => Boolean(OFFLINE_ENTITY_STORE_KEYS[entityName]);