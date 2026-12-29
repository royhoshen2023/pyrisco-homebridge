import type { PlatformConfig } from 'homebridge';

import { GROUP_ID_TO_NAME, GroupName } from './lib/common.js';

/** What a HomeKit arm mode does on the panel. */
export type ArmAction = 'arm' | 'partial' | `group-${GroupName}` | 'none';

export type SensorKind = 'motion' | 'contact' | 'occupancy' | 'none';

export interface ZoneOverride {
  id: number;
  sensor?: SensorKind;
  name?: string;
}

export interface RiscoConfig {
  name: string;
  connection: 'local' | 'cloud';
  // Local
  host: string;
  port: number;
  code: string;
  encoding: string;
  concurrency: number;
  communicationDelay: number;
  // Cloud
  username: string;
  password: string;
  pin: string;
  language: string;
  // HomeKit
  armModes: { away: ArmAction; stay: ArmAction; night: ArmAction };
  defaultSensor: SensorKind;
  zones: ZoneOverride[];
  bypassSwitches: boolean;
  logEvents: boolean;
}

const ACTIONS: readonly string[] = ['arm', 'partial', 'none', ...GROUP_ID_TO_NAME.map((g) => `group-${g}`)];
const SENSORS: readonly string[] = ['motion', 'contact', 'occupancy', 'none'];

export class ConfigError extends Error {}

function str(value: unknown, fallback = ''): string {
  return value === undefined || value === null ? fallback : String(value).trim();
}

function int(value: unknown, fallback: number, name: string): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new ConfigError(`"${name}" must be a non-negative number`);
  }
  return n;
}

function action(value: unknown, fallback: ArmAction, name: string): ArmAction {
  const v = str(value, fallback);
  if (!ACTIONS.includes(v)) {
    throw new ConfigError(`"armModes.${name}" must be one of ${ACTIONS.join(', ')}`);
  }
  return v as ArmAction;
}

function sensor(value: unknown, fallback: SensorKind, name: string): SensorKind {
  const v = str(value, fallback);
  if (!SENSORS.includes(v)) {
    throw new ConfigError(`"${name}" must be one of ${SENSORS.join(', ')}`);
  }
  return v as SensorKind;
}

/** Validate the user's config and fill in defaults. */
export function parseConfig(config: PlatformConfig): RiscoConfig {
  const connection = str(config.connection, 'local');
  if (connection !== 'local' && connection !== 'cloud') {
    throw new ConfigError('"connection" must be "local" or "cloud"');
  }
  const parsed: RiscoConfig = {
    name: str(config.name, 'Risco'),
    connection,
    host: str(config.host),
    port: int(config.port, 1000, 'port'),
    code: str(config.code),
    encoding: str(config.encoding, 'utf-8'),
    concurrency: Math.max(1, int(config.concurrency, 4, 'concurrency')),
    communicationDelay: int(config.communicationDelay, 0, 'communicationDelay'),
    username: str(config.username),
    password: str(config.password),
    pin: str(config.pin),
    language: str(config.language, 'en'),
    armModes: {
      away: action(config.armModes?.away, 'arm', 'away'),
      stay: action(config.armModes?.stay, 'partial', 'stay'),
      night: action(config.armModes?.night, 'none', 'night'),
    },
    defaultSensor: sensor(config.defaultSensor, 'motion', 'defaultSensor'),
    zones: [],
    bypassSwitches: Boolean(config.bypassSwitches),
    logEvents: config.logEvents === undefined ? true : Boolean(config.logEvents),
  };
  try {
    new TextDecoder(parsed.encoding);
  } catch {
    throw new ConfigError(`"encoding" ${JSON.stringify(parsed.encoding)} is not a text encoding Node.js knows, ` +
      'such as utf-8 or windows-1255');
  }
  if (connection === 'local' && (!parsed.host || !parsed.code)) {
    throw new ConfigError('"host" and "code" are required for a local connection');
  }
  if (connection === 'cloud' && (!parsed.username || !parsed.password || !parsed.pin)) {
    throw new ConfigError('"username", "password" and "pin" are required for a cloud connection');
  }
  if (parsed.armModes.away === 'none' && parsed.armModes.stay === 'none' && parsed.armModes.night === 'none') {
    throw new ConfigError('At least one of the arm modes must do something');
  }
  if (Array.isArray(config.zones)) {
    for (const [i, z] of (config.zones as Record<string, unknown>[]).entries()) {
      const id = Number(z?.id);
      if (!Number.isInteger(id)) {
        throw new ConfigError(`"zones[${i}].id" must be a whole number`);
      }
      parsed.zones.push({
        id,
        sensor: z.sensor === undefined ? undefined : sensor(z.sensor, 'motion', `zones[${i}].sensor`),
        name: z.name === undefined ? undefined : str(z.name),
      });
    }
  }
  return parsed;
}
