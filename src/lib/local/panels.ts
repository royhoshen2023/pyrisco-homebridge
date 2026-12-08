/** Panel capabilities by model, ported from pyrisco/local/panels.py. */

export interface PanelCapabilities {
  panelType: string;
  panelModel: string;
  panelFirmware: string;
  maxZones: number;
  maxPartitions: number;
  maxOutputs: number;
}

type Caps = Omit<PanelCapabilities, 'panelType' | 'panelFirmware'>;

function firmwareParts(firmware: string): number[] {
  return firmware.split('.').map((p) => {
    const n = parseInt(p, 10);
    if (Number.isNaN(n)) {
      throw new RangeError(`Unreadable firmware version: ${firmware}`);
    }
    return n;
  });
}

const PANELS: Record<string, (firmware: string) => Caps> = {
  RW032: () => ({ panelModel: 'Agility 4', maxZones: 32, maxPartitions: 3, maxOutputs: 4 }),
  RW132: () => ({ panelModel: 'Agility', maxZones: 36, maxPartitions: 3, maxOutputs: 4 }),
  RW232: () => ({ panelModel: 'WiComm', maxZones: 36, maxPartitions: 3, maxOutputs: 4 }),
  RW332: () => ({ panelModel: 'WiCommPro', maxZones: 36, maxPartitions: 3, maxOutputs: 4 }),
  RP432: (firmware) => {
    const major = firmwareParts(firmware)[0];
    return major >= 3
      ? { panelModel: 'LightSys', maxZones: 50, maxPartitions: 4, maxOutputs: 32 }
      : { panelModel: 'LightSys', maxZones: 32, maxPartitions: 4, maxOutputs: 14 };
  },
  RP432MP: () => ({ panelModel: 'LightSys+', maxZones: 512, maxPartitions: 32, maxOutputs: 196 }),
  RW432MPV: () => ({ panelModel: 'LightSys Air', maxZones: 128, maxPartitions: 32, maxOutputs: 4 }),
  RP512: (firmware) => {
    const [a = 0, b = 0, c = 0, d = 0] = firmwareParts(firmware);
    const big = a > 1 || (a === 1 && b > 2) || (a === 1 && b === 2 && c > 0) || (a === 1 && b === 2 && c === 0 && d >= 7);
    return { panelModel: 'ProsysPlus|GTPlus', maxZones: big ? 128 : 64, maxPartitions: 32, maxOutputs: 262 };
  },
};

export function panelCapabilities(panelType: string, firmware: string): PanelCapabilities {
  const normalized = panelType.split(':')[0];
  const fw = firmware.split(' ')[0];
  const caps = PANELS[normalized];
  if (!caps) {
    throw new RangeError(`Unsupported panel type: ${panelType}`);
  }
  return { ...caps(fw), panelType, panelFirmware: fw };
}
