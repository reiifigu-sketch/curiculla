import type { MaterialType, MaterialUnit } from "./demoData";

export type ReportingPeriod = "7" | "30" | "90";

export interface ActivityPoint {
  label: string;
  date: string;
  hours: number;
}

export interface MaterialConsumptionRow {
  material: string;
  type: MaterialType;
  amount: number;
  unit: MaterialUnit;
}

export interface AnalyticsSnapshot {
  periodDays: number;
  startDate: string;
  endDate: string;
  printingHours: number;
  previousPrintingHours: number | null;
  activity: ActivityPoint[];
  printerStateMinutes: {
    printing: number;
    idle: number;
    maintenance: number;
    offline: number;
  };
  materialConsumption: MaterialConsumptionRow[];
  quality: {
    successfulOrders: number;
    failedOrders: number;
    rejectedPrints: number;
    onTimeOrders: number;
  };
}

const endDate = new Date();
endDate.setHours(12, 0, 0, 0);

function dateAtOffset(offset: number): string {
  const date = new Date(endDate);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString();
}

function makeDailyActivity(days: number, values: number[]): ActivityPoint[] {
  return values.slice(-days).map((hours, index, items) => {
    const offset = -(items.length - index - 1);
    const date = dateAtOffset(offset);
    return {
      label: new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" }).format(new Date(date)),
      date,
      hours,
    };
  });
}

function makeIntervalActivity(values: number[]): ActivityPoint[] {
  return values.map((hours, index) => {
    const startOffset = -(89 - index * 6);
    const endOffset = startOffset + 5;
    const start = dateAtOffset(startOffset);
    const end = dateAtOffset(endOffset);
    const startLabel = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" }).format(new Date(start));
    const endLabel = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" }).format(new Date(end));
    return {
      label: `${startLabel}–${endLabel}`,
      date: start,
      hours,
    };
  });
}

const activity30 = [
  8.2, 7.4, 9.1, 6.8, 10.2, 11.4, 8.9, 9.6, 7.8, 10.8,
  12.1, 9.4, 8.7, 11.2, 10.5, 9.8, 12.6, 11.7, 8.3, 9.9,
  10.4, 12.8, 11.1, 9.2, 10.7, 12.4, 11.8, 10.1, 9.7, 14.6,
];

export const analyticsByPeriod: Record<ReportingPeriod, AnalyticsSnapshot> = {
  "7": {
    periodDays: 7,
    startDate: dateAtOffset(-6),
    endDate: dateAtOffset(0),
    printingHours: 78.5,
    previousPrintingHours: 72,
    activity: makeDailyActivity(7, activity30),
    printerStateMinutes: { printing: 12300, idle: 4800, maintenance: 1200, offline: 600 },
    materialConsumption: [
      { material: "PLA Matte", type: "PLA", amount: 3.6, unit: "kg" },
      { material: "PLA Basic", type: "PLA", amount: 2.6, unit: "kg" },
      { material: "PETG Basic", type: "PETG", amount: 4.1, unit: "kg" },
      { material: "ABS Pro", type: "ABS", amount: 1.9, unit: "kg" },
      { material: "Resin Tough", type: "Resin", amount: 0.28, unit: "l" },
      { material: "Поддержка PVA", type: "Other", amount: 0.7, unit: "kg" },
    ],
    quality: { successfulOrders: 18, failedOrders: 2, rejectedPrints: 3, onTimeOrders: 16 },
  },
  "30": {
    periodDays: 30,
    startDate: dateAtOffset(-29),
    endDate: dateAtOffset(0),
    printingHours: activity30.reduce((sum, hours) => sum + hours, 0),
    previousPrintingHours: 276.4,
    activity: makeDailyActivity(30, activity30),
    printerStateMinutes: { printing: 34560, idle: 15552, maintenance: 4608, offline: 2880 },
    materialConsumption: [
      { material: "PLA Matte", type: "PLA", amount: 8.4, unit: "kg" },
      { material: "PLA Basic", type: "PLA", amount: 5.8, unit: "kg" },
      { material: "PETG Basic", type: "PETG", amount: 9.8, unit: "kg" },
      { material: "ABS Pro", type: "ABS", amount: 5.4, unit: "kg" },
      { material: "Resin Tough", type: "Resin", amount: 1.1, unit: "l" },
      { material: "Поддержка PVA", type: "Other", amount: 1.8, unit: "kg" },
    ],
    quality: { successfulOrders: 72, failedOrders: 8, rejectedPrints: 12, onTimeOrders: 65 },
  },
  "90": {
    periodDays: 90,
    startDate: dateAtOffset(-89),
    endDate: dateAtOffset(0),
    printingHours: 887,
    previousPrintingHours: 804.1,
    activity: makeIntervalActivity([48, 52, 49, 55, 58, 54, 61, 57, 63, 59, 66, 62, 68, 64, 71]),
    printerStateMinutes: { printing: 100224, idle: 50112, maintenance: 12096, offline: 10368 },
    materialConsumption: [
      { material: "PLA Matte", type: "PLA", amount: 22.8, unit: "kg" },
      { material: "PLA Basic", type: "PLA", amount: 15.8, unit: "kg" },
      { material: "PETG Basic", type: "PETG", amount: 27.4, unit: "kg" },
      { material: "ABS Pro", type: "ABS", amount: 16.2, unit: "kg" },
      { material: "Resin Tough", type: "Resin", amount: 3.2, unit: "l" },
      { material: "Поддержка PVA", type: "Other", amount: 5.1, unit: "kg" },
    ],
    quality: { successfulOrders: 201, failedOrders: 22, rejectedPrints: 31, onTimeOrders: 180 },
  },
};

export interface AggregatedConsumption {
  type: MaterialType;
  amount: number;
  unit: MaterialUnit;
}

export function aggregateConsumption(rows: MaterialConsumptionRow[]): AggregatedConsumption[] {
  const grouped = new Map<MaterialType, AggregatedConsumption>();
  rows.forEach((row) => {
    const current = grouped.get(row.type);
    if (current) {
      if (current.unit !== row.unit) {
        throw new Error(`Материал ${row.type} содержит несовместимые единицы измерения`);
      }
      current.amount += row.amount;
    } else {
      grouped.set(row.type, { type: row.type, amount: row.amount, unit: row.unit });
    }
  });
  return [...grouped.values()];
}

export function getPrinterStateShares(snapshot: AnalyticsSnapshot): Array<{ key: keyof AnalyticsSnapshot["printerStateMinutes"]; label: string; value: number }> {
  const total = Object.values(snapshot.printerStateMinutes).reduce((sum, minutes) => sum + minutes, 0);
  const labels = {
    printing: "Печать",
    idle: "Ожидание",
    maintenance: "Обслуживание",
    offline: "Офлайн",
  };
  const keys = Object.keys(snapshot.printerStateMinutes) as Array<keyof AnalyticsSnapshot["printerStateMinutes"]>;
  const raw = keys.map((key) => ({ key, exact: total ? snapshot.printerStateMinutes[key] / total * 100 : 0 }));
  const values = raw.map(({ key, exact }) => ({ key, value: Math.floor(exact), exact }));
  let remainder = 100 - values.reduce((sum, item) => sum + item.value, 0);
  [...values].sort((a, b) => b.exact - b.value - (a.exact - a.value)).forEach((item) => {
    if (remainder <= 0) return;
    item.value += 1;
    remainder -= 1;
  });
  return values.map(({ key, value }) => ({ key, label: labels[key], value }));
}
