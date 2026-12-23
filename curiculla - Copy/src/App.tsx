import jsQR from "jsqr";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import printerPhoto1 from "./exemple/3dprinters/IMG_20261215_233034_531 (2).png";
import printerPhoto2 from "./exemple/3dprinters/image (1) (1).png";
import printerPhoto3 from "./exemple/3dprinters/image (3).png";
import printerPhoto4 from "./exemple/3dprinters/image (4).png";
import {
  dashboardAlerts,
  dashboardWeightConsumption,
  formatMaterialAmount,
  getAvailableStock,
  getAvailableStockForOrder,
  getPrinterUtilization,
  materials,
  orders,
  printers,
  timelineEvents,
  materialCatalog,
  type AlertSeverity,
  type Printer,
  type TimelineEventType,
} from "./demoData";
import {
  createPrinter,
  createProductionOrder,
  createSupplier,
  confirmBlockedOrder as confirmApiBlockedOrder,
  confirmQueuedPurchase,
  getSimulationState,
  listSuppliers,
  loadWorkshopData,
  receiveDelivery,
  reorderPurchaseQueue,
  resetWorkshopData,
  requestStorePurchase,
  startPrinterOrder,
  transitionPrinter,
  updatePrintSpeed,
  updatePrinterSpeed,
  type ApiSimulationState,
  type ApiMaterial,
  type ApiLog,
  type ApiOrder,
  type ApiPrinter,
  type AdminResetLog,
  type PurchaseQueueItem,
  type WarehouseCapacity as ApiWarehouseCapacity,
  type WorkshopResetMode,
} from "./api";
import {
  aggregateConsumption,
  analyticsByPeriod,
  getPrinterStateShares,
  type AnalyticsSnapshot,
  type ReportingPeriod,
} from "./analyticsData";

type LogKind = "production" | "audit";
type LogSeverity = "info" | "success" | "warning" | "danger";

interface WorkshopLog {
  id: string;
  timestamp: string;
  kind: LogKind;
  category: string;
  title: string;
  description: string;
  actor: string;
  target: string;
  severity: LogSeverity;
}

interface LogPayload {
  kind: LogKind;
  category: string;
  title: string;
  description: string;
  actor?: string;
  target?: string;
  severity?: LogSeverity;
}

function buildDemoResetLogs(): AdminResetLog[] {
  const logs: AdminResetLog[] = [];
  const add = (
    timestamp: string,
    category: string,
    title: string,
    description: string,
    severity = "info",
    target = "",
  ) => logs.push({
    timestamp,
    kind: "production",
    category,
    title,
    description,
    actor: "CURICULLA · демо-набор",
    target,
    severity,
  });

  dashboardWeightConsumption.forEach((point) => {
    add(
      point.date,
      "dashboard-chart",
      "Расход материалов по весу",
      `${point.amountKg.toFixed(1)} кг за день`,
    );
  });

  (Object.entries(analyticsByPeriod) as Array<[ReportingPeriod, (typeof analyticsByPeriod)[ReportingPeriod]]>)
    .forEach(([period, snapshot]) => {
      snapshot.activity.forEach((point) => {
        add(
          point.date,
          `analytics-activity-${period}`,
          `Производственная активность · ${period} дней`,
          `${point.label}: ${point.hours.toFixed(1)} часов печати`,
        );
      });
      snapshot.materialConsumption.forEach((row) => {
        add(
          snapshot.endDate,
          `analytics-materials-${period}`,
          `Расход материала · ${period} дней`,
          `${row.material}: ${row.amount} ${row.unit}`,
          "info",
          row.material,
        );
      });
      add(
        snapshot.endDate,
        `analytics-printer-states-${period}`,
        `Состояния парка · ${period} дней`,
        Object.entries(snapshot.printerStateMinutes)
          .map(([state, minutes]) => `${state}: ${minutes} мин`)
          .join("; "),
      );
      add(
        snapshot.endDate,
        `analytics-quality-${period}`,
        `Качество производства · ${period} дней`,
        `Успешно: ${snapshot.quality.successfulOrders}; неуспешно: ${snapshot.quality.failedOrders}; отклонено: ${snapshot.quality.rejectedPrints}; в срок: ${snapshot.quality.onTimeOrders}`,
      );
    });

  return logs.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));
}

type MaterialInventoryRow = (typeof materials)[number] & { autoReorder: boolean; apiId?: number; minimumStock?: number };

function mapApiMaterial(material: ApiMaterial): MaterialInventoryRow {
  const demoMaterial = materials.find((item) => item.name === material.name);
  const stock = Number(material.total_stock);
  const availableStock = Number(material.available_stock);
  const minimumStock = Number(material.minimum_stock);
  const hasLowStock = availableStock < minimumStock;
  return {
    name: material.name,
    type: material.material_type,
    color: demoMaterial?.color ?? "#8FAFC5",
    colorName: demoMaterial?.colorName ?? material.brand ?? "Не указан",
    stock,
    reserved: Math.max(0, stock - availableStock),
    unit: material.unit,
    hours: demoMaterial && demoMaterial.stock > 0
      ? demoMaterial.hours * stock / demoMaterial.stock
      : stock * 15,
    max: Math.max(stock, minimumStock, 1),
    status: availableStock === 0
      ? "Нет доступного остатка"
      : hasLowStock
        ? "Ниже минимума"
        : "В наличии",
    expirationAt: demoMaterial?.expirationAt ?? "",
    autoReorder: false,
    apiId: material.id,
    minimumStock,
  };
}

function mapApiOrder(order: ApiOrder): typeof orders[number] {
  const material = order.materials[0];
  const durationMinutes = order.estimated_duration_minutes ?? 0;
  const isActive = order.status === "printing" || order.status === "paused";
  const statusByApiStatus: Record<ApiOrder["status"], typeof orders[number]["status"]> = {
    pending: "Ожидает",
    blocked: "Заблокирован",
    printing: "В работе",
    paused: "На паузе",
    completed: "Готов",
    failed: "Неуспешно",
    cancelled: "Отменён",
  };
  const status = statusByApiStatus[order.status];
  return {
    id: order.order_number,
    model: order.model_name,
    quantity: order.quantity,
    material: material?.material_name ?? "—",
    printer: "—",
    duration: durationMinutes
      ? isActive && order.remaining_seconds !== null
        ? formatPrintDuration(order.remaining_seconds)
        : `${Math.floor(durationMinutes / 60)}ч ${durationMinutes % 60}м`
      : "—",
    materialReservation: material && Number(material.reserved_quantity) > 0
      ? { material: material.material_name, amount: Number(material.reserved_quantity) }
      : undefined,
    materialReserved: material ? Number(material.reserved_quantity) : 0,
    materialRequired: material ? Number(material.required_quantity) : 0,
    priority: order.priority,
    status,
    completedAt: order.completed_at,
    dueAt: order.estimated_finish_at ?? "",
    acceptedAt: order.created_at,
    comment: "",
    layerHeight: "0.20 мм",
    infill: 20,
    supports: true,
    apiId: order.id,
    materialConsumed: material ? Number(material.consumed_quantity) : 0,
    printProgress: order.progress_percent,
    remainingSeconds: order.remaining_seconds ?? undefined,
  };
}

function formatPrintDuration(totalSeconds: number) {
  const remaining = Math.max(0, Math.ceil(totalSeconds));
  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const seconds = remaining % 60;
  if (hours > 0) return `${hours}ч ${minutes}м ${seconds}с`;
  return `${minutes}м ${seconds}с`;
}

function formatOperatingHours(hours: number) {
  return hours.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
}

function getPrinterTemperatureTargets(
  status: Printer["status"],
  materialType: string | undefined,
  speedPercent: number,
) {
  if (status !== "Печатает") return { nozzle: 23, bed: 23 };
  const profiles: Record<string, [number, number]> = {
    PLA: [210, 60],
    PETG: [240, 80],
    ABS: [250, 100],
    ASA: [250, 100],
    TPU: [220, 50],
  };
  const [nozzle, bed] = profiles[materialType?.toUpperCase() ?? ""] ?? [210, 60];
  const speedOffset = (speedPercent - 100) / 50;
  return {
    nozzle: nozzle + speedOffset * 10,
    bed: bed + speedOffset * 5,
  };
}

function mapApiPrinter(printer: ApiPrinter, orderRows: typeof orders): Printer {
  const linkedOrder = orderRows.find((order) => order.apiId === printer.order_id);
  const statusByApiStatus: Record<ApiPrinter["status"], Printer["status"]> = {
    available: "Свободен",
    printing: "Печатает",
    paused: "На паузе",
    maintenance: "Обслуживание",
    offline: "Офлайн",
    error: "Офлайн",
  };
  const status = statusByApiStatus[printer.status];
  return {
    name: printer.identifier,
    manufacturer: printer.manufacturer,
    model: printer.model,
    status,
    task: linkedOrder?.model ?? "Готов к заданию",
    orderId: linkedOrder?.id ?? null,
    missingMaterial: null,
    temp: printer.nozzle_temperature,
    bed: printer.bed_temperature,
    progress: linkedOrder?.printProgress ?? 0,
    speedPercent: printer.speed_percent,
    finish: linkedOrder?.remainingSeconds !== undefined
      ? formatPrintDuration(linkedOrder.remainingSeconds)
      : "—",
    operatingHours: 0,
    operatingMinutes: 0,
    monitoredMinutes: 0,
    apiId: printer.id,
  };
}
type GlobalSearchResult = {
  key: string;
  kind: "order" | "printer" | "material";
  title: string;
  subtitle: string;
  searchableText: string;
  targetId: string;
};

type SearchNavigationRequest = {
  kind: "order" | "material";
  query: string;
  token: number;
};

function normalizeSearchText(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ё/g, "е")
    .toLocaleLowerCase("ru-RU")
    .trim()
    .replace(/\s+/g, " ");
}

function matchesSearchQuery(query: string, ...values: Array<string | number | null | undefined>) {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return true;
  const searchableText = normalizeSearchText(values.filter((value) => value !== null && value !== undefined).join(" "));
  return normalizedQuery.split(" ").every((term) => searchableText.includes(term));
}

function getPrinterPauseTransition(printer: Printer, orderRows: typeof orders) {
  const linkedOrder = printer.orderId ? orderRows.find((order) => order.id === printer.orderId) : undefined;

  if (printer.status === "Печатает") {
    return {
      printer: { ...printer, status: "На паузе" as const },
      orderRows: orderRows.map((order) => order.id === printer.orderId && order.status === "В работе"
        ? { ...order, status: "На паузе" as const }
        : order),
    };
  }

  if (printer.status !== "На паузе") return null;

  if (printer.missingMaterial) {
    return {
      printer: { ...printer, status: "Нет материала" as const },
      orderRows: orderRows.map((order) => order.id === printer.orderId && (order.status === "В работе" || order.status === "На паузе")
        ? { ...order, status: "Заблокирован" as const }
        : order),
    };
  }

  if (linkedOrder && (linkedOrder.status === "В работе" || linkedOrder.status === "На паузе")) {
    return {
      printer: { ...printer, status: "Печатает" as const },
      orderRows: orderRows.map((order) => order.id === linkedOrder.id && order.status === "На паузе"
        ? { ...order, status: "В работе" as const }
        : order),
    };
  }

  return {
    printer: {
      ...printer,
      status: "Свободен" as const,
      orderId: null,
      task: "Готов к заданию",
      progress: 0,
      finish: "—",
    },
    orderRows: orderRows.map((order) => order.id === printer.orderId && order.status === "Ожидает" && order.printer === printer.name
      ? { ...order, printer: "—" }
      : order),
  };
}

type IconName =
  | "home" | "printer" | "box" | "orders" | "log" | "chart" | "settings"
  | "search" | "sun" | "moon" | "plus" | "arrow" | "alert"
  | "check" | "clock" | "filter" | "more" | "thermo" | "weight" | "qr" | "chevron";

const paths: Record<IconName, React.ReactNode> = {
  home: <><path d="m3 11 9-8 9 8"/><path d="M5 10v10h14V10M9 20v-6h6v6"/></>,
  printer: <><path d="M6 9V3h12v6M6 18h12v3H6z"/><rect x="3" y="9" width="18" height="9" rx="2"/><path d="M17 13h.01"/></>,
  box: <><path d="m21 8-9 5-9-5 9-5zM3 8v9l9 5 9-5V8M12 13v9"/></>,
  orders: <><path d="M7 3h10l2 3v15H5V6zM7 3v4h10V3"/><path d="M9 12h6M9 16h4"/></>,
  log: <><path d="M4 4h16v16H4zM8 9h8M8 13h8M8 17h5"/><path d="M8 4v3M16 4v3"/></>,
  chart: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></>,
  settings: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1z"/></>,
  search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></>,
  sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></>,
  moon: <path d="M21 15.2A9 9 0 1 1 8.8 3 7 7 0 0 0 21 15.2z"/>,
  plus: <path d="M12 5v14M5 12h14"/>,
  arrow: <path d="m9 18 6-6-6-6"/>,
  alert: <><path d="M12 3 2.7 20h18.6z"/><path d="M12 9v5M12 17h.01"/></>,
  check: <path d="m5 12 4 4L19 6"/>,
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  filter: <path d="M4 6h16M7 12h10M10 18h4"/>,
  more: <><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
  thermo: <><path d="M14 14.8V5a2 2 0 0 0-4 0v9.8a4 4 0 1 0 4 0z"/><path d="M12 9v8"/></>,
  weight: <><path d="M5 9h14l2 12H3z"/><circle cx="12" cy="9" r="4"/></>,
  qr: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v2M17 20h4M20 18v3"/></>,
  chevron: <path d="m6 9 6 6 6-6"/>,
};

function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function SearchField({ value, onChange, placeholder, ariaLabel, className = "", autoFocus = false }: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel?: string;
  className?: string;
  autoFocus?: boolean;
}) {
  return <label className={`search-field ${className}`}>
    <Icon name="search"/>
    <input
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      aria-label={ariaLabel ?? placeholder}
      autoFocus={autoFocus}
    />
    {value && <button
      type="button"
      className="search-clear-button"
      aria-label={`Очистить: ${ariaLabel ?? placeholder}`}
      onClick={(event) => {
        event.preventDefault();
        onChange("");
      }}
    >×</button>}
  </label>;
}

const nav = [
  ["Главная", "home"], ["Заказы", "orders"], ["Принтеры", "printer"], ["Материалы", "box"],
  ["Аналитика", "chart"], ["Настройки", "settings"],
] as const;

type PrinterSpecs = {
  volume: string;
  nozzle: string;
  maxNozzle: number;
  maxBed: number;
  speed: string;
  source: string;
  printTechnology: string;
  materials: string;
  layerHeight: string;
  acceleration: string;
  extruder: string;
  enclosure: string;
  connectivity: string;
  dimensions: string;
  weight: string;
  highlights: string[];
};

type PrinterCatalogItem = {
  id: string;
  manufacturer: string;
  model: string;
  technology: string;
  description: string;
  specs: PrinterSpecs;
  custom?: boolean;
};

const unknownPrinterSpecs: PrinterSpecs = {
  volume: "Не указано",
  nozzle: "Не указано",
  maxNozzle: 0,
  maxBed: 0,
  speed: "Не указано",
  source: "",
  printTechnology: "Не указано",
  materials: "Не указано",
  layerHeight: "Не указано",
  acceleration: "Не указано",
  extruder: "Не указано",
  enclosure: "Не указано",
  connectivity: "Не указано",
  dimensions: "Не указано",
  weight: "Не указано",
  highlights: [],
};

const printerCatalog: PrinterCatalogItem[] = [
  {
    id: "bambu-x1c",
    manufacturer: "Bambu Lab",
    model: "X1C",
    technology: "FDM",
    description: "Закрытый CoreXY-принтер с автоматической калибровкой и поддержкой AMS для многоцветной печати.",
    specs: {
      ...unknownPrinterSpecs,
      volume: "256 × 256 × 256 мм",
      nozzle: "Закалённая сталь · 0,4 мм",
      maxNozzle: 300,
      maxBed: 110,
      speed: "до 500 мм/с",
      source: "https://bambulab.com/en/x1",
      printTechnology: "FDM · CoreXY",
      materials: "PLA, PETG, TPU, ABS, ASA, PA, PC, композиты",
      layerHeight: "0,05–0,30 мм",
      acceleration: "до 20 000 мм/с²",
      extruder: "Direct drive · закалённые шестерни",
      enclosure: "Закрытый корпус · угольный фильтр",
      connectivity: "Wi-Fi · microSD · Bambu Studio",
      dimensions: "389 × 389 × 457 мм",
      weight: "14,13 кг",
      highlights: ["Лидарная калибровка первого слоя", "Камера для мониторинга печати", "Автоматическая калибровка вибраций", "Совместимость с AMS"],
    },
  },
  {
    id: "prusa-mk4",
    manufacturer: "Prusa",
    model: "MK4",
    technology: "FDM",
    description: "Открытый принтер с экструдером Nextruder, автоматической калибровкой и развитой экосистемой Prusa.",
    specs: {
      ...unknownPrinterSpecs,
      volume: "250 × 210 × 220 мм",
      nozzle: "Сменное сопло · 0,4 мм",
      maxNozzle: 290,
      maxBed: 120,
      speed: "до 200 мм/с",
      source: "https://help.prusa3d.com/product/mk4/",
      printTechnology: "FDM · кинематика i3",
      materials: "PLA, PETG, ASA, ABS, PC, PA, TPU",
      layerHeight: "от 0,05 мм",
      extruder: "Nextruder · direct drive",
      enclosure: "Открытая рама · корпус приобретается отдельно",
      connectivity: "Ethernet · Wi-Fi · Prusa Connect · PrusaLink",
      highlights: ["Автоматическая калибровка первого слоя", "Съёмная гибкая стальная пластина", "Офлайн-печать", "Поддержка MMU3 для нескольких материалов"],
    },
  },
  {
    id: "raise3d-pro3",
    manufacturer: "Raise3D",
    model: "Pro3",
    technology: "FDM",
    description: "Профессиональная закрытая система с двумя экструдерами для прототипирования и малых серий.",
    specs: {
      ...unknownPrinterSpecs,
      volume: "300 × 300 × 300 мм",
      nozzle: "Латунное сопло · 0,4 мм",
      maxNozzle: 300,
      maxBed: 120,
      speed: "до 150 мм/с",
      source: "https://www.raise3d.com/products/raise3d-pro3-3d-printer/",
      printTechnology: "FDM · независимые двойные экструдеры",
      materials: "PLA, ABS, ASA, PETG, TPU, PA, PC, композиты",
      layerHeight: "от 0,01 мм",
      extruder: "Два экструдера · автоматический подъём неактивного сопла",
      enclosure: "Закрытая камера · Air Flow Manager",
      connectivity: "Ethernet · Wi-Fi · USB · RaiseCloud",
      dimensions: "620 × 626 × 760 мм",
      weight: "52,5 кг",
      highlights: ["Объём при двух экструдерах: 255 × 300 × 300 мм", "HD-камера", "Автоматическая калибровка стола", "Датчики открытия дверцы и крышки"],
    },
  },
  {
    id: "bambu-p1s",
    manufacturer: "Bambu Lab",
    model: "P1S",
    technology: "FDM",
    description: "Закрытый высокоскоростной CoreXY-принтер; можно расширить для многоцветной печати системой AMS.",
    specs: {
      ...unknownPrinterSpecs,
      volume: "256 × 256 × 256 мм",
      nozzle: "Нержавеющая сталь · 0,4 мм",
      maxNozzle: 300,
      maxBed: 100,
      speed: "до 500 мм/с",
      source: "https://bambulab.com/en/p1",
      printTechnology: "FDM · CoreXY",
      materials: "PLA, PETG, TPU, ABS, ASA, PA, PC, композиты",
      layerHeight: "0,05–0,30 мм",
      acceleration: "до 20 000 мм/с²",
      extruder: "Direct drive · стальные шестерни",
      enclosure: "Закрытый корпус · угольный фильтр",
      connectivity: "Wi-Fi · microSD · Bambu Studio",
      dimensions: "389 × 389 × 458 мм",
      weight: "12,95 кг",
      highlights: ["Автоматическая калибровка стола", "Камера для мониторинга печати", "Камера с вентиляцией и фильтром", "Совместимость с AMS"],
    },
  },
  {
    id: "raise3d-pro3-hs",
    manufacturer: "Raise3D",
    model: "Pro3 HS",
    technology: "FDM",
    description: "Высокоскоростная версия профессиональной серии Pro3 для малосерийного производства.",
    specs: {
      ...unknownPrinterSpecs,
      volume: "300 × 300 × 300 мм",
      nozzle: "Сменное сопло · 0,4 мм",
      maxNozzle: 300,
      maxBed: 120,
      speed: "Высокоскоростная печать · точное значение зависит от профиля",
      source: "https://www.raise3d.com/products/raise3d-pro3-hs/",
      printTechnology: "FDM · независимые двойные экструдеры",
      materials: "PLA, ABS, ASA, PETG, TPU, PA, PC, композиты",
      layerHeight: "Зависит от сопла и профиля",
      extruder: "Два экструдера · Hyper FFF",
      enclosure: "Закрытая камера · воздушный фильтр",
      connectivity: "Ethernet · Wi-Fi · USB · RaiseCloud",
      highlights: ["Объём при двух экструдерах: 255 × 300 × 300 мм", "Встроенная технология Hyper FFF", "Автоматическое переключение и выгрузка филамента", "RFID-сенсор, Air Flow Manager, EVE Assistant и HD-камера"],
    },
  },
];

const printerPhotos: Record<string, string> = {
  "bambu-x1c": printerPhoto2,
  "prusa-mk4": printerPhoto3,
  "raise3d-pro3": printerPhoto1,
  "bambu-p1s": printerPhoto4,
  "raise3d-pro3-hs": printerPhoto3,
};

function getNextPrinterName(rows: Printer[]) {
  const existingNames = new Set(rows.map((printer) => printer.name.toLowerCase()));
  let number = 1;
  while (existingNames.has(`pr-${String(number).padStart(2, "0")}`)) number += 1;
  return `PR-${String(number).padStart(2, "0")}`;
}

function findPrinterSpecs(manufacturer: string, model: string, customModels: PrinterCatalogItem[] = []) {
  return [...printerCatalog, ...customModels].find((item) => item.manufacturer === manufacturer && item.model === model)?.specs ?? unknownPrinterSpecs;
}

function Badge({ children, tone = "blue" }: { children: React.ReactNode; tone?: string }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

function Progress({ value, tone = "" }: { value: number; tone?: string }) {
  return <div className="progress"><span className={tone} style={{ width: `${value}%` }} /></div>;
}

function Card({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <section className={`card ${className}`}>{children}</section>;
}

function SectionHead({ title, subtitle, action, onAction }: { title: string; subtitle?: string; action?: string; onAction?: () => void }) {
  return <div className="section-head"><div><h3>{title}</h3>{subtitle && <p>{subtitle}</p>}</div>{action && <button className="text-button" onClick={onAction}>{action}<Icon name="arrow" size={15}/></button>}</div>;
}

function DotSignal({ variant = 0 }: { variant?: number }) {
  const patterns = [
    [1, 2, 2, 3, 5, 7, 6, 4, 3, 2, 1],
    [1, 1, 2, 3, 4, 6, 7, 5, 3, 2, 2],
    [2, 3, 4, 6, 7, 6, 5, 4, 3, 3, 2],
    [1, 2, 4, 5, 4, 3, 2, 3, 2, 1, 1],
  ];
  const levels = patterns[variant % patterns.length];
  return <svg className="dot-signal" viewBox="0 0 126 54" aria-hidden="true">
    {levels.flatMap((level, column) => Array.from({ length: level }, (_, row) =>
      <circle key={`${column}-${row}`} cx={8 + column * 11} cy={47 - row * 7} r="2.7" className={row === level - 1 ? "peak" : ""} />
    ))}
  </svg>;
}

const alertLabels: Record<AlertSeverity, string> = {
  critical: "Критично",
  warning: "Предупреждение",
  maintenance: "Обслуживание",
  info: "Информация",
};

const printerTone = (printer: Printer) => {
  if (printer.status === "Печатает") return "green";
  if (printer.status === "Свободен") return "blue";
  if (printer.status === "На паузе") return "amber";
  if (printer.status === "Нет материала") return "red";
  if (printer.status === "Обслуживание") return "amber";
  return "gray";
};

function getPrinterOrderMaterial(printer: Printer, orderRows: typeof orders): string {
  const assignedOrder = printer.orderId
    ? orderRows.find((order) => order.id === printer.orderId)
    : undefined;
  return assignedOrder?.material ?? printer.missingMaterial ?? "—";
}

const formatTimestamp = (timestamp: string) => new Intl.DateTimeFormat("ru-RU", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
}).format(new Date(timestamp));

function Dashboard({ setPage, printerRows, orderRows, setOrderRows, materialRows, dashboardLogs, apiConnected, showSampleData, onAction, onEditOrder, onLog }: {
  setPage: (p: string) => void;
  printerRows: Printer[];
  orderRows: typeof orders;
  setOrderRows: React.Dispatch<React.SetStateAction<typeof orders>>;
  materialRows: MaterialInventoryRow[];
  dashboardLogs: ApiLog[];
  apiConnected: boolean;
  showSampleData: boolean;
  onAction: (message: string) => void;
  onEditOrder: (order: typeof orders[number]) => void;
  onLog: (payload: LogPayload) => Promise<void>;
}) {
  const alertListRef = useRef<HTMLDivElement | null>(null);
  const [visibleAlertCount, setVisibleAlertCount] = useState(4);
  const alerts = apiConnected ? [] : dashboardAlerts;
  const consumptionData = showSampleData ? dashboardWeightConsumption : [];
  const recentEvents = apiConnected
    ? dashboardLogs
      .filter((log) => !log.category.startsWith("analytics-") && log.category !== "dashboard-chart")
      .slice(0, 3)
      .map((log) => ({
        id: log.id,
        type: log.category.includes("material")
          ? "material-consumed" as const
          : log.category.includes("printer")
            ? "maintenance" as const
            : "order-created" as const,
        title: log.title,
        description: log.description,
        timestamp: log.timestamp,
        targetPage: log.category.includes("material")
          ? "Материалы" as const
          : log.category.includes("printer")
            ? "Принтеры" as const
            : "Заказы" as const,
      }))
    : timelineEvents;
  const availableByUnit = {
    kg: materialRows.filter((material) => material.unit === "kg").reduce((sum, material) => sum + getAvailableStock(material), 0),
    l: materialRows.filter((material) => material.unit === "l").reduce((sum, material) => sum + getAvailableStock(material), 0),
  };
  const materialTypes = new Set(materialRows.map((material) => material.type)).size;
  const activeOrders = orderRows.filter((order) => order.status === "В работе").length;
  const availablePrinters = printerRows.filter((printer) => printer.status === "Свободен").length;
  const totalOperatingMinutes = printerRows.reduce((sum, printer) => sum + printer.operatingMinutes, 0);
  const totalMonitoredMinutes = printerRows.reduce((sum, printer) => sum + printer.monitoredMinutes, 0);
  const fleetUtilization = totalMonitoredMinutes ? Math.round(totalOperatingMinutes / totalMonitoredMinutes * 100) : 0;
  const criticalAlerts = alerts.filter((alert) => alert.severity === "critical").length;
  const consumptionTotal = consumptionData.reduce((sum, point) => sum + point.amountKg, 0);
  const statTargets = ["Материалы", "Заказы", "Принтеры", "Аналитика"];

  useEffect(() => {
    const alertList = alertListRef.current;
    if (!alertList) return;

    const updateVisibleAlertCount = (height: number) => {
      const rowHeight = 68;
      const count = Math.min(alerts.length, Math.max(1, Math.floor((height - 8) / rowHeight)));
      setVisibleAlertCount(count);
    };

    const observer = new ResizeObserver(([entry]) => updateVisibleAlertCount(entry.contentRect.height));
    observer.observe(alertList);
    updateVisibleAlertCount(alertList.getBoundingClientRect().height);

    return () => observer.disconnect();
  }, [alerts.length]);

  return <div className="dashboard-grid">
    <Card className="recent">
      <SectionHead title="Последние заказы" subtitle="Обновлено только что" action="Все заказы" onAction={() => setPage("Заказы")} />
      <OrderTable
        rows={orderRows.slice(0, 4)}
        sourceRows={orderRows}
        onAction={onAction}
        onUpdate={setOrderRows}
        onEdit={onEditOrder}
        onLog={onLog}
        showControls={false}
      />
    </Card>

    <div className="stats-row">
      {[
        ["Материалы", `${formatMaterialAmount(availableByUnit.kg, "kg")} + ${formatMaterialAmount(availableByUnit.l, "l")}`, `${materialTypes} типа материала`, "box", "good"],
        ["Активные заказы", String(activeOrders), `${orderRows.filter((order) => order.status === "Заблокирован").length} заблокирован`, "orders", "blue"],
        ["Принтеры доступны", `${availablePrinters} / ${printerRows.length}`, `${printerRows.filter((printer) => printer.status === "Печатает").length} печатает · ${printerRows.filter((printer) => printer.status === "Нет материала").length} без материала`, "printer", "good"],
        ["Загрузка парка", `${fleetUtilization}%`, "Фактическое время работы за период", "chart", "blue"],
      ].map(([label, val, sub, icon, tone], index) => <button type="button" className={`card stat metric-${index + 1}`} key={label} onClick={() => setPage(statTargets[index])}>
        <div className="stat-label"><Icon name={icon as IconName}/><p>{label}</p></div>
        <div className="stat-value"><div><strong>{val}</strong><small className={tone}>{sub}</small></div>{index === 0 && <DotSignal/>}</div>
      </button>)}
    </div>

    <Card className="consumption">
      <SectionHead title="Расход материалов по весу" subtitle="За последние 7 дней · кг" action="Подробнее" onAction={() => setPage("Аналитика")} />
      <div className="chart-legend"><span><i className="dot blue-dot"/>Фактический расход</span><b>{consumptionTotal.toFixed(1)} кг <em>за период</em></b></div>
      <div className="line-chart">
        {consumptionData.length
          ? <MaterialRetentionChart data={consumptionData} />
          : <div className="empty-state">Нет данных для графика</div>}
      </div>
    </Card>

    <Card className="alerts">
      <SectionHead title="События и предупреждения" subtitle={`${alerts.length} требуют внимания · ${criticalAlerts} критических`} action="Все" onAction={() => setPage("Учёт")} />
      <div className="alert-list" ref={alertListRef}>
        {alerts.slice(0, visibleAlertCount).map((alert) => <AlertRow
          key={alert.id}
          severity={alert.severity}
          title={alert.title}
          text={alert.description}
          time={formatTimestamp(alert.timestamp)}
          onOpen={() => setPage(alert.targetPage)}
        />)}
        {alerts.length === 0 && <div className="empty-state">Активных предупреждений нет</div>}
      </div>
      <button type="button" className="dashboard-card-footer" onClick={() => setPage("Учёт")}>
        Показать все события <Icon name="arrow" size={14}/>
      </button>
    </Card>

    <Card className="printer-overview">
      <SectionHead title="Принтеры" subtitle="Доступность и фактическая загрузка за текущий период" action="Управление" onAction={() => setPage("Принтеры")} />
      <div className="printer-status-summary">
        <span><i className="status-dot printing"/>Печатает <b>{printerRows.filter((printer) => printer.status === "Печатает").length}</b></span>
        <span><i className="status-dot available"/>Свободно <b>{availablePrinters}</b></span>
        <span><i className="status-dot paused"/>Пауза <b>{printerRows.filter((printer) => printer.status === "На паузе").length}</b></span>
        <span><i className="status-dot maintenance"/>Обслуживание <b>{printerRows.filter((printer) => printer.status === "Обслуживание").length}</b></span>
        <span><i className="status-dot offline"/>Офлайн <b>{printerRows.filter((printer) => printer.status === "Офлайн").length}</b></span>
        <span><i className="status-dot blocked"/>Нет материала <b>{printerRows.filter((printer) => printer.status === "Нет материала").length}</b></span>
      </div>
      <div className="printer-mini-grid">
        {printerRows.map((p) => <article className="printer-mini" key={p.name}>
          <div className="printer-top"><span className={`machine ${p.status === "Нет материала" ? "down" : ""}`}><Icon name="printer" size={20}/></span><div><b>{p.name}</b><small>{p.manufacturer} {p.model}</small></div><Badge tone={printerTone(p)}>{p.status}</Badge></div>
          <div className="printer-task"><span>{p.task}</span><b>{p.status === "Печатает" || p.progress > 0 ? `${p.progress}%` : "Готов"}</b></div>
          <Progress value={p.progress || 4} tone={p.status === "Нет материала" ? "danger-fill" : ""}/>
          <div className="printer-meta"><span><Icon name="thermo" size={14}/> {p.temp}°C сопло</span><span>{p.finish !== "—" ? `Осталось ${p.finish}` : "Без оценки"}</span></div>
          <div className="printer-utilization"><span>Загрузка: <b>{getPrinterUtilization(p)}%</b></span><span>{p.orderId ? `Заказ ${p.orderId}` : "Без заказа"}</span></div>
          {(p.orderId || p.missingMaterial) && <div className="printer-material-used"><span>Материал заказа</span><b>{getPrinterOrderMaterial(p, orderRows)}</b></div>}
          {p.status === "Нет материала" && p.missingMaterial && <div className="printer-blocked">
            <p>Недостаточно материала: <b>{p.missingMaterial}</b></p>
            <div><button type="button" onClick={() => setPage("Заказы")}>Открыть заказ</button><button type="button" onClick={() => setPage("Материалы")}>Проверить материал</button></div>
          </div>}
          <button className="printer-open" type="button" onClick={() => setPage("Принтеры")}>Открыть управление <Icon name="arrow" size={14}/></button>
        </article>)}
      </div>
      <button type="button" className="dashboard-card-footer" onClick={() => setPage("Принтеры")}>
        Все принтеры и управление <Icon name="arrow" size={14}/>
      </button>
    </Card>

    <Card className="timeline">
      <SectionHead title="Хронология" subtitle="Последние события мастерской" action="Журнал" onAction={() => setPage("Учёт")} />
      <div className="timeline-list">
        {[...recentEvents].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 3).map((event) => <Timeline
          key={event.id}
          timestamp={event.timestamp}
          title={event.title}
          text={event.description}
          type={event.type}
          onOpen={() => setPage(event.targetPage)}
        />)}
        {recentEvents.length === 0 && <div className="empty-state">Событий пока нет</div>}
      </div>
      <button type="button" className="dashboard-card-footer" onClick={() => setPage("Учёт")}>
        Весь журнал событий <Icon name="arrow" size={14}/>
      </button>
    </Card>

  </div>;
}

function AlertRow({severity,title,text,time,onOpen}:{severity:AlertSeverity;title:string;text:string;time:string;onOpen:()=>void}) {
  return <button type="button" className="alert-row" onClick={onOpen}><span className={`alert-symbol ${severity}`}><Icon name="alert" size={17}/></span><div className="alert-content"><div className="alert-meta"><span className={`alert-severity ${severity}`}>{alertLabels[severity]}</span><time>{time}</time></div><b>{title}</b><p>{text}</p></div><Icon name="arrow" size={15}/></button>;
}

function Timeline({timestamp,title,text,type,onOpen}:{timestamp:string;title:string;text:string;type:TimelineEventType;onOpen:()=>void}) {
  const done = type === "printing-completed";
  const active = type === "production-started";
  const blocked = type === "order-blocked" || type === "printing-failed";
  return <button type="button" className={`timeline-row ${active ? "active" : ""} ${blocked ? "blocked" : ""}`} onClick={onOpen}><time>{formatTimestamp(timestamp)}</time><span className={`timeline-dot ${done ? "done" : ""}`}>{done && <Icon name="check" size={11}/>}</span><div><b>{title}</b><p>{text}</p></div><Icon name="arrow" size={14}/></button>;
}

function PrintersPage({ onAction, onLog, printerRows, orderRows, setPrinterRows, setOrderRows, onOpenPrinter, onOpenCatalog, apiConnected = false, onApiTransition }: {
  onAction: (message: string) => void;
  onLog: (payload: LogPayload) => Promise<void>;
  printerRows: typeof printers;
  orderRows: typeof orders;
  setPrinterRows: React.Dispatch<React.SetStateAction<typeof printers>>;
  setOrderRows: React.Dispatch<React.SetStateAction<typeof orders>>;
  onOpenPrinter: (name: string) => void;
  onOpenCatalog: () => void;
  apiConnected?: boolean;
  onApiTransition: (printer: Printer, action: "pause" | "resume") => Promise<void>;
}) {
  const [filter, setFilter] = useState("Все");
  const [query, setQuery] = useState("");
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [editingPrinter, setEditingPrinter] = useState<string | null>(null);
  const [editingPrinterName, setEditingPrinterName] = useState("");
  const [editingPrinterModel, setEditingPrinterModel] = useState("");
  const problemStatuses: Printer["status"][] = ["Нет материала", "Обслуживание", "Офлайн"];
  const printerFilters = [
    { label: "Все", count: printerRows.length },
    { label: "В работе", count: printerRows.filter((printer) => printer.status === "Печатает").length },
    { label: "Свободны", count: printerRows.filter((printer) => printer.status === "Свободен").length },
    { label: "Проблемы", count: printerRows.filter((printer) => problemStatuses.includes(printer.status)).length },
  ];
  const filtered = printerRows.filter((printer) => {
    const matchesFilter = filter === "В работе"
      ? printer.status === "Печатает"
      : filter === "Свободны"
        ? printer.status === "Свободен"
        : filter === "Проблемы"
          ? problemStatuses.includes(printer.status)
          : true;
    const linkedOrder = orderRows.find((order) => order.id === printer.orderId);
    return matchesFilter && matchesSearchQuery(query, printer.name, printer.manufacturer, printer.model, printer.status, printer.task, printer.orderId, linkedOrder?.model, linkedOrder?.material);
  });
  return <div>
    <div className="page-actions">
      <div className="printer-page-tools">
        <div className="filter-pills">
          {printerFilters.map(({ label, count }) => <button key={label} className={filter === label ? "active" : ""} onClick={() => setFilter(label)}>{label} <b>{count}</b></button>)}
        </div>
        <div className="table-tools"><SearchField value={query} onChange={setQuery} placeholder="Поиск принтера..." ariaLabel="Поиск по принтерам"/></div>
      </div>
      <button className="primary-button" onClick={onOpenCatalog}><Icon name="plus"/>Добавить принтер</button>
    </div>
    <div className="printer-card-grid">{filtered.map((p) => {
      const orderMaterial = getPrinterOrderMaterial(p, orderRows);
      const pauseAction = p.status === "Печатает" || p.status === "На паузе"
        ? [{
          label: p.status === "На паузе" ? "Возобновить" : "Поставить на паузу",
          action: () => {
            if (apiConnected) {
              setOpenMenu(null);
              void onApiTransition(p, p.status === "Печатает" ? "pause" : "resume");
              return;
            }
            const transition = getPrinterPauseTransition(p, orderRows);
            if (!transition) return;
            setPrinterRows((current) => current.map((row) => row.name === p.name ? transition.printer : row));
            setOrderRows(transition.orderRows);
            setOpenMenu(null);
            const message = transition.printer.status === "Нет материала"
              ? `Принтер ${p.name} остался остановлен: недостаточно материала.`
              : transition.printer.status === "На паузе"
                ? `Печать на ${p.name} приостановлена`
                : transition.printer.status === "Печатает"
                  ? `Печать на ${p.name} возобновлена`
                  : `Принтер ${p.name} готов к заданию`;
            onAction(message);
            void onLog({
              kind: "production",
              category: "printer",
              title: `Принтер ${p.name}: ${transition.printer.status}`,
              description: message,
              actor: "Локальный пользователь",
              target: p.name,
              severity: transition.printer.status === "На паузе" ? "warning" : "info",
            });
          },
        }]
        : [];
      return <Card className="printer-card" key={p.name}>
      <div className="pc-head"><div className={`large-machine ${p.status === "Нет материала" ? "down" : ""}`}><Icon name="printer" size={32}/></div>{editingPrinter===p.name?<div className="printer-inline-edit"><input value={editingPrinterName} onChange={event=>setEditingPrinterName(event.target.value)} aria-label="Имя принтера"/><input value={editingPrinterModel} onChange={event=>setEditingPrinterModel(event.target.value)} aria-label="Модель принтера"/></div>:<div><span className="eyebrow">{p.manufacturer} · {p.model}</span><h3>{p.name}</h3></div>}<ActionMenu open={openMenu === p.name} onToggle={() => setOpenMenu(openMenu === p.name ? null : p.name)} items={[
        {label:"Изменить",disabled:apiConnected,action:()=>{setOpenMenu(null);setEditingPrinter(p.name);setEditingPrinterName(p.name);setEditingPrinterModel(p.model)}},
        ...pauseAction,
        {label:"Удалить",tone:"danger",disabled:apiConnected,action:()=>{setPrinterRows(current=>current.filter(row=>row.name!==p.name));setOpenMenu(null);onAction(`Принтер ${p.name} удалён`)}},
      ]}/></div>
      {editingPrinter===p.name&&<div className="printer-edit-actions"><button type="button" className="primary-button" onClick={()=>{setPrinterRows(current=>current.map(row=>row.name===p.name?{...row,name:editingPrinterName.trim()||row.name,model:editingPrinterModel.trim()||row.model}:row));setEditingPrinter(null);onAction(`Принтер ${p.name} изменён`)}}>Сохранить</button><button type="button" className="secondary-button" onClick={()=>setEditingPrinter(null)}>Отмена</button></div>}
      <div className="pc-status"><Badge tone={printerTone(p)}>{p.status}</Badge><span>Данные текущего состояния</span></div>
      <div className="current-job"><small>ТЕКУЩЕЕ ЗАДАНИЕ</small><b>{p.task}</b><div className="current-job-material"><span>Материал заказа</span><b>{orderMaterial}</b></div><div><span>{p.status === "Печатает" || p.progress > 0 ? `${p.progress}% выполнено` : "Нет активного задания"}</span><span>{p.finish !== "—" ? `~ ${p.finish}` : ""}</span></div><Progress value={p.progress || 4} tone={p.status === "Нет материала" ? "danger-fill" : ""}/></div>
      <div className="temp-grid"><div><Icon name="thermo"/><span>Сопло<small>{Math.round(p.temp)}°C</small></span></div><div><Icon name="thermo"/><span>Стол<small>{Math.round(p.bed)}°C</small></span></div><div><Icon name="clock"/><span>Наработка<small>{formatOperatingHours(p.operatingHours)} ч</small></span></div></div>
      <button className="secondary-button" onClick={() => onOpenPrinter(p.name)}>Открыть управление <Icon name="arrow" size={15}/></button>
      </Card>;
    })}</div>
    {filtered.length === 0 && <div className="empty-state">Принтеры не найдены</div>}
  </div>;
}

function PrinterCatalogPage({ customModels, onBack, onSelectModel, onAddCustom }: {
  customModels: PrinterCatalogItem[];
  onBack: () => void;
  onSelectModel: (item: PrinterCatalogItem) => void;
  onAddCustom: () => void;
}) {
  const [query, setQuery] = useState("");
  const [manufacturerFilter, setManufacturerFilter] = useState("Все производители");
  const allModels = [...printerCatalog, ...customModels];
  const manufacturers = ["Все производители", ...Array.from(new Set(allModels.map((item) => item.manufacturer)))];
  const filteredModels = allModels.filter((item) => {
    const matchesQuery = matchesSearchQuery(query, item.manufacturer, item.model, item.technology, item.description, item.specs.materials);
    return matchesQuery && (manufacturerFilter === "Все производители" || item.manufacturer === manufacturerFilter);
  });

  return <div className="printer-catalog-page">
    <button className="back-button" onClick={onBack}><span aria-hidden="true">←</span> К списку принтеров</button>
    <div className="printer-catalog-heading">
      <div><span className="eyebrow">КАТАЛОГ ОБОРУДОВАНИЯ</span><h2>Выберите 3D-принтер</h2><p>{filteredModels.length} моделей · характеристики и совместимость</p></div>
      <button className="secondary-button" onClick={onAddCustom}><Icon name="plus"/>Добавить свою модель</button>
    </div>
    <div className="printer-add-tools">
      <SearchField className="catalog-search" value={query} onChange={setQuery} placeholder="Поиск по модели или производителю"/>
      <label className="printer-manufacturer-filter">Производитель
        <select value={manufacturerFilter} onChange={(event) => setManufacturerFilter(event.target.value)}>
          {manufacturers.map((name) => <option key={name}>{name}</option>)}
        </select>
      </label>
    </div>
    <div className="printer-model-grid">
      {filteredModels.map((item) => <article className="printer-model-card" key={item.id}>
        <div className="printer-model-card-head">
          <div><h3>{item.model}</h3><span>{item.manufacturer}</span></div>
          <Badge tone={item.custom ? "amber" : "blue"}>{item.custom ? "СВОЯ МОДЕЛЬ" : item.technology}</Badge>
        </div>
        <div className="printer-model-preview">{printerPhotos[item.id] ? <img src={printerPhotos[item.id]} alt={`${item.manufacturer} ${item.model}`}/> : <span><Icon name="printer" size={48}/></span>}</div>
        <p className="printer-model-description">{item.description}</p>
        <div className="printer-model-specs">
          <span>Область печати<b>{item.specs.volume}</b></span>
          <span>Сопло<b>{item.specs.nozzle}</b></span>
          <span>Макс. температура сопла<b>{item.specs.maxNozzle ? `${item.specs.maxNozzle}°C` : "Не указано"}</b></span>
        </div>
        <button type="button" className="primary-button" onClick={() => onSelectModel(item)}>Подробнее <Icon name="arrow" size={15}/></button>
      </article>)}
      <article className="printer-model-card printer-custom-model-card">
        <div className="printer-custom-preview"><span><Icon name="plus" size={32}/></span><div><b>Добавить свою модель</b><small>Укажите производителя и характеристики принтера</small></div></div>
        <button type="button" className="secondary-button" onClick={onAddCustom}>Создать карточку модели</button>
      </article>
      {filteredModels.length === 0 && <div className="empty-state printer-catalog-empty">Модели не найдены</div>}
    </div>
  </div>;
}

function PrinterCustomModelPage({ existingModels, onBack, onSave }: {
  existingModels: PrinterCatalogItem[];
  onBack: () => void;
  onSave: (item: PrinterCatalogItem) => void;
}) {
  const [manufacturer, setManufacturer] = useState("");
  const [model, setModel] = useState("");
  const [technology, setTechnology] = useState("FDM");
  const [volumeX, setVolumeX] = useState("");
  const [volumeY, setVolumeY] = useState("");
  const [volumeZ, setVolumeZ] = useState("");
  const [nozzle, setNozzle] = useState("");
  const [maxNozzle, setMaxNozzle] = useState("");
  const [maxBed, setMaxBed] = useState("");
  const [speed, setSpeed] = useState("");
  const [materialsText, setMaterialsText] = useState("");
  const [layerHeight, setLayerHeight] = useState("");
  const [connectivity, setConnectivity] = useState("");
  const [dimensions, setDimensions] = useState("");
  const [weight, setWeight] = useState("");
  const [featuresText, setFeaturesText] = useState("");
  const [error, setError] = useState("");
  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!manufacturer.trim() || !model.trim()) {
      setError("Укажите производителя и модель.");
      return;
    }
    if (existingModels.some((item) => item.manufacturer.toLowerCase() === manufacturer.trim().toLowerCase() && item.model.toLowerCase() === model.trim().toLowerCase())) {
      setError("Такая модель уже есть в каталоге.");
      return;
    }
    const volume = [volumeX, volumeY, volumeZ].every((value) => Number(value) > 0)
      ? `${volumeX} × ${volumeY} × ${volumeZ} мм`
      : "Не указано";
    const item: PrinterCatalogItem = {
      id: `custom-${Date.now()}`,
      manufacturer: manufacturer.trim(),
      model: model.trim(),
      technology,
      custom: true,
      description: "Пользовательская модель оборудования. Характеристики заданы вручную.",
      specs: {
        ...unknownPrinterSpecs,
        printTechnology: technology,
        volume,
        nozzle: nozzle.trim() || "Не указано",
        maxNozzle: Number(maxNozzle) || 0,
        maxBed: Number(maxBed) || 0,
        speed: speed.trim() ? `до ${speed.trim()} мм/с` : "Не указано",
        materials: materialsText.trim() || "Не указано",
        layerHeight: layerHeight.trim() ? `${layerHeight.trim()} мм` : "Не указано",
        connectivity: connectivity.trim() || "Не указано",
        dimensions: dimensions.trim() || "Не указано",
        weight: weight.trim() ? `${weight.trim()} кг` : "Не указано",
        highlights: featuresText.split(",").map((feature) => feature.trim()).filter(Boolean),
      },
    };
    onSave(item);
  };

  return <div className="printer-custom-page">
    <button className="back-button" onClick={onBack}><span aria-hidden="true">←</span> К каталогу принтеров</button>
    <div className="printer-catalog-heading">
      <div><span className="eyebrow">ПОЛЬЗОВАТЕЛЬСКАЯ МОДЕЛЬ</span><h2>Добавить свою модель</h2><p>Заполните известные характеристики. Необязательные поля можно оставить пустыми.</p></div>
    </div>
    <form className="printer-custom-form printer-custom-page-form" onSubmit={save}>
      <Card className="printer-custom-section">
        <SectionHead title="Основная информация" subtitle="Обязательные сведения о модели"/>
        <div className="printer-custom-fields">
          <label>Производитель<input value={manufacturer} onChange={(event) => { setManufacturer(event.target.value); setError(""); }} placeholder="Например, Elegoo" required/></label>
          <label>Модель<input value={model} onChange={(event) => { setModel(event.target.value); setError(""); }} placeholder="Например, Saturn 4" required/></label>
          <label>Технология<select value={technology} onChange={(event) => setTechnology(event.target.value)}><option>FDM</option><option>MSLA</option><option>SLA</option><option>SLS</option><option>Другая</option></select></label>
        </div>
      </Card>
      <Card className="printer-custom-section">
        <SectionHead title="Параметры печати" subtitle="Объём, температуры и производительность"/>
        <div className="printer-custom-fields">
          <fieldset><legend>Объём печати, мм</legend><div className="printer-volume-inputs">
            <label>X<input type="number" min="1" value={volumeX} onChange={(event) => setVolumeX(event.target.value)} placeholder="Ширина"/></label>
            <label>Y<input type="number" min="1" value={volumeY} onChange={(event) => setVolumeY(event.target.value)} placeholder="Глубина"/></label>
            <label>Z<input type="number" min="1" value={volumeZ} onChange={(event) => setVolumeZ(event.target.value)} placeholder="Высота"/></label>
          </div></fieldset>
          <label>Сопло<input value={nozzle} onChange={(event) => setNozzle(event.target.value)} placeholder="Например, 0,4 мм · закалённая сталь"/></label>
          <label>Макс. температура сопла, °C<input type="number" min="0" value={maxNozzle} onChange={(event) => setMaxNozzle(event.target.value)} placeholder="300"/></label>
          <label>Макс. температура стола, °C<input type="number" min="0" value={maxBed} onChange={(event) => setMaxBed(event.target.value)} placeholder="100"/></label>
          <label>Макс. скорость, мм/с<input type="number" min="0" value={speed} onChange={(event) => setSpeed(event.target.value)} placeholder="500"/></label>
          <label>Высота слоя, мм<input value={layerHeight} onChange={(event) => setLayerHeight(event.target.value)} placeholder="Например, 0,05–0,30"/></label>
        </div>
      </Card>
      <Card className="printer-custom-section">
        <SectionHead title="Дополнительно" subtitle="Материалы, габариты, подключение и функции"/>
        <div className="printer-custom-fields">
          <label>Поддерживаемые материалы<input value={materialsText} onChange={(event) => setMaterialsText(event.target.value)} placeholder="PLA, PETG, ABS"/></label>
          <label>Подключение<input value={connectivity} onChange={(event) => setConnectivity(event.target.value)} placeholder="Wi-Fi, Ethernet, USB"/></label>
          <label>Габариты, мм<input value={dimensions} onChange={(event) => setDimensions(event.target.value)} placeholder="Ширина × глубина × высота"/></label>
          <label>Вес, кг<input type="number" min="0" step="0.1" value={weight} onChange={(event) => setWeight(event.target.value)} placeholder="12,5"/></label>
          <label className="printer-custom-wide">Особенности, через запятую<textarea value={featuresText} onChange={(event) => setFeaturesText(event.target.value)} placeholder="Автокалибровка, камера, закрытый корпус"/></label>
        </div>
      </Card>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="printer-custom-actions"><button type="button" className="secondary-button" onClick={onBack}>Отмена</button><button type="submit" className="primary-button">Сохранить модель и продолжить</button></div>
    </form>
  </div>;
}

function PrinterProductPage({ item, onBack, onAdd }: {
  item: PrinterCatalogItem;
  onBack: () => void;
  onAdd: (item: PrinterCatalogItem, quantity: number) => void;
}) {
  const [quantity, setQuantity] = useState(1);
  const specs = item.specs;
  const photo = printerPhotos[item.id];
  const printSpecs = [
    ["Технология печати", specs.printTechnology],
    ["Область печати", specs.volume],
    ["Сопло", specs.nozzle],
    ["Макс. температура сопла", specs.maxNozzle ? `${specs.maxNozzle}°C` : "Не указано"],
    ["Макс. температура стола", specs.maxBed ? `${specs.maxBed}°C` : "Не указано"],
    ["Макс. скорость", specs.speed],
    ["Ускорение", specs.acceleration],
    ["Высота слоя", specs.layerHeight],
    ["Поддерживаемые материалы", specs.materials],
  ];
  const systemSpecs = [
    ["Экструдер", specs.extruder],
    ["Корпус / камера", specs.enclosure],
    ["Подключение и ПО", specs.connectivity],
    ["Габариты устройства", specs.dimensions],
    ["Вес", specs.weight],
  ];

  return <div className="printer-product-page">
    <button className="back-button" onClick={onBack}><span aria-hidden="true">←</span> Каталог принтеров</button>
    <div className="printer-product-overview">
      <div className="printer-product-gallery">
        <div className="printer-product-art">
          {photo ? <img className="printer-product-photo" src={photo} alt={`${item.manufacturer} ${item.model}`}/> : <div className="printer-product-machine"><Icon name="printer" size={84}/></div>}
          <span className="printer-product-art-label">{item.custom ? "СВОЯ МОДЕЛЬ" : item.technology}</span>
        </div>
        <div className="printer-product-gallery-caption"><Icon name="box" size={15}/><span>Карточка модели оборудования</span></div>
      </div>
      <div className="printer-product-intro">
        <div className="printer-product-brand"><span className="eyebrow">{item.manufacturer}</span><Badge tone={item.custom ? "amber" : "blue"}>{item.custom ? "СВОЯ МОДЕЛЬ" : item.technology}</Badge></div>
        <h2>{item.model}</h2>
        <p>{item.description}</p>
        <div className="printer-product-highlights">
          <span><small>ОБЛАСТЬ ПЕЧАТИ</small><b>{specs.volume}</b></span>
          <span><small>ТЕМПЕРАТУРА СОПЛА</small><b>{specs.maxNozzle ? `до ${specs.maxNozzle}°C` : "Не указано"}</b></span>
          <span><small>СКОРОСТЬ</small><b>{specs.speed}</b></span>
        </div>
      </div>
      <Card className="printer-product-add-card">
        <span className="eyebrow">ДОБАВЛЕНИЕ В ПАРК</span>
        <h3>{item.manufacturer} {item.model}</h3>
        <p className="printer-product-add-caption">Укажите, сколько устройств этой модели добавить.</p>
        <label className="printer-product-quantity-label" htmlFor="printer-quantity">Количество</label>
        <div className="printer-quantity-control">
          <button type="button" onClick={() => setQuantity((value) => Math.max(1, value - 1))} aria-label="Уменьшить количество">−</button>
          <input id="printer-quantity" type="number" min="1" max="99" value={quantity} onChange={(event) => setQuantity(Math.max(1, Math.min(99, Number(event.target.value) || 1)))}/>
          <button type="button" onClick={() => setQuantity((value) => Math.min(99, value + 1))} aria-label="Увеличить количество">+</button>
        </div>
        <p>Каждому устройству автоматически назначится уникальное имя PR-xx.</p>
        <button type="button" className="primary-button" onClick={() => onAdd(item, quantity)}>Добавить в парк · {quantity}</button>
      </Card>
    </div>
    <div className="printer-product-details">
      <div className="printer-product-spec-groups" id="printer-specifications">
        <Card className="printer-product-spec-card">
          <SectionHead title="Параметры печати" subtitle="Рабочая область, температура и совместимость"/>
          <div className="printer-product-specs">{printSpecs.map(([label, value]) => <div key={label}><span>{label}</span><b>{value}</b></div>)}</div>
        </Card>
        <Card className="printer-product-spec-card">
          <SectionHead title="Конструкция и подключение" subtitle="Оснащение и габариты устройства"/>
          <div className="printer-product-specs">{systemSpecs.map(([label, value]) => <div key={label}><span>{label}</span><b>{value}</b></div>)}</div>
        </Card>
      </div>
      <div className="printer-product-side">
        <Card className="printer-product-feature-card">
          <SectionHead title="Особенности модели" subtitle="Функции и оснащение"/>
          <ul>{specs.highlights.length ? specs.highlights.map((feature) => <li key={feature}><Icon name="check" size={15}/>{feature}</li>) : <li className="printer-feature-empty">Дополнительные особенности не указаны</li>}</ul>
        </Card>
        <Card className="printer-product-source-card">
          <span className="eyebrow">ДАННЫЕ О МОДЕЛИ</span>
          <h3>{item.custom ? "Пользовательская карточка" : "Источник характеристик"}</h3>
          <p>{item.custom ? "Характеристики внесены вручную и могут быть дополнены в карточке оборудования." : "Перед добавлением проверьте характеристики и комплектацию на сайте производителя."}</p>
          {specs.source && <a className="printer-source-link" href={specs.source} target="_blank" rel="noreferrer">Открыть сайт производителя <Icon name="arrow" size={14}/></a>}
        </Card>
      </div>
    </div>
  </div>;
}

function PrinterDetailPage({ printer, orderRows, setOrderRows, materialRows, setMaterialRows, customModels, onBack, onUpdate, onDelete, onAction, onLog, apiConnected = false, onApiTransition, onApiStartOrder, onApiSpeedChange }: {
  printer: typeof printers[number];
  orderRows: typeof orders;
  setOrderRows: React.Dispatch<React.SetStateAction<typeof orders>>;
  materialRows: MaterialInventoryRow[];
  setMaterialRows: React.Dispatch<React.SetStateAction<MaterialInventoryRow[]>>;
  customModels: PrinterCatalogItem[];
  onBack: () => void;
  onUpdate: (updated: typeof printers[number]) => void;
  onDelete: () => void;
  onAction: (message: string) => void;
  onLog: (payload: LogPayload) => Promise<void>;
  apiConnected?: boolean;
  onApiTransition: (printer: Printer, action: "pause" | "resume") => Promise<void>;
  onApiStartOrder: (printer: Printer, order: typeof orders[number]) => Promise<void>;
  onApiSpeedChange: (printer: Printer, speedPercent: number) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(printer.name);
  const [model, setModel] = useState(printer.model);
  const [changeOrderOpen, setChangeOrderOpen] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState("");
  const [savingSpeed, setSavingSpeed] = useState(false);
  const speedSaveTimeoutRef = useRef<number | null>(null);
  const startingOrderIdRef = useRef<string | null>(null);
  const specs = findPrinterSpecs(printer.manufacturer, printer.model, customModels);
  const modelDetails = [...printerCatalog, ...customModels].find((item) => item.manufacturer === printer.manufacturer && item.model === printer.model);
  const compatibleMaterials = specs.materials === "Не указано" ? [] : specs.materials.split(",").map((material) => material.trim());
  const isPrinting = printer.status === "Печатает";
  const isPaused = printer.status === "На паузе";
  const isBlocked = printer.status === "Нет материала";
  const speedPercent = printer.speedPercent ?? 100;
  const layerHeight = 0.2;
  const buildHeight = Number(specs.volume.split(" × ")[2]?.replace(" мм", "")) || 0;
  const totalLayers = buildHeight ? Math.round(buildHeight / layerHeight) : 0;
  const currentLayer = Math.round(totalLayers * printer.progress / 100);
  const currentMaterial = getPrinterOrderMaterial(printer, orderRows);
  const currentOrder = printer.orderId ? orderRows.find((order) => order.id === printer.orderId) : undefined;
  const currentMaterialType = materialRows.find(
    (material) => material.name.toLocaleLowerCase("ru-RU") === currentOrder?.material.toLocaleLowerCase("ru-RU"),
  )?.type;
  const temperatureTargets = getPrinterTemperatureTargets(
    printer.status,
    currentMaterialType,
    speedPercent,
  );
  const availableOrders = orderRows.filter((order) => order.status === "Ожидает" && order.printer === "—");
  const specValue = (value: string) => value === "Не указано" ? "—" : value;
  const modelSpecs: { label: string; value: string }[] = [
    { label: "Технология печати", value: specValue(specs.printTechnology) },
    { label: "Область печати", value: specValue(specs.volume) },
    { label: "Максимальная скорость", value: specValue(specs.speed) },
    { label: "Высота слоя", value: specValue(specs.layerHeight) },
    { label: "Сопло", value: specValue(specs.nozzle) },
    { label: "Макс. температура сопла", value: specs.maxNozzle ? `${specs.maxNozzle}°C` : "—" },
    { label: "Макс. температура стола", value: specs.maxBed ? `${specs.maxBed}°C` : "—" },
    { label: "Ускорение", value: specValue(specs.acceleration) },
    { label: "Экструдер", value: specValue(specs.extruder) },
    { label: "Габариты", value: specValue(specs.dimensions) },
    { label: "Вес модели", value: specValue(specs.weight) },
    { label: "Наработка принтера", value: `${formatOperatingHours(printer.operatingHours)} ч` },
  ];
  useEffect(() => () => {
    if (speedSaveTimeoutRef.current !== null) {
      window.clearTimeout(speedSaveTimeoutRef.current);
    }
  }, []);
  const changePrinterSpeed = (nextSpeed: number) => {
    const updatedPrinter = { ...printer, speedPercent: nextSpeed };
    onUpdate(updatedPrinter);
    if (!apiConnected) return;
    if (speedSaveTimeoutRef.current !== null) {
      window.clearTimeout(speedSaveTimeoutRef.current);
    }
    setSavingSpeed(true);
    speedSaveTimeoutRef.current = window.setTimeout(() => {
      speedSaveTimeoutRef.current = null;
      void onApiSpeedChange(updatedPrinter, nextSpeed).finally(() => {
        setSavingSpeed(false);
      });
    }, 350);
  };
  const togglePrint = () => {
    if (apiConnected) {
      if (printer.status === "Печатает" || printer.status === "На паузе") {
        void onApiTransition(printer, printer.status === "Печатает" ? "pause" : "resume");
      }
      return;
    }
    const transition = getPrinterPauseTransition(printer, orderRows);
    if (!transition) return;
    onUpdate(transition.printer);
    setOrderRows(transition.orderRows);
    const message = transition.printer.status === "Нет материала"
      ? `Принтер ${printer.name} остался остановлен: недостаточно материала.`
      : transition.printer.status === "На паузе"
        ? `Печать на ${printer.name} приостановлена`
        : transition.printer.status === "Печатает"
          ? `Печать на ${printer.name} возобновлена`
          : `Принтер ${printer.name} готов к заданию`;
    onAction(message);
    void onLog({kind:"production",category:"printer",title:`Принтер ${printer.name}: ${transition.printer.status}`,description:message,actor:"Локальный пользователь",target:printer.name,severity:transition.printer.status==="На паузе"?"warning":"info"});
  };
  const savePrinter = () => {
    onUpdate({ ...printer, name: name.trim() || printer.name, model: model.trim() || printer.model });
    setEditing(false);
    onAction(`Настройки ${printer.name} сохранены`);
  };
  const startOrderIfMaterialAvailable = (order: typeof orders[number]) => {
    if (startingOrderIdRef.current === order.id) return;
    startingOrderIdRef.current = order.id;
    if (order.status !== "Заблокирован" && order.status !== "Ожидает") {
      startingOrderIdRef.current = null;
      return;
    }
    if (apiConnected) {
      void onApiStartOrder(printer, order).finally(() => {
        startingOrderIdRef.current = null;
      });
      return;
    }

    const requiredMaterial = order.material.trim().toLocaleLowerCase("ru-RU");
    const matchingMaterial = materialRows.find((material) => material.name.trim().toLocaleLowerCase("ru-RU") === requiredMaterial);
    const existingReservation = order.materialReservation;
    const reservationMatchesMaterial = existingReservation?.material.trim().toLocaleLowerCase("ru-RU") === requiredMaterial;
    const alreadyReserved = reservationMatchesMaterial ? existingReservation.amount : 0;
    const availableForOrder = matchingMaterial ? getAvailableStockForOrder(matchingMaterial, alreadyReserved) : 0;
    if (!matchingMaterial || !Number.isFinite(order.materialRequired) || order.materialRequired <= 0 || availableForOrder < order.materialRequired) {
      const message = !matchingMaterial
        ? `Материал «${order.material}» не найден на складе. Заказ ${order.id} не запущен.`
        : !Number.isFinite(order.materialRequired) || order.materialRequired <= 0
          ? `Для заказа ${order.id} не указано необходимое количество материала.`
          : `Для заказа ${order.id} нужно ${formatMaterialAmount(order.materialRequired, matchingMaterial.unit)}, доступно для него ${formatMaterialAmount(availableForOrder, matchingMaterial.unit)}. Не хватает ${formatMaterialAmount(order.materialRequired - availableForOrder, matchingMaterial.unit)}. Заказ не запущен.`;
      startingOrderIdRef.current = null;
      onAction(message);
      void onLog({
        kind: "production",
        category: "printer",
        title: `Не удалось запустить заказ ${order.id}`,
        description: message,
        actor: "Локальный пользователь",
        target: printer.name,
        severity: "warning",
      });
      return;
    }

    setMaterialRows((current) => current.map((material) => {
      const materialName = material.name.trim().toLocaleLowerCase("ru-RU");
      const releaseAmount = existingReservation && materialName === existingReservation.material.trim().toLocaleLowerCase("ru-RU")
        ? existingReservation.amount
        : 0;
      const reserveAmount = materialName === requiredMaterial ? order.materialRequired : 0;
      const delta = reserveAmount - releaseAmount;
      return delta === 0 ? material : { ...material, reserved: Math.max(0, material.reserved + delta) };
    }));
    setOrderRows((current) => current.map((row) => {
      if (row.id === printer.orderId && row.id !== order.id) return { ...row, printer: "—" };
      return row.id === order.id
        ? { ...row, status: "В работе", printer: printer.name, materialReservation: { material: order.material, amount: order.materialRequired } }
        : row;
    }));
    onUpdate({
      ...printer,
      orderId: order.id,
      task: order.model,
      status: "Печатает",
      missingMaterial: null,
      progress: order.id === printer.orderId ? printer.progress : 0,
      finish: order.id === printer.orderId ? printer.finish : "—",
    });
    const availableAfterReservation = Math.max(0, availableForOrder - order.materialRequired);
    const message = `Исполнение заказа ${order.id} началось. Зарезервировано ${formatMaterialAmount(order.materialRequired, matchingMaterial.unit)} материала «${order.material}»; свободно после резерва ${formatMaterialAmount(availableAfterReservation, matchingMaterial.unit)}.`;
    onAction(message);
    void onLog({
      kind: "production",
      category: "printer",
      title: `Печать заказа ${order.id} запущена на ${printer.name}`,
      description: message,
      actor: "Локальный пользователь",
      target: printer.name,
      severity: "success",
    });
    setChangeOrderOpen(false);
    setSelectedOrderId("");
    window.setTimeout(() => {
      if (startingOrderIdRef.current === order.id) startingOrderIdRef.current = null;
    }, 300);
  };

  return <div className="printer-detail-page">
    <button className="back-button" onClick={onBack}><span aria-hidden="true">←</span> К списку принтеров</button>
    <div className="printer-detail-heading">
      <div>
        <span className="eyebrow">ПАНЕЛЬ УПРАВЛЕНИЯ · {printer.name}</span>
        <h2>{printer.name} <span>{printer.manufacturer} {printer.model}</span></h2>
      </div>
      <div className="printer-detail-actions">
        <Badge tone={isPrinting ? "green" : isBlocked ? "red" : isPaused ? "amber" : "blue"}>{printer.status}</Badge>
        {(isPrinting || isPaused) && <button className="secondary-button" onClick={togglePrint}>{isPrinting ? "Пауза" : "Продолжить печать"}</button>}
        <button className="secondary-button" disabled={apiConnected} onClick={() => setEditing((current) => !current)}>{editing ? "Отмена" : "Изменить"}</button>
        <button className="danger-button" disabled={apiConnected} onClick={onDelete}>Удалить</button>
      </div>
    </div>

    {editing && <Card className="printer-edit-panel">
      <label>Имя принтера<input value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Модель<input value={model} onChange={(event) => setModel(event.target.value)} /></label>
      <button className="primary-button" onClick={savePrinter}>Сохранить</button>
    </Card>}

    <div className="printer-detail-grid">
      <div className="printer-detail-main">
        <Card className="printer-live-card">
          <div className="printer-live-head">
            <div><span className="eyebrow">СТАТУС ПЕЧАТИ</span><h3>{isBlocked ? "Печать остановлена" : isPaused ? "Печать на паузе" : isPrinting ? "Идёт печать" : "Принтер готов"}</h3><p className="demo-data-note">{apiConnected ? "Температуры рассчитываются по материалу и скорости." : "Демонстрационные показатели принтера."}</p></div>
            <span className={`live-indicator ${isPrinting ? "active" : ""}`}>{isPrinting ? "АКТИВНО" : "СТАТУС"}</span>
          </div>
          <div className={`print-status-indicator ${isPrinting ? "printing" : ""}`} role="status" aria-label={isPrinting ? "Печать выполняется" : isPaused ? "Печать на паузе" : isBlocked ? "Печать остановлена" : "Принтер готов"}>
            <div className="print-status-icon"><span/><span/><span/></div>
            <div>
              <b>{isPrinting ? "Печать выполняется" : isPaused ? "Печать на паузе" : isBlocked ? "Печать остановлена" : "Принтер готов"}</b>
              <small>{isPrinting ? "Текущий прогресс задания" : "Нет активного процесса печати"}</small>
            </div>
            {isPrinting && <span className="print-status-pulse" aria-hidden="true"/>}
          </div>
          <div className="job-summary">
            <div><span>ТЕКУЩЕЕ ЗАДАНИЕ</span><b>{printer.task}</b></div>
            <div className="job-progress-value">{printer.progress}%</div>
          </div>
          <Progress value={printer.progress} tone={isBlocked ? "danger-fill" : ""}/>
          {totalLayers > 0 ? <div className="layer-progress">
            <div><span>Слои</span><b>{currentLayer.toLocaleString("ru-RU")} <small>/ {totalLayers.toLocaleString("ru-RU")}</small></b></div>
            <Progress value={printer.progress} tone={isBlocked ? "danger-fill" : ""}/>
            <div className="layer-markers"><span>Слой 1</span><span>Слой {currentLayer.toLocaleString("ru-RU")}</span><span>Слой {totalLayers.toLocaleString("ru-RU")}</span></div>
          </div> : <p className="demo-data-note">Данные о высоте печати для этой модели не указаны</p>}
          <div className="job-stats">
            <div><span>ОСТАЛОСЬ</span><b>{printer.finish === "—" ? "—" : printer.finish}</b></div>
            <div><span>ГОТОВНОСТЬ</span><b>{printer.progress}%</b></div>
            <div><span>МАТЕРИАЛ ЗАКАЗА</span><b>{currentMaterial}</b></div>
          </div>
          {isBlocked && <div className="blocked-printer-actions">
            <div className="blocked-printer-buttons">
              <button type="button" className="secondary-button" onClick={() => setChangeOrderOpen((open) => !open)}>
                {changeOrderOpen ? "Скрыть выбор заказа" : "Изменить заказ"}
              </button>
              <button type="button" className="primary-button" disabled={!currentOrder} onClick={() => {
                if (currentOrder) startOrderIfMaterialAvailable(currentOrder);
              }}>Проверить наличие материала</button>
            </div>
            {changeOrderOpen && <div className="blocked-order-selector">
              <label>Свободный заказ
                <select value={selectedOrderId} onChange={(event) => setSelectedOrderId(event.target.value)}>
                  <option value="">Выберите ожидающий заказ</option>
                  {availableOrders.map((order) => <option key={order.id} value={order.id}>{order.id} · {order.model} · {order.material}</option>)}
                </select>
              </label>
              {availableOrders.length === 0
                ? <p>Нет свободных заказов, ожидающих запуска.</p>
                : <button type="button" className="primary-button" disabled={!selectedOrderId} onClick={() => {
                  const selectedOrder = availableOrders.find((order) => order.id === selectedOrderId);
                  if (selectedOrder) startOrderIfMaterialAvailable(selectedOrder);
                }}>Назначить заказ и проверить материал</button>}
            </div>}
          </div>}
          {apiConnected && printer.status === "Свободен" && <div className="blocked-printer-actions">
            <div className="blocked-printer-buttons">
              <button type="button" className="secondary-button" onClick={() => setChangeOrderOpen((open) => !open)}>
                {changeOrderOpen ? "Скрыть заказы" : "Выбрать ожидающий заказ"}
              </button>
            </div>
            {changeOrderOpen && <div className="blocked-order-selector">
              <label>Заказ из очереди
                <select value={selectedOrderId} onChange={(event) => setSelectedOrderId(event.target.value)}>
                  <option value="">Выберите ожидающий заказ</option>
                  {availableOrders.map((order) => <option key={order.id} value={order.id}>{order.id} · {order.model} · {order.material}</option>)}
                </select>
              </label>
              {availableOrders.length === 0
                ? <p>Нет заказов в очереди, готовых к запуску.</p>
                : <button type="button" className="primary-button" disabled={!selectedOrderId} onClick={() => {
                  const selectedOrder = availableOrders.find((order) => order.id === selectedOrderId);
                  if (selectedOrder) startOrderIfMaterialAvailable(selectedOrder);
                }}>Назначить заказ и запустить печать</button>}
            </div>}
          </div>}
        </Card>

        <Card className="printer-spec-card">
          <SectionHead title="Характеристики модели" subtitle={`Подробные параметры · ${printer.manufacturer} ${printer.model}`}/>
          <div className="printer-spec-grid">
            {modelSpecs.map(({ label, value }) => <div className="printer-spec-item" key={label}><span>{label}</span><b>{value}</b></div>)}
          </div>
          {specs.highlights.length > 0 && <div className="printer-spec-highlights">
            <h4>Ключевые возможности</h4>
            <ul>{specs.highlights.map((highlight) => <li key={highlight}><Icon name="check" size={15}/><span>{highlight}</span></li>)}</ul>
          </div>}
          {specs.source && <a className="printer-spec-source" href={specs.source} target="_blank" rel="noreferrer">Источник: производитель <Icon name="arrow" size={14}/></a>}
        </Card>
      </div>

      <div className="printer-detail-side">
        <Card className="printer-condition-card">
          <SectionHead title="Состояние узлов" subtitle="Показания оборудования"/>
          <div className="condition-row">
            <span className="condition-icon"><Icon name="thermo"/></span>
            <div className="condition-main"><div><b>Сопло</b><span>{Math.round(printer.temp)}°C {specs.maxNozzle > 0 && <small>/ {temperatureTargets.nozzle}°C</small>}</span></div><Progress value={specs.maxNozzle ? printer.temp / specs.maxNozzle * 100 : 0}/><small>{specs.nozzle}</small></div>
          </div>
          <div className="condition-row">
            <span className="condition-icon"><Icon name="thermo"/></span>
            <div className="condition-main"><div><b>Стол</b><span>{Math.round(printer.bed)}°C {specs.maxBed > 0 && <small>/ {temperatureTargets.bed}°C</small>}</span></div><Progress value={specs.maxBed ? printer.bed / specs.maxBed * 100 : 0}/><small>Нагревательная платформа</small></div>
          </div>
          <div className="condition-row">
            <span className="condition-icon nozzle-icon">⌁</span>
            <div className="condition-main"><div><b>Ресурс сопла</b><Badge tone="green">В норме</Badge></div><Progress value={68}/><small>Осталось около 32% ресурса</small></div>
          </div>
        </Card>
        <Card className="printer-speed-card">
          <SectionHead title="Скорость печати" subtitle="Множитель скорости задания"/>
          <div className="printer-speed-control">
            <div className="printer-speed-value"><span>Текущая скорость</span><output>{speedPercent}%</output></div>
            <input
              className="printer-speed-range"
              type="range"
              min={50}
              max={150}
              step={5}
              value={speedPercent}
              aria-label={`Скорость печати ${printer.name}`}
              aria-valuetext={`${speedPercent}%`}
              onChange={(event) => changePrinterSpeed(Number(event.currentTarget.value))}
            />
            <div className="printer-speed-scale" aria-hidden="true"><span>50%</span><span>100%</span><span>150%</span></div>
            <p className="demo-data-note">{apiConnected
              ? savingSpeed ? "Сохраняю скорость…" : "Скорость влияет на темп печати и целевые температуры."
              : "Демо-режим: изменение не сохраняется."}</p>
          </div>
        </Card>
        <Card className="printer-activity-card">
          <SectionHead title="Последние события"/>
          <div className="printer-activity"><span className="activity-dot success"/><div><b>{isPrinting ? "Печать выполняется" : printer.status}</b><small>{printer.task} · текущее состояние</small></div></div>
          <div className="printer-activity"><span className="activity-dot"/><div><b>Температура проверена</b><small>Сопло {printer.temp}°C · 2 мин назад</small></div></div>
        </Card>
        {modelDetails && <Card className="printer-model-info-card">
          <SectionHead title="О модели" subtitle={modelDetails.technology}/>
          <p className="printer-model-description">{modelDetails.description}</p>
          {compatibleMaterials.length > 0 && <div className="printer-model-group">
            <span>Совместимые материалы</span>
            <div className="printer-material-chips">{compatibleMaterials.map((material) => <span className="printer-material-chip" key={material}>{material}</span>)}</div>
          </div>}
          {specValue(specs.enclosure) !== "—" && <div className="printer-model-detail"><span>Корпус и фильтрация</span><b>{specs.enclosure}</b></div>}
          {specValue(specs.connectivity) !== "—" && <div className="printer-model-detail"><span>Подключение и ПО</span><b>{specs.connectivity}</b></div>}
        </Card>}
      </div>
    </div>
  </div>;
}

function WarehouseCapacity({ rows, capacity = 160 }: { rows: typeof materials; capacity?: number }) {
  const weightRows = rows.filter((material) => material.unit === "kg");
  const volumeRows = rows.filter((material) => material.unit === "l");
  const totalStock = weightRows.reduce((total, material) => total + material.stock, 0);
  const totalVolume = volumeRows.reduce((total, material) => total + material.stock, 0);
  const dots: { color: string; fill: number; title: string }[] = [];

  for (const material of weightRows) {
    const available = Math.min(Math.max(material.stock, 0), capacity - dots.length);
    const fullDots = Math.floor(available);
    for (let index = 0; index < fullDots && dots.length < capacity; index += 1) {
      dots.push({ color: material.color, fill: 1, title: `${material.name} · 1 кг` });
    }
    const fraction = available - fullDots;
    if (fraction > 0 && dots.length < capacity) {
      dots.push({ color: material.color, fill: fraction, title: `${material.name} · ${fraction.toFixed(1)} кг` });
    }
    if (dots.length >= capacity) break;
  }

  return <Card className="warehouse-capacity-card">
    <SectionHead title="Заполнение склада" subtitle={`Вместимость по весу · ${formatMaterialAmount(capacity, "kg")}`}/>
    <div className="warehouse-total">
      <b>{totalStock.toFixed(1)} <small>/ {formatMaterialAmount(capacity, "kg")}</small></b>
      <span>{Math.min(100, totalStock / capacity * 100).toFixed(0)}%</span>
    </div>
    <div className="warehouse-grid" role="img" aria-label={`На складе ${totalStock.toFixed(1)} из ${capacity} килограммов`}>
      {Array.from({ length: Math.ceil(capacity) }, (_, index) => {
        const dot = dots[index];
        return <span
          key={index}
          className={`warehouse-dot ${dot ? "filled" : ""} ${dot && dot.fill < 1 ? "partial" : ""}`}
          style={dot ? {
            "--dot-color": dot.color,
            "--dot-fill": `${dot.fill * 100}%`,
            gridRow: 8 - Math.floor(index / 20),
            gridColumn: (index % 20) + 1,
          } as React.CSSProperties : undefined}
          title={dot?.title ?? `Свободная ёмкость · ${formatMaterialAmount(1, "kg")}`}
        />;
      })}
    </div>
    <p className="warehouse-hint">Одна точка — 1 кг. Частично заполненная показывает остаток меньше килограмма.</p>
    <div className="warehouse-legend">
      {rows.map((material) => <span key={material.name}><i style={{ background: material.color }}/>{material.name}<b>{formatMaterialAmount(material.stock, material.unit)}</b></span>)}
    </div>
    <p className="warehouse-hint">Жидкие материалы: {formatMaterialAmount(totalVolume, "l")} в отдельной единице объёма.</p>
    {totalStock > capacity && <p className="warehouse-overflow">Остаток превышает вместимость на {(totalStock - capacity).toFixed(1)} кг.</p>}
  </Card>;
}

function MaterialsPage({ onAction, onLog, materialRows, setMaterialRows, orderRows, searchRequest, onSearchRequestHandled, apiConnected, onReloadData, purchaseQueue, setPurchaseQueue, warehouseCapacity, setWarehouseCapacity }: {
  onAction: (message: string) => void;
  onLog: (payload: LogPayload) => Promise<void>;
  materialRows: MaterialInventoryRow[];
  setMaterialRows: React.Dispatch<React.SetStateAction<MaterialInventoryRow[]>>;
  orderRows: typeof orders;
  searchRequest: SearchNavigationRequest | null;
  onSearchRequestHandled: () => void;
  apiConnected: boolean;
  onReloadData: () => Promise<void>;
  purchaseQueue: PurchaseQueueItem[];
  setPurchaseQueue: React.Dispatch<React.SetStateAction<PurchaseQueueItem[]>>;
  warehouseCapacity: ApiWarehouseCapacity;
  setWarehouseCapacity: React.Dispatch<React.SetStateAction<ApiWarehouseCapacity>>;
}) {
  const [query, setQuery] = useState("");
  const [lowOnly, setLowOnly] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [editingStock, setEditingStock] = useState<string | null>(null);
  const [stockValue, setStockValue] = useState("");
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [deliverySaving, setDeliverySaving] = useState(false);
  const [supplierName, setSupplierName] = useState("");
  const [deliveryMaterialId, setDeliveryMaterialId] = useState("");
  const [deliveryQuantity, setDeliveryQuantity] = useState("");
  const [batchNumber, setBatchNumber] = useState("");
  const [recommendedUseBy, setRecommendedUseBy] = useState("");
  const [deliveryError, setDeliveryError] = useState("");
  const [draggedQueueId, setDraggedQueueId] = useState<number | null>(null);
  const [queueActionId, setQueueActionId] = useState<number | null>(null);
  useEffect(() => {
    if (searchRequest?.kind !== "material") return;
    setQuery(searchRequest.query);
    onSearchRequestHandled();
  }, [searchRequest, onSearchRequestHandled]);
  const filtered = materialRows.filter((material) => {
    const matchesQuery = matchesSearchQuery(query, material.name, material.type, material.colorName, material.status);
    return matchesQuery && (!lowOnly || getAvailableStock(material) < (material.minimumStock ?? 2));
  });
  const totalStockKg = materialRows.filter((material) => material.unit === "kg").reduce((total, material) => total + material.stock, 0);
  const totalStockLiters = materialRows.filter((material) => material.unit === "l").reduce((total, material) => total + material.stock, 0);
  const lowStockCount = materialRows.filter((material) => getAvailableStock(material) < (material.minimumStock ?? 2)).length;
  const estimatedHours = materialRows.reduce((total, material) => {
    const initial = materials.find((item) => item.name === material.name);
    return total + (initial ? initial.hours * material.stock / initial.stock : 0);
  }, 0);
  const toggleAutoReorder = (material: MaterialInventoryRow) => {
    setOpenMenu(null);
    if (material.autoReorder) {
      setMaterialRows((current) => current.map((row) => row.name === material.name ? { ...row, autoReorder: false } : row));
      onAction(`Автопредзаказ отключён: ${material.name}`);
      return;
    }

    const activeOrders = orderRows.filter((order) =>
      order.material === material.name
      && !["Готов", "Завершён", "Неуспешно"].includes(order.status),
    );
    const requiredAmount = activeOrders.reduce((total, order) => {
      const alreadyReserved = order.materialReservation?.material === material.name
        ? order.materialReservation.amount
        : 0;
      return total + Math.max(0, order.materialRequired - alreadyReserved);
    }, 0);
    const reserveAmount = 1;
    const targetAvailableStock = requiredAmount + reserveAmount;
    const receivedAmount = Math.max(0, targetAvailableStock - getAvailableStock(material));
    const nextStock = material.stock + receivedAmount;
    const stockStatus = nextStock < 1 ? "Мало" : nextStock < 2 ? "Заканчивается" : "В наличии";

    setMaterialRows((current) => current.map((row) => row.name === material.name
      ? { ...row, stock: nextStock, status: stockStatus, autoReorder: true }
      : row));

    const message = receivedAmount > 0
      ? `Автопредзаказ выполнен: «${material.name}» поступил на склад — ${formatMaterialAmount(receivedAmount, material.unit)}. Учтено на завершение заказов ${formatMaterialAmount(requiredAmount, material.unit)} и запас ${formatMaterialAmount(reserveAmount, material.unit)}.`
      : `Автопредзаказ включён для «${material.name}»: доступного запаса уже хватает для заказов и резерва.`;
    onAction(message);
    void onLog({
      kind: "production",
      category: "material",
      title: receivedAmount > 0 ? `Автопредзаказ ${material.name} поступил на склад` : `Автопредзаказ ${material.name} включён`,
      description: receivedAmount > 0
        ? `Поступило ${formatMaterialAmount(receivedAmount, material.unit)}; потребность заказов ${formatMaterialAmount(requiredAmount, material.unit)}; резерв ${formatMaterialAmount(reserveAmount, material.unit)}. Новый остаток: ${formatMaterialAmount(nextStock, material.unit)}.`
        : `Поступление не требуется: доступно ${formatMaterialAmount(getAvailableStock(material), material.unit)}, целевой запас ${formatMaterialAmount(targetAvailableStock, material.unit)}.`,
      actor: "Локальный пользователь",
      target: material.name,
      severity: receivedAmount > 0 ? "success" : "info",
    });
  };
  const submitDelivery = async (event: React.FormEvent) => {
    event.preventDefault();
    const material = materialRows.find((row) => row.apiId === Number(deliveryMaterialId));
    const quantity = Number(deliveryQuantity);
    if (!material?.apiId || !supplierName.trim() || !Number.isFinite(quantity) || quantity <= 0) {
      setDeliveryError("Укажи поставщика, материал и положительное количество.");
      return;
    }

    setDeliverySaving(true);
    setDeliveryError("");
    try {
      let supplier = (await listSuppliers()).find((item) => item.name.trim().toLocaleLowerCase("ru-RU") === supplierName.trim().toLocaleLowerCase("ru-RU"));
      if (!supplier) supplier = await createSupplier(supplierName.trim());

      const deliveryNumber = `IN-${Date.now()}`;
      await receiveDelivery({
        delivery_number: deliveryNumber,
        supplier_id: supplier.id,
        items: [{
          material_id: material.apiId,
          quantity,
          unit: material.unit,
          batch_number: batchNumber.trim() || null,
          recommended_use_by: recommendedUseBy || null,
        }],
      });
      setDeliveryOpen(false);
      setSupplierName("");
      setDeliveryMaterialId("");
      setDeliveryQuantity("");
      setBatchNumber("");
      setRecommendedUseBy("");
      try {
        await onReloadData();
        onAction(`Поставка ${deliveryNumber} принята; партия добавлена на склад.`);
      } catch (error) {
        onAction(`Поставка ${deliveryNumber} сохранена, но обновить список не удалось: ${error instanceof Error ? error.message : "ошибка API"}`);
      }
    } catch (error) {
      setDeliveryError(error instanceof Error ? error.message : "Не удалось принять поставку.");
    } finally {
      setDeliverySaving(false);
    }
  };
  const moveQueueEntry = async (entryId: number, targetId: number, placeAfter = false) => {
    const reordered = [...purchaseQueue];
    const from = reordered.findIndex((entry) => entry.id === entryId);
    let to = reordered.findIndex((entry) => entry.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    const [entry] = reordered.splice(from, 1);
    to = reordered.findIndex((item) => item.id === targetId);
    if (placeAfter) to += 1;
    reordered.splice(to, 0, entry);
    try {
      const result = await reorderPurchaseQueue(reordered.map((item) => item.id));
      setPurchaseQueue(result.items);
      setWarehouseCapacity(result.warehouse);
    } catch (error) {
      onAction(`Не удалось изменить приоритет: ${error instanceof Error ? error.message : "ошибка API"}`);
    } finally {
      setDraggedQueueId(null);
    }
  };
  const confirmQueueEntry = async (entry: PurchaseQueueItem) => {
    const quantity = Number(entry.ready_quantity);
    if (quantity <= 0) return;
    setQueueActionId(entry.id);
    try {
      const result = await confirmQueuedPurchase(entry.id, quantity);
      setWarehouseCapacity(result.warehouse);
      const message = `Покупка подтверждена: ${result.material_name} · ${formatMaterialAmount(Number(result.purchased_quantity), entry.unit)}.`;
      try {
        await onReloadData();
        onAction(message);
      } catch (error) {
        onAction(`${message} Не удалось обновить страницу: ${error instanceof Error ? error.message : "ошибка API"}`);
      }
    } catch (error) {
      onAction(`Не удалось подтвердить покупку: ${error instanceof Error ? error.message : "ошибка API"}`);
    } finally {
      setQueueActionId(null);
    }
  };
  return <div>
    <div className="page-actions"><div className="table-tools"><SearchField value={query} onChange={setQuery} placeholder="Поиск материала..." ariaLabel="Поиск по материалам"/><button className={`secondary-button ${lowOnly ? "active" : ""}`} onClick={() => setLowOnly((value) => !value)}><Icon name="filter"/>Низкий остаток</button></div><div className="table-tools">{apiConnected && <button className="secondary-button" disabled={!materialRows.some((item) => item.apiId)} onClick={() => { setDeliveryError(""); setDeliveryMaterialId(materialRows.find((item) => item.apiId)?.apiId?.toString() ?? ""); setDeliveryOpen(true); }}>Принять поставку</button>}<button className="primary-button" onClick={() => setCatalogOpen(true)}><Icon name="plus"/>Добавить материал</button></div></div>
    <Card className="table-card material-table-card">
      <div className="table-wrap">
        <table>
          <thead><tr><th>Материал</th><th>Тип</th><th>Цвет</th><th>Остаток</th><th>Хватит примерно</th><th>Состояние</th><th></th></tr></thead>
          <tbody>{filtered.map((m) => <tr key={m.name}>
            <td><div className="material-name"><span className="spool"><i style={{background:m.color}}/></span><div><b>{m.name}</b><small>Оригинальная катушка</small></div></div></td>
            <td>{m.type}</td>
            <td><span className="color-name"><i style={{background:m.color}}/>{m.colorName}</span></td>
            <td><div className="stock-cell"><span><b>{formatMaterialAmount(m.stock, m.unit)}</b><small>из {formatMaterialAmount(m.max, m.unit)}</small></span><Progress value={m.stock/m.max*100} tone={getAvailableStock(m) < (m.minimumStock ?? 1.5) ? "danger-fill" : ""}/></div></td>
            <td><b>{formatOperatingHours(m.hours)} ч</b></td>
            <td><Badge tone={getAvailableStock(m) === 0 ? "red" : getAvailableStock(m) < (m.minimumStock ?? 2) ? "amber" : "green"}>{m.status}</Badge></td>
            <td>{editingStock===m.name ? (
              <div className="stock-inline-edit">
                <input type="number" min="0" step="0.1" value={stockValue} onChange={(event)=>setStockValue(event.target.value)} aria-label={`Количество ${m.name}`}/>
                <button type="button" className="secondary-button" onClick={()=>{
                  const next=Math.max(0,Number(stockValue)||0);
                  setMaterialRows((current)=>current.map((row)=>row.name===m.name?{...row,stock:next,status:next<1?"Мало":next<2?"Заканчивается":"В наличии"}:row));
                  setEditingStock(null);
                  onAction(`Остаток ${m.name} обновлён: ${formatMaterialAmount(next, m.unit)}`);
                  void onLog({kind:"production",category:"material",title:`Остаток ${m.name} обновлён`,description:`Новое количество: ${formatMaterialAmount(next, m.unit)}`,actor:"Локальный пользователь",target:m.name,severity:next<1?"danger":next<2?"warning":"info"});
                }}>Сохранить</button>
              </div>
            ) : (
              <ActionMenu open={openMenu===m.name} onToggle={()=>setOpenMenu(openMenu===m.name?null:m.name)} items={apiConnected ? [
              {label:"Корректировка остатков пока недоступна",disabled:true,action:()=>{}},
              {label:"История движений пока недоступна",disabled:true,action:()=>{}},
              ] : [
                {label:"Изменить количество",action:()=>{setOpenMenu(null);setEditingStock(m.name);setStockValue(String(m.stock));}},
                {label:m.autoReorder?"Отключить предзаказ":"Автопредзаказ",action:()=>toggleAutoReorder(m)},
                {label:"История расхода",action:()=>{setOpenMenu(null);onAction(`История расхода материала ${m.name}`);}}
              ]}/>
            )}</td>
          </tr>)}</tbody>
        </table>
      </div>
      {filtered.length === 0 && <div className="empty-state">Материалы не найдены</div>}
    </Card>
    <div className="material-summary">
      <Card><span className="summary-icon"><Icon name="weight"/></span><div><p>Общий остаток</p><b>{formatMaterialAmount(totalStockKg, "kg")} · {formatMaterialAmount(totalStockLiters, "l")}</b><small>{materialRows.length} типов материала</small></div></Card>
      <Card><span className="summary-icon"><Icon name="clock"/></span><div><p>Расчётный ресурс</p><b>{Math.round(estimatedHours)} часов</b><small>при текущей загрузке</small></div></Card>
      <Card><span className="summary-icon warning"><Icon name="alert"/></span><div><p>Ниже минимума</p><b>{lowStockCount} позиции</b><small>нужно пополнить</small></div></Card>
    </div>
    <div className="materials-insights warehouse-only"><WarehouseCapacity rows={materialRows} capacity={Number(warehouseCapacity.capacity_kg)}/></div>
    {catalogOpen && <MaterialCatalogModal
      existingNames={materialRows.map((material) => material.name)}
      apiConnected={apiConnected}
      onClose={() => setCatalogOpen(false)}
      onAdd={async (item) => {
        if (apiConnected) {
          let result;
          try {
            result = await requestStorePurchase({
              code: item.id.toUpperCase(),
              name: item.name,
              material_type: item.type,
              unit: item.unit,
              brand: item.brand,
              quantity: item.packageSize,
            });
          } catch (error) {
            onAction(`Не удалось оформить покупку: ${error instanceof Error ? error.message : "ошибка API"}`);
            return;
          }
          setCatalogOpen(false);
          setWarehouseCapacity(result.warehouse);
          const purchased = Number(result.purchased_quantity);
          const queued = Number(result.queued_quantity);
          const message = queued > 0
            ? `${item.name}: ${formatMaterialAmount(purchased, item.unit)} поступило сейчас, ${formatMaterialAmount(queued, item.unit)} добавлено в очередь.`
            : `${item.name}: покупка ${formatMaterialAmount(purchased, item.unit)} подтверждена.`;
          try {
            await onReloadData();
            onAction(message);
          } catch (error) {
            onAction(`${message} Не удалось обновить страницу: ${error instanceof Error ? error.message : "ошибка API"}`);
          }
          return;
        }
        setMaterialRows((current) => [{
          name: item.name,
          type: item.type,
          color: item.color,
          colorName: item.colorName,
          stock: item.packageSize,
          reserved: 0,
          unit: item.unit,
          hours: item.unit === "kg" ? item.packageSize * 15 : item.packageSize * 14,
          max: item.packageSize,
          status: "В наличии",
          expirationAt: "2027-12-31T00:00:00+03:00",
          autoReorder: false,
        }, ...current]);
        setCatalogOpen(false);
        onAction(`${item.name} добавлен в склад`);
        void onLog({
          kind: "production",
          category: "material",
          title: `${item.name} добавлен в склад`,
          description: `${item.brand} · ${formatMaterialAmount(item.packageSize, item.unit)} · ${item.variant}`,
          actor: "Локальный пользователь",
          target: item.name,
          severity: "success",
        });
      }}
    />}
    {apiConnected && <Card className="purchase-queue-card">
      <div className="purchase-queue-heading">
        <div>
          <span className="eyebrow">ЗАКУПКИ</span>
          <h3>Очередь ожидания</h3>
          <p>Порядок задаёт приоритет. Когда освобождается место, можно подтвердить доступную часть верхней позиции.</p>
        </div>
        <div className="purchase-capacity-summary">
          <b>{Number(warehouseCapacity.occupied_kg).toLocaleString("ru-RU", { maximumFractionDigits: 2 })} / {Number(warehouseCapacity.capacity_kg).toLocaleString("ru-RU", { maximumFractionDigits: 0 })} кг</b>
          <span>Свободно {Number(warehouseCapacity.free_kg).toLocaleString("ru-RU", { maximumFractionDigits: 2 })} кг</span>
        </div>
      </div>
      {purchaseQueue.length === 0
        ? <div className="purchase-queue-empty">Покупок, ожидающих места, пока нет.</div>
        : <ol className="purchase-queue-list">
          {purchaseQueue.map((entry, index) => {
            const ready = Number(entry.ready_quantity);
            return <li
              key={entry.id}
              className={`purchase-queue-item ${draggedQueueId === entry.id ? "dragging" : ""}`}
              draggable
              onDragStart={(event) => {
                setDraggedQueueId(entry.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", String(entry.id));
              }}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                const draggedId = Number(event.dataTransfer.getData("text/plain"));
                if (draggedId) void moveQueueEntry(draggedId, entry.id);
              }}
              onDragEnd={() => setDraggedQueueId(null)}
            >
              <span className="purchase-queue-grip" aria-hidden="true">⠿</span>
              <span className="purchase-queue-priority">{index + 1}</span>
              <div className="purchase-queue-copy">
                <b>{entry.material_name}</b>
                <span>Осталось купить {formatMaterialAmount(Number(entry.remaining_quantity), entry.unit)}</span>
                {ready > 0
                  ? <small>Появилось место для {formatMaterialAmount(ready, entry.unit)} · требуется подтверждение</small>
                  : <small>Ожидает свободного места</small>}
              </div>
              <div className="purchase-queue-actions">
                <button type="button" className="icon-button" disabled={index === 0} aria-label="Повысить приоритет" onClick={() => void moveQueueEntry(entry.id, purchaseQueue[index - 1].id)}>↑</button>
                <button type="button" className="icon-button" disabled={index === purchaseQueue.length - 1} aria-label="Понизить приоритет" onClick={() => void moveQueueEntry(entry.id, purchaseQueue[index + 1].id, true)}>↓</button>
                {ready > 0 && <button type="button" className="primary-button" disabled={queueActionId === entry.id} onClick={() => void confirmQueueEntry(entry)}>{queueActionId === entry.id ? "Обработка..." : `Подтвердить ${formatMaterialAmount(ready, entry.unit)}`}</button>}
              </div>
            </li>;
          })}
        </ol>}
    </Card>}
    {deliveryOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !deliverySaving) setDeliveryOpen(false); }}>
      <section className="order-modal delivery-modal" role="dialog" aria-modal="true" aria-labelledby="delivery-modal-title">
        <div className="modal-head">
          <div><span className="eyebrow">СКЛАД · ПОСТАВКА</span><h2 id="delivery-modal-title">Принять поставку</h2></div>
          <button type="button" className="icon-button" disabled={deliverySaving} onClick={() => setDeliveryOpen(false)} aria-label="Закрыть">×</button>
        </div>
        <form className="order-form" onSubmit={submitDelivery}>
          <div className="order-form-main">
            <section className="form-section">
              <h3>Данные партии</h3>
              <div className="order-form-grid">
                <label>Поставщик<input value={supplierName} onChange={(event) => setSupplierName(event.target.value)} placeholder="Название поставщика" required/></label>
                <label>Материал<select value={deliveryMaterialId} onChange={(event) => setDeliveryMaterialId(event.target.value)} required>{materialRows.filter((item) => item.apiId).map((item) => <option key={item.apiId} value={item.apiId}>{item.name} · {item.unit === "kg" ? "кг" : "л"}</option>)}</select></label>
                <label>Количество<input type="number" min="0.001" step="0.001" value={deliveryQuantity} onChange={(event) => setDeliveryQuantity(event.target.value)} required/></label>
                <label>Номер партии<input value={batchNumber} onChange={(event) => setBatchNumber(event.target.value)} placeholder="Необязательно"/></label>
                <label>Рекомендуемый срок использования<input type="date" value={recommendedUseBy} onChange={(event) => setRecommendedUseBy(event.target.value)}/></label>
              </div>
              {deliveryError && <p className="form-error">{deliveryError}</p>}
            </section>
          </div>
          <aside className="order-summary">
            <span className="eyebrow">СОХРАНЕНИЕ В БАЗУ</span>
            <h3>Поступление на склад</h3>
            <p>Поставка и партия будут записаны вместе с движением остатка. Если поставщика ещё нет, он будет создан автоматически.</p>
            <button type="submit" className="primary-button modal-submit" disabled={deliverySaving}>{deliverySaving ? "Сохраняем..." : "Принять поставку"}</button>
            <button type="button" className="secondary-button modal-cancel" disabled={deliverySaving} onClick={() => setDeliveryOpen(false)}>Отмена</button>
          </aside>
        </form>
      </section>
    </div>}
  </div>;
}

function MaterialCatalogModal({ existingNames, onClose, onAdd, apiConnected = false }: {
  existingNames: string[];
  apiConnected?: boolean;
  onClose: () => void;
  onAdd: (item: typeof materialCatalog[number]) => void;
}) {
  const [query, setQuery] = useState("");
  const [type, setType] = useState("Все");
  const [brand, setBrand] = useState("Все");
  const [availability, setAvailability] = useState("Все");
  const [customName, setCustomName] = useState("");
  const [customBrand, setCustomBrand] = useState("Индивидуальный");
  const [customType, setCustomType] = useState<"PLA" | "PETG" | "ABS" | "Resin" | "Other">("PLA");
  const [customColor, setCustomColor] = useState("#a8b4c4");
  const [customQuantity, setCustomQuantity] = useState(1);
  const [catalogQuantities, setCatalogQuantities] = useState<Record<string, number>>({});
  const types = ["Все", ...Array.from(new Set(materialCatalog.map((item) => item.type)))];
  const brands = ["Все", ...Array.from(new Set(materialCatalog.map((item) => item.brand)))];
  const filtered = materialCatalog.filter((item) => {
    const matchesQuery = matchesSearchQuery(query, item.name, item.brand, item.colorName, item.type, item.variant, item.diameter);
    return matchesQuery
      && (type === "Все" || item.type === type)
      && (brand === "Все" || item.brand === brand)
      && (availability === "Все" || (availability === "В наличии" ? item.inStock : !item.inStock));
  });

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return <div className="modal-backdrop material-catalog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section className="material-catalog-modal" role="dialog" aria-modal="true" aria-labelledby="material-catalog-title">
      <div className="material-catalog-head">
        <div><span className="eyebrow">КАТАЛОГ МАТЕРИАЛОВ</span><h2 id="material-catalog-title">Добавить материал</h2><p>{filtered.length} из {materialCatalog.length} позиций</p></div>
        <button type="button" className="icon-button" onClick={onClose} aria-label="Закрыть каталог">×</button>
      </div>
      <div className="material-catalog-tools">
        <SearchField className="catalog-search" value={query} onChange={setQuery} placeholder="Поиск по названию, бренду или цвету..." autoFocus ariaLabel="Поиск в каталоге материалов"/>
        <div className="catalog-filters">
          <label>Тип<select value={type} onChange={(event) => setType(event.target.value)}>{types.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>Бренд<select value={brand} onChange={(event) => setBrand(event.target.value)}>{brands.map((option) => <option key={option}>{option}</option>)}</select></label>
          <label>Наличие<select value={availability} onChange={(event) => setAvailability(event.target.value)}><option>Все</option><option>В наличии</option><option>Нет в наличии</option></select></label>
        </div>
      </div>
      <div className="material-catalog-grid">
        {filtered.map((item) => {
          const alreadyAdded = !apiConnected && existingNames.includes(item.name);
          const remainingPercent = item.inStock ? Math.min(100, Math.round(item.stock / Math.max(item.stock + 4, 1) * 100)) : 0;
          const quantity = catalogQuantities[item.id] ?? 1;
          return <article className="catalog-material-card" style={{ "--material-color": item.color } as React.CSSProperties} key={item.id}>
            <div className="catalog-material-preview"><CatalogSpool color={item.color} id={item.id}/></div>
            <div className="catalog-material-info">
              <h3>{item.name}</h3>
              <p className="catalog-material-brand">{item.brand}</p>
              <b className="catalog-material-amount">{item.unit === "kg" ? `${Math.round(item.packageSize * 1000)} г` : `${Math.round(item.packageSize * 1000)} мл`}</b>
              <span className="catalog-material-packages">{item.packageSize === 1 ? "1 упаковка" : `${item.packageSize} упаковки`}</span>
              <Badge tone={item.inStock ? "green" : "red"}>{item.inStock ? "В наличии" : "Нет"}</Badge>
            </div>
            <div className="catalog-material-footer">
              <div className="catalog-specs"><span><small>Цвет</small><b>{item.colorName}</b></span><span><small>Вариант</small><b>{item.variant}</b></span><span><small>Диаметр</small><b>{item.diameter}</b></span></div>
              <div className="catalog-stock"><span>FS-{item.id}</span><div><i style={{ width: `${remainingPercent}%`, background: item.color }}/></div><b>{remainingPercent}%</b></div>
              <div className="catalog-card-actions">
                <div className="catalog-quantity" aria-label={`Количество упаковок ${item.name}`}>
                  <span>Кол-во</span>
                  <div>
                    <button type="button" aria-label="Уменьшить количество" disabled={!item.inStock || alreadyAdded || quantity <= 1} onClick={() => setCatalogQuantities((current) => ({ ...current, [item.id]: Math.max(1, quantity - 1) }))}>−</button>
                    <output aria-live="polite">{quantity}</output>
                    <button type="button" aria-label="Увеличить количество" disabled={!item.inStock || alreadyAdded || quantity >= 20} onClick={() => setCatalogQuantities((current) => ({ ...current, [item.id]: Math.min(20, quantity + 1) }))}>+</button>
                  </div>
                </div>
                <button type="button" className="primary-button" disabled={!item.inStock || alreadyAdded} onClick={() => onAdd({ ...item, packageSize: item.packageSize * quantity, stock: item.stock })}>{alreadyAdded ? "Уже добавлен" : item.inStock ? apiConnected ? "Заказать" : "Добавить в склад" : "Недоступно"}</button>
              </div>
            </div>
          </article>;
        })}
        <article className="catalog-material-card catalog-custom-card" style={{ "--material-color": customColor } as React.CSSProperties}>
          <div className="catalog-material-preview"><CatalogSpool color={customColor} id="custom"/></div>
          <div className="catalog-material-info">
            <h3>Индивидуальный заказ</h3>
            <p className="catalog-material-brand">Собственная катушка</p>
            <b className="catalog-material-amount">1000 г</b>
            <span className="catalog-material-packages">1 упаковка</span>
            <Badge tone="blue">На заказ</Badge>
          </div>
          <div className="catalog-material-footer catalog-custom-footer">
            <label>Название<input value={customName} onChange={(event) => setCustomName(event.target.value)} placeholder="Например: PLA Coral"/></label>
            <div className="catalog-custom-fields">
              <label>Бренд<input value={customBrand} onChange={(event) => setCustomBrand(event.target.value)} placeholder="Бренд"/></label>
              <label>Тип<select value={customType} onChange={(event) => setCustomType(event.target.value as typeof customType)}><option>PLA</option><option>PETG</option><option>ABS</option><option>Resin</option><option>Other</option></select></label>
              <label className="custom-color-field">Цвет<input type="color" value={customColor} onChange={(event) => setCustomColor(event.target.value)} aria-label="Цвет катушки"/></label>
              <div className="catalog-quantity custom-quantity">
                <span>Кол-во</span>
                <div>
                  <button type="button" aria-label="Уменьшить количество" disabled={customQuantity <= 1} onClick={() => setCustomQuantity((current) => Math.max(1, current - 1))}>−</button>
                  <output aria-live="polite">{customQuantity}</output>
                  <button type="button" aria-label="Увеличить количество" disabled={customQuantity >= 20} onClick={() => setCustomQuantity((current) => Math.min(20, current + 1))}>+</button>
                </div>
              </div>
            </div>
            <button
              type="button"
              className="primary-button"
              disabled={!customName.trim()}
              onClick={() => {
                const name = customName.trim();
                const item = {
                  id: `custom-${crypto.randomUUID()}`,
                  name,
                  brand: customBrand.trim() || "Индивидуальный",
                  type: customType,
                  color: customColor,
                  colorName: "Индивидуальный",
                  unit: customType === "Resin" ? "l" as const : "kg" as const,
                  packageSize: customQuantity,
                  stock: 1,
                  inStock: true,
                  diameter: customType === "Resin" ? "—" : "1.75 мм",
                  variant: "Индивидуальный",
                };
                onAdd(item);
              }}
            >{apiConnected ? "Заказать" : "Добавить в склад"}</button>
          </div>
        </article>
      </div>
      {filtered.length === 0 && <div className="empty-state catalog-empty">Материалы не найдены</div>}
    </section>
  </div>;
}

function CatalogSpool({ color, id }: { color: string; id: string }) {
  const prefix = `spool-${id.replace(/[^a-z0-9]/gi, "")}`;
  const filamentLines = Array.from({ length: 34 }, (_, index) => <path key={index} d={`M0 ${(14 + index * 3.1).toFixed(1)}H100`} />);
  return <svg className="catalog-spool-svg" viewBox="0 0 122 130" aria-hidden="true">
    <defs>
      <linearGradient id={`${prefix}-shade`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#000" stopOpacity=".6"/><stop offset=".28" stopColor="#fff" stopOpacity=".16"/><stop offset=".55" stopColor="#000" stopOpacity="0"/><stop offset="1" stopColor="#000" stopOpacity=".65"/></linearGradient>
      <linearGradient id={`${prefix}-side`} x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#000" stopOpacity=".4"/><stop offset=".4" stopColor="#000" stopOpacity="0"/><stop offset="1" stopColor="#000" stopOpacity=".2"/></linearGradient>
      <radialGradient id={`${prefix}-front`} cx=".32" cy=".28" r=".9"><stop offset="0" stopColor="#fff"/><stop offset="1" stopColor="#c9ccd3"/></radialGradient>
      <clipPath id={`${prefix}-clip`}><ellipse cx="52" cy="65" rx="34" ry="52"/><rect x="52" y="13" width="28" height="104"/></clipPath>
    </defs>
    <ellipse cx="46" cy="65" rx="38" ry="58" fill="#8a8d94"/><ellipse cx="46" cy="65" rx="38" ry="58" fill={`url(#${prefix}-side)`}/>
    <ellipse cx="52" cy="65" rx="34" ry="52" fill={color}/><rect x="52" y="13" width="28" height="104" fill={color}/>
    <g clipPath={`url(#${prefix}-clip)`}><g stroke="rgba(0,0,0,.2)" strokeWidth=".55" fill="none">{filamentLines}</g><path d="M30 0V130M40 0V130" stroke="rgba(255,255,255,.05)" strokeWidth="1.5"/></g>
    <ellipse cx="52" cy="65" rx="34" ry="52" fill={`url(#${prefix}-shade)`}/><rect x="52" y="13" width="28" height="104" fill={`url(#${prefix}-shade)`}/>
    <ellipse cx="76" cy="65" rx="38" ry="58" fill="#000" opacity=".38"/>
    <ellipse cx="80" cy="65" rx="38" ry="58" fill={`url(#${prefix}-front)`} stroke="rgba(0,0,0,.28)" strokeWidth="1.2"/>
    <ellipse cx="80" cy="65" rx="34.5" ry="53" fill="none" stroke="rgba(0,0,0,.34)" strokeWidth=".8"/>
    <ellipse cx="80" cy="65" rx="30" ry="46" fill="rgba(0,0,0,.07)" stroke="rgba(0,0,0,.34)" strokeWidth=".8"/>
    {[43,38,33,28.5].map((radius) => <ellipse key={radius} cx="80" cy="65" rx={radius * .655} ry={radius} fill="none" stroke="rgba(0,0,0,.34)" strokeWidth="1.7" strokeLinecap="round" strokeDasharray="0.01 3.6"/>)}
    <ellipse cx="80" cy="65" rx="16" ry="24.5" fill="#e4e6ea" stroke="rgba(0,0,0,.34)"/>
    <ellipse cx="80" cy="65" rx="12.5" ry="19" fill="none" stroke="rgba(255,255,255,.4)"/>
    <ellipse cx="80" cy="65" rx="9.8" ry="15" fill="#0b0c0f"/><ellipse cx="82" cy="65" rx="6" ry="11" fill="#1e2025"/>
  </svg>;
}

function OrderTable({rows=orders,sourceRows=rows,onAction,onUpdate,onEdit,onLog,showControls=true,printerRows=[],materialRows=[],setMaterialRows,setPrinterRows,onOpenPrinter,focusOrderId,apiConnected=false,onApiTransition,onApiConfirmOrder}:{rows?:typeof orders;sourceRows?:typeof orders;onAction:(message:string)=>void;onUpdate:(rows:typeof orders)=>void;onEdit:(order:typeof orders[number])=>void;onLog?: (payload:LogPayload)=>Promise<void>;showControls?:boolean;printerRows?:Printer[];materialRows?:MaterialInventoryRow[];setMaterialRows?:React.Dispatch<React.SetStateAction<MaterialInventoryRow[]>>;setPrinterRows?:React.Dispatch<React.SetStateAction<Printer[]>>;onOpenPrinter?:(name:string)=>void;focusOrderId?:string|null;apiConnected?:boolean;onApiTransition?:(printer:Printer, action:"pause"|"resume")=>Promise<void>;onApiConfirmOrder?:(order:typeof orders[number])=>Promise<void>}) {
  const [expandedId,setExpandedId]=useState<string|null>(null);
  const [openMenu,setOpenMenu]=useState<string|null>(null);
  useEffect(() => {
    if (focusOrderId && rows.some((order) => order.id === focusOrderId)) setExpandedId(focusOrderId);
  }, [focusOrderId]);
  const togglePause=(order:typeof orders[number])=>{
    const linkedPrinter=printerRows.find(printer=>printer.orderId===order.id);
    const materialBlocked=Boolean(linkedPrinter&&(linkedPrinter.status==="Нет материала"||linkedPrinter.missingMaterial));
    if(materialBlocked&&linkedPrinter){
      onUpdate(sourceRows.map(row=>row.id===order.id?{...row,status:"Заблокирован",printer:linkedPrinter.name}:row));
      setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name?{...printer,status:"Нет материала"}:printer));
      onAction(`Заказ ${order.id} заблокирован: принтеру не хватает материала`);
      void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} заблокирован`,description:`Принтер ${linkedPrinter.name} остановлен из-за отсутствия материала.`,actor:"Локальный пользователь",target:order.id,severity:"warning"});
      return;
    }

    if(order.status==="В работе"){
      if(!linkedPrinter||(linkedPrinter.status!=="Печатает"&&linkedPrinter.status!=="На паузе")){
        onUpdate(sourceRows.map(row=>row.id===order.id?{...row,status:"Ожидает",printer:"—"}:row));
        if(linkedPrinter){
          setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name?{...printer,orderId:null,task:"Готов к заданию",progress:0,finish:"—"}:printer));
        }
        onAction(`Заказ ${order.id} возвращён в очередь: принтер недоступен`);
        void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} возвращён в очередь`,description:"Назначенный принтер недоступен, поэтому заказ ожидает назначения.",actor:"Локальный пользователь",target:order.id,severity:"warning"});
        return;
      }
      onUpdate(sourceRows.map(row=>row.id===order.id?{...row,status:"На паузе"}:row));
      if(linkedPrinter?.status==="Печатает"){
        setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name?{...printer,status:"На паузе"}:printer));
      }
      onAction(`Заказ ${order.id} поставлен на паузу`);
      void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} поставлен на паузу`,description:`Принтер ${linkedPrinter.name} синхронизирован с заказом.`,actor:"Локальный пользователь",target:order.id,severity:"warning"});
      return;
    }

    const canResume=linkedPrinter?.status==="На паузе"||linkedPrinter?.status==="Печатает";
    if(canResume&&linkedPrinter){
      onUpdate(sourceRows.map(row=>row.id===order.id?{...row,status:"В работе",printer:linkedPrinter.name}:row));
      if(linkedPrinter.status==="На паузе"){
        setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name?{...printer,status:"Печатает"}:printer));
      }
      onAction(`Заказ ${order.id} возобновлён на принтере ${linkedPrinter.name}`);
      void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} возобновлён`,description:`Печать продолжается на ${linkedPrinter.name}.`,actor:"Локальный пользователь",target:order.id,severity:"info"});
      return;
    }

    onUpdate(sourceRows.map(row=>row.id===order.id?{...row,status:"Ожидает",printer:"—"}:row));
    if(linkedPrinter){
      setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name?{...printer,orderId:null,task:"Готов к заданию",progress:0,finish:"—"}:printer));
    }
    onAction(`Заказ ${order.id} возвращён в очередь: назначенный принтер недоступен или занят`);
    void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} возвращён в очередь`,description:"Назначенный принтер недоступен, поэтому заказ снят с паузы и ожидает назначения.",actor:"Локальный пользователь",target:order.id,severity:"warning"});
  };
  const deleteOrder=(order:typeof orders[number])=>{
    const reservation=order.materialReservation;
    if(reservation){
      const reservedMaterial=reservation.material.trim().toLocaleLowerCase("ru-RU");
      setMaterialRows?.(current=>current.map(material=>material.name.trim().toLocaleLowerCase("ru-RU")===reservedMaterial
        ?{...material,reserved:Math.max(0,material.reserved-reservation.amount)}
        :material));
    }
    const linkedPrinter=printerRows.find(printer=>printer.orderId===order.id);
    if(linkedPrinter){
      setPrinterRows?.(current=>current.map(printer=>printer.name===linkedPrinter.name
        ?{...printer,status:printer.status==="Обслуживание"||printer.status==="Офлайн"?printer.status:"Свободен",orderId:null,task:"Готов к заданию",missingMaterial:null,progress:0,finish:"—"}
        :printer));
    }
    onUpdate(sourceRows.filter(row=>row.id!==order.id));
    setOpenMenu(null);
    setExpandedId(null);
    onAction(`Заказ ${order.id} удалён`);
    void onLog?.({kind:"production",category:"order",title:`Заказ ${order.id} удалён`,description:`Удалён заказ «${order.model}»`,actor:"Локальный пользователь",target:order.id,severity:"danger"});
  };
  const formatDate = (value?: string | null) => value
    ? new Intl.DateTimeFormat("ru-RU", {day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit"}).format(new Date(value))
    : "—";
  return <div className="table-wrap"><table><thead><tr><th>Заказ</th><th>3D-модель</th><th>Экземпляры</th><th>Материал</th><th>Принтер</th><th>Длительность</th><th>Статус</th>{showControls&&<th></th>}</tr></thead><tbody>{rows.map(order=>{
    const expanded=expandedId===order.id;
    const assignedPrinter = printerRows.find((printer) => printer.name === order.printer);
    const canOpenPrinter = Boolean(assignedPrinter && onOpenPrinter);
    const orderMaterial = materialRows.find((material) => material.name.trim().toLocaleLowerCase("ru-RU") === order.material.trim().toLocaleLowerCase("ru-RU"));
    const materialUnit = orderMaterial?.unit ?? materials.find((material) => material.name === order.material)?.unit ?? "kg";
    const availableMaterial = orderMaterial ? getAvailableStock(orderMaterial) : 0;
    const orderReservation = order.materialReservation && order.materialReservation.material.trim().toLocaleLowerCase("ru-RU") === order.material.trim().toLocaleLowerCase("ru-RU")
      ? order.materialReservation.amount
      : 0;
    const linkedPrinter = printerRows.find((printer) => printer.orderId === order.id);
    const materialBlocked = Boolean(linkedPrinter && (linkedPrinter.status === "Нет материала" || linkedPrinter.missingMaterial));
    const canPauseOrResume = Boolean(linkedPrinter && !materialBlocked && (linkedPrinter.status === "Печатает" || linkedPrinter.status === "На паузе"));
    const pauseActionLabel = materialBlocked
      ? "Отметить блокировку"
      : order.status === "На паузе" && canPauseOrResume
        ? "Возобновить"
        : order.status === "В работе" && canPauseOrResume
          ? "Поставить на паузу"
          : "Вернуть в очередь";
    const availableForOrder = orderMaterial ? getAvailableStockForOrder(orderMaterial, orderReservation) : 0;
    const materialAlreadyConsumed = Boolean(order.materialConsumed && order.materialConsumed >= order.materialRequired);
    const materialShortfall = materialAlreadyConsumed ? 0 : Math.max(0, order.materialRequired - availableForOrder);
    const hasEnoughMaterial = Boolean(orderMaterial && (materialAlreadyConsumed || materialShortfall === 0));
    return <Fragment key={order.id}>
      <tr className={expanded?"order-row expanded":""}>
        <td><b>{order.id}</b></td><td>{order.model}</td><td>{order.quantity} шт.</td><td>{order.material}</td><td>{order.printer}</td><td>{order.duration}</td>
        <td><Badge tone={order.status=== "В работе"?"green":order.status=== "Заблокирован"?"red":order.status=== "Готов"?"blue":order.status=== "На паузе"?"amber":"gray"}>{order.status}</Badge></td>
        {showControls&&<td className="order-controls-cell"><div className="order-row-controls">
          <ActionMenu open={openMenu===order.id} onToggle={()=>setOpenMenu(openMenu===order.id?null:order.id)} items={apiConnected ? [
            {label:"Изменение заказа пока недоступно",disabled:true,action:()=>{}},
            ...(order.status === "Заблокирован" ? [{label:"Проверить остаток и подтвердить",action:()=>{setOpenMenu(null);void onApiConfirmOrder?.(order);}}] : []),
            ...(linkedPrinter && order.status === "В работе" ? [{label:"Поставить на паузу",action:()=>{setOpenMenu(null);void onApiTransition?.(linkedPrinter,"pause");}}] : []),
            ...(linkedPrinter && order.status === "На паузе" ? [{label:"Возобновить",action:()=>{setOpenMenu(null);void onApiTransition?.(linkedPrinter,"resume");}}] : []),
          ] : [
            {label:"Изменить",action:()=>{setOpenMenu(null);onEdit(order)}},
            ...(["В работе","На паузе"].includes(order.status)?[{label:pauseActionLabel,action:()=>{setOpenMenu(null);togglePause(order)}}]:[]),
            {label:"Удалить",tone:"danger",action:()=>deleteOrder(order)},
          ]}/>
          <button type="button" className={`order-expand-button ${expanded?"open":""}`} onClick={()=>setExpandedId(expanded?null:order.id)} aria-label={`${expanded?"Свернуть":"Показать"} детали заказа ${order.id}`} aria-expanded={expanded}><Icon name="chevron" size={17}/></button>
        </div></td>}
      </tr>
      {showControls&&expanded && <tr className="order-detail-row"><td colSpan={8}>
        <div className="order-detail">
          <div className="order-detail-heading">
            <div><span className="eyebrow">ДЕТАЛИ ЗАКАЗА · {order.id}</span><h3>{order.model}</h3></div>
            <Badge tone={order.status === "В работе" ? "green" : order.status === "Заблокирован" ? "red" : order.status === "Готов" ? "blue" : order.status === "На паузе" ? "amber" : "gray"}>{order.status}</Badge>
          </div>
          <div className="order-detail-sections">
            <section className="order-detail-section">
              <h4>Заказчик и сроки</h4>
              <div className="order-detail-grid">
                <div><span>Заказчик</span><b>{order.customer || "Не указан"}</b></div>
                <div><span>Принят в работу</span><b>{formatDate(order.acceptedAt)}</b></div>
                <div><span>Сдать по плану</span><b>{formatDate(order.dueAt)}</b></div>
                <div><span>Фактическое завершение</span><b>{formatDate(order.completedAt)}</b></div>
                <div><span>Приоритет</span><b>{order.priority}</b></div>
              </div>
            </section>
            <section className="order-detail-section">
              <h4>Параметры печати</h4>
              <div className="order-detail-grid">
                <div><span>Принтер</span><b>{order.printer === "—" ? "Ожидает назначения" : order.printer}</b></div>
                <div><span>Слой / заполнение</span><b>{order.layerHeight || "0.20 мм"} / {order.infill ?? 20}%</b></div>
                <div><span>Поддержки</span><b>{order.supports === false ? "Не нужны" : "Нужны"}</b></div>
              </div>
              {order.printProgress !== undefined && ["В работе", "На паузе"].includes(order.status) && <div className="order-print-progress">
                <div><span>Прогресс печати</span><b>{order.printProgress}%</b></div>
                <Progress value={order.printProgress}/>
              </div>}
              <div className={`order-material-card ${orderMaterial ? hasEnoughMaterial ? "sufficient" : "shortage" : "missing"}`}>
                <div className="order-material-card-heading">
                  <div><span>Материал заказа</span><b>{order.material}</b></div>
                  <Badge tone={!orderMaterial ? "red" : materialAlreadyConsumed || hasEnoughMaterial ? "green" : "red"}>
                    {!orderMaterial ? "Нет на складе" : materialAlreadyConsumed ? "Списано" : hasEnoughMaterial ? "Хватает" : "Дефицит"}
                  </Badge>
                </div>
                <div className="order-material-quantities">
                  <div>
                    <span>{materialAlreadyConsumed ? "Свободно сейчас" : "Доступно для заказа"}</span>
                    <b>{formatMaterialAmount(availableForOrder, materialUnit)}</b>
                    <small>{orderMaterial
                      ? `${formatMaterialAmount(availableMaterial, materialUnit)} свободно · всего ${formatMaterialAmount(orderMaterial.stock, materialUnit)} · резерв ${formatMaterialAmount(orderMaterial.reserved, materialUnit)}`
                      : "Материал отсутствует в списке склада"}</small>
                  </div>
                  <div>
                    <span>{materialAlreadyConsumed ? "Списано на заказ" : "Списано / требуется"}</span>
                    <b>{formatMaterialAmount(order.materialConsumed ?? 0, materialUnit)} / {formatMaterialAmount(order.materialRequired, materialUnit)}</b>
                    <small>{materialAlreadyConsumed ? "заказ израсходовал весь материал" : ["В работе", "На паузе"].includes(order.status) ? "списывается по мере печати" : "зарезервировано до запуска печати"}</small>
                  </div>
                </div>
                <p className="order-material-note">
                  {!orderMaterial
                    ? "Добавьте материал на склад, чтобы проверить доступность."
                    : materialAlreadyConsumed
                      ? `Материал ${formatMaterialAmount(order.materialConsumed ?? order.materialRequired, materialUnit)} полностью израсходован на заказ.`
                      : order.materialConsumed && order.materialConsumed > 0
                        ? `Уже израсходовано ${formatMaterialAmount(order.materialConsumed, materialUnit)}; остаток заказа зарезервирован.`
                      : hasEnoughMaterial
                      ? `После выполнения заказа останется ${formatMaterialAmount(availableForOrder - order.materialRequired, materialUnit)} свободно.`
                      : `Не хватает ${formatMaterialAmount(materialShortfall, materialUnit)} для выполнения заказа.`}
                </p>
              </div>
            </section>
          </div>
          <div className="order-detail-comment"><span>Комментарий заказчика</span><p>{order.comment || "Комментарий не указан"}</p></div>
          <div className="order-detail-actions">
            <button type="button" className="primary-button order-printer-link" disabled={!canOpenPrinter} onClick={() => {
              if (canOpenPrinter) onOpenPrinter?.(order.printer);
            }}>
              <Icon name="printer" size={16}/>
              {order.printer === "—" ? "Принтер не назначен" : canOpenPrinter ? `Перейти к принтеру ${order.printer}` : `Принтер ${order.printer} недоступен`}
            </button>
            <div className="order-detail-action-group">
            {apiConnected
              ? <div className="order-detail-action-group">
                  {order.status === "Заблокирован" && <button type="button" className="primary-button" onClick={() => { void onApiConfirmOrder?.(order); }}>Проверить остаток и подтвердить</button>}
                  <span className="demo-data-note">Редактирование и остальные переходы подключим следующим этапом.</span>
                </div>
              : <>
                <button type="button" className="secondary-button" onClick={()=>onEdit(order)}>Изменить</button>
                {(["В работе","На паузе"].includes(order.status) && <button type="button" className="secondary-button" onClick={()=>togglePause(order)}>{pauseActionLabel}</button>)}
                <button type="button" className="order-delete-button" onClick={()=>deleteOrder(order)}>Удалить</button>
              </>}
            </div>
          </div>
        </div>
      </td></tr>}
    </Fragment>;
  })}</tbody></table></div>;
}

function OrdersPage({ onAction, onLog, rows, setRows, editRequestId, onEditRequestHandled, printerRows, setPrinterRows, materialRows, setMaterialRows, onOpenPrinter, searchRequest, onSearchRequestHandled, apiConnected, onReloadData, onApiTransition, onApiConfirmOrder }: {
  onAction: (message: string) => void;
  onLog: (payload: LogPayload) => Promise<void>;
  rows: typeof orders;
  setRows: React.Dispatch<React.SetStateAction<typeof orders>>;
  editRequestId: string | null;
  onEditRequestHandled: () => void;
  printerRows: Printer[];
  setPrinterRows: React.Dispatch<React.SetStateAction<Printer[]>>;
  materialRows: MaterialInventoryRow[];
  setMaterialRows: React.Dispatch<React.SetStateAction<MaterialInventoryRow[]>>;
  onOpenPrinter: (name: string) => void;
  searchRequest: SearchNavigationRequest | null;
  onSearchRequestHandled: () => void;
  apiConnected: boolean;
  onReloadData: () => Promise<void>;
  onApiTransition: (printer: Printer, action: "pause" | "resume") => Promise<void>;
  onApiConfirmOrder: (order: typeof orders[number]) => Promise<void>;
}) {
  const [filter, setFilter] = useState("Все");
  const [query, setQuery] = useState("");
  const [focusOrderId, setFocusOrderId] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modelName, setModelName] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState("");
  const [fileBytes, setFileBytes] = useState(0);
  const [quantity, setQuantity] = useState(1);
  const [material, setMaterial] = useState(materialRows[0]?.name ?? materials[0].name);
  const [materialRequired, setMaterialRequired] = useState(0);
  const [printer, setPrinter] = useState("Автоматически");
  const [priority, setPriority] = useState("Обычный");
  const [layerHeight, setLayerHeight] = useState("0.20 мм");
  const [infill, setInfill] = useState(20);
  const [supports, setSupports] = useState(true);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [estimate, setEstimate] = useState({ hours: 3, minutes: 0, totalMinutes: 180 });
  const [estimateLoading, setEstimateLoading] = useState(false);
  const [estimateError, setEstimateError] = useState("");

  useEffect(() => {
    if (searchRequest?.kind !== "order") return;
    setFilter("Все");
    setQuery(searchRequest.query);
    setFocusOrderId(searchRequest.query);
    onSearchRequestHandled();
  }, [searchRequest, onSearchRequestHandled]);

  const requestEstimate = async (signal?: AbortSignal) => {
    const response = await fetch("/api/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file_bytes: fileBytes,
        quantity,
        material,
        printer,
        layer_height_mm: Number(layerHeight.replace(",", ".").replace(/[^\d.]/g, "")),
        infill,
        supports,
        priority,
      }),
      signal,
    });
    if (!response.ok) throw new Error("Не удалось рассчитать время");
    return response.json() as Promise<{ hours: number; minutes: number; total_minutes: number }>;
  };

  useEffect(() => {
    if (!modalOpen) return;
    const controller = new AbortController();
    setEstimateLoading(true);
    setEstimateError("");
    requestEstimate(controller.signal)
      .then((result) => setEstimate({
        hours: result.hours,
        minutes: result.minutes,
        totalMinutes: result.total_minutes,
      }))
      .catch((requestError) => {
        if (requestError instanceof DOMException && requestError.name === "AbortError") return;
        setEstimateError(
          requestError instanceof Error ? requestError.message : "Не удалось рассчитать время.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setEstimateLoading(false);
      });
    return () => controller.abort();
  }, [modalOpen, fileBytes, quantity, material, printer, layerHeight, infill, supports, priority]);

  const filtered = rows.filter((order) => {
    const matchesFilter = filter === "Ожидают"
      ? order.status === "Ожидает"
      : filter === "В работе"
        ? order.status === "В работе"
        : filter === "Завершены"
          ? order.status === "Готов"
          : true;
    const linkedPrinter = printerRows.find((printer) => printer.orderId === order.id || printer.name === order.printer);
    return matchesFilter && matchesSearchQuery(query, order.id, order.model, order.quantity, order.material, order.printer, order.duration, order.status, order.priority, order.customer, order.comment, linkedPrinter?.manufacturer, linkedPrinter?.model);
  });
  const orderFilters = [
    { label: "Все", count: rows.length },
    { label: "Ожидают", count: rows.filter((order) => order.status === "Ожидает").length },
    { label: "В работе", count: rows.filter((order) => order.status === "В работе").length },
    { label: "Завершены", count: rows.filter((order) => order.status === "Готов").length },
  ];
  const editingOrder = editingId ? rows.find((row) => row.id === editingId) : undefined;
  const printerAssignmentLocked = Boolean(editingOrder && ["В работе", "На паузе", "Заблокирован"].includes(editingOrder.status));

  const closeModal = () => {
    setModalOpen(false);
    setEditingId(null);
    setError("");
    setFileName("");
    setFileSize("");
    setFileBytes(0);
    setQuantity(1);
    setMaterialRequired(0);
  };

  const openEdit = useCallback((order: typeof orders[number]) => {
    setEditingId(order.id);
    setModelName(order.model);
    setQuantity(order.quantity);
    setMaterial(order.material);
    setMaterialRequired(order.materialRequired);
    const assignedPrinter = printerRows.find((item) => item.orderId === order.id)
      ?? printerRows.find((item) => item.name === order.printer || `${item.name} · ${item.model}` === order.printer);
    setPrinter(assignedPrinter?.name ?? "Автоматически");
    setPriority(order.priority);
    setFileName("");
    setFileSize("");
    setFileBytes(0);
    setModalOpen(true);
  }, [printerRows]);

  useEffect(() => {
    if (!editRequestId) return;
    const order = rows.find((row) => row.id === editRequestId);
    if (order) {
      setFilter("Все");
      openEdit(order);
    }
    onEditRequestHandled();
  }, [editRequestId, rows, openEdit, onEditRequestHandled]);

  const submitOrder = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!modelName.trim()) {
      setError("Укажите название модели или загрузите файл.");
      return;
    }
    if (materialRequired <= 0) {
      setError("Укажите количество материала, необходимое для завершения заказа.");
      return;
    }

    const existingOrder = editingId ? rows.find((row) => row.id === editingId) : undefined;
    if (apiConnected && editingId) {
      setError("Изменение существующего заказа пока не подключено к API.");
      return;
    }
    if (editingId && !existingOrder) {
      setError("Заказ больше не существует.");
      return;
    }
    const selectedPrinter = printer === "Автоматически" ? "—" : printer;
    const linkedPrinter = existingOrder ? printerRows.find((item) => item.orderId === existingOrder.id) : undefined;
    const currentPrinter = linkedPrinter?.name ?? existingOrder?.printer;
    if (existingOrder && ["В работе", "На паузе", "Заблокирован"].includes(existingOrder.status) && selectedPrinter !== currentPrinter) {
      setError("Нельзя менять принтер у активного заказа. Сначала верните заказ в очередь.");
      return;
    }
    if (existingOrder?.materialReservation) {
      const reservation = existingOrder.materialReservation;
      const sameMaterial = reservation.material.trim().toLocaleLowerCase("ru-RU") === material.trim().toLocaleLowerCase("ru-RU");
      const updatedMaterial = materialRows.find((item) => item.name.trim().toLocaleLowerCase("ru-RU") === material.trim().toLocaleLowerCase("ru-RU"));
      const availableForUpdatedOrder = updatedMaterial
        ? getAvailableStockForOrder(updatedMaterial, sameMaterial ? reservation.amount : 0)
        : 0;
      if (!updatedMaterial || availableForUpdatedOrder < materialRequired) {
        const unit = updatedMaterial?.unit ?? "kg";
        setError(`Для активного заказа нужно ${formatMaterialAmount(materialRequired, unit)}, доступно для него ${formatMaterialAmount(availableForUpdatedOrder, unit)}. Освободите или пополните материал перед сохранением.`);
        return;
      }
    }
    let duration = existingOrder?.duration ?? "";
    let durationMinutes = estimate.totalMinutes;
    if (!editingId || fileBytes > 0) {
      try {
        const result = await requestEstimate();
        duration = `${result.hours}ч ${result.minutes}м`;
        durationMinutes = result.total_minutes;
      } catch {
        setError("Python-сервис расчёта недоступен. Запустите pnpm backend.");
        return;
      }
      if (apiConnected) {
        const selectedMaterial = materialRows.find((item) => item.name === material);
        if (!selectedMaterial?.apiId) {
          setError("Выбранный материал не найден в базе данных.");
          return;
        }
        try {
          const result = await createProductionOrder({
            model_name: modelName.trim(),
            quantity,
            estimated_duration_minutes: durationMinutes,
            priority,
            materials: [{
              material_id: selectedMaterial.apiId,
              required_quantity: materialRequired,
              unit: selectedMaterial.unit,
            }],
          });
          closeModal();
          setModelName("");
          setMaterial(materialRows[0]?.name ?? materials[0].name);
          onAction(result.message);
          try {
            await onReloadData();
          } catch (refreshError) {
            onAction(`Заказ ${result.order_number} сохранён, но список не обновился: ${refreshError instanceof Error ? refreshError.message : "ошибка API"}`);
          }
          return;
        } catch (requestError) {
          setError(requestError instanceof Error ? requestError.message : "Не удалось создать заказ через API.");
          return;
        }
      }
    }
    const idNumber = Math.max(...rows.map((row) => Number(row.id.replace(/\D/g, "")) || 2480)) + 1;
    const newOrder: typeof orders[number] = {
      id: `CR-${idNumber}`,
      model: modelName.trim(),
      quantity,
      material,
      printer: printer === "Автоматически" ? "—" : printer,
      duration,
      materialRequired,
      priority,
      status: "Ожидает",
      completedAt: null,
      dueAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      customer: "Новый заказчик",
      acceptedAt: new Date().toISOString(),
      comment: note.trim() || "Комментарий не указан",
      layerHeight,
      infill,
      supports,
    };

    if (editingId) {
      if (existingOrder?.materialReservation) {
        const reservation = existingOrder.materialReservation;
        setMaterialRows((current) => current.map((item) => {
          const itemName = item.name.trim().toLocaleLowerCase("ru-RU");
          const previousAmount = itemName === reservation.material.trim().toLocaleLowerCase("ru-RU") ? reservation.amount : 0;
          const nextAmount = itemName === newOrder.material.trim().toLocaleLowerCase("ru-RU") ? newOrder.materialRequired : 0;
          const delta = nextAmount - previousAmount;
          return delta === 0 ? item : { ...item, reserved: Math.max(0, item.reserved + delta) };
        }));
      }
      setRows((current) => current.map((row) => row.id === editingId ? {
        ...row,
        model: newOrder.model,
        quantity: newOrder.quantity,
        material: newOrder.material,
        printer: newOrder.printer,
        duration: newOrder.duration,
        materialRequired: newOrder.materialRequired,
        materialReservation: existingOrder?.materialReservation
          ? { material: newOrder.material, amount: newOrder.materialRequired }
          : undefined,
        priority: newOrder.priority,
      } : row));
      if (existingOrder && ["В работе", "На паузе", "Заблокирован"].includes(existingOrder.status)) {
        setPrinterRows((current) => current.map((item) => item.orderId === existingOrder.id
          ? { ...item, task: newOrder.model }
          : item));
      }
      onAction(`Заказ ${editingId} изменён`);
      void onLog({kind:"production",category:"order",title:`Заказ ${editingId} изменён`,description:`Модель: ${newOrder.model}; экземпляры: ${newOrder.quantity}; материал: ${newOrder.material}; принтер: ${newOrder.printer}`,actor:"Локальный пользователь",target:editingId,severity:"info"});
    } else {
      setRows((current) => [newOrder, ...current]);
      onAction(`Заказ ${newOrder.id} создан и отправлен в очередь`);
      void onLog({kind:"production",category:"order",title:`Заказ ${newOrder.id} создан`,description:`Модель: ${newOrder.model}; материал: ${newOrder.material}; приоритет: ${newOrder.priority}`,actor:"Локальный пользователь",target:newOrder.id,severity:"success"});
    }

    setFilter("Все");
    setModelName("");
    setFileName("");
    setFileSize("");
    setFileBytes(0);
    setQuantity(1);
    setMaterial(materials[0].name);
    setMaterialRequired(0);
    setPrinter("Автоматически");
    setPriority("Обычный");
    setLayerHeight("0.20 мм");
    setInfill(20);
    setSupports(true);
    setNote("");
    closeModal();
  };

  return <div>
    <div className="page-actions">
      <div className="order-list-tools">
        <div className="filter-pills">{orderFilters.map(({ label, count }) => <button key={label} className={filter === label ? "active" : ""} onClick={() => setFilter(label)}>{label} <b>{count}</b></button>)}</div>
        <div className="table-tools"><SearchField value={query} onChange={(value) => { setQuery(value); setFocusOrderId(null); }} placeholder="Поиск заказа..." ariaLabel="Поиск по заказам"/></div>
      </div>
      <button className="primary-button" onClick={() => setModalOpen(true)}><Icon name="plus"/>Создать заказ</button>
    </div>
    <Card className="table-card"><OrderTable rows={filtered} sourceRows={rows} onAction={onAction} onUpdate={setRows} onEdit={openEdit} onLog={onLog} printerRows={printerRows} setPrinterRows={setPrinterRows} materialRows={materialRows} setMaterialRows={setMaterialRows} onOpenPrinter={onOpenPrinter} focusOrderId={focusOrderId} apiConnected={apiConnected} onApiTransition={onApiTransition} onApiConfirmOrder={onApiConfirmOrder}/>{filtered.length === 0 && <div className="empty-state">Заказы не найдены по выбранным условиям</div>}</Card>

    {modalOpen && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeModal(); }}>
      <section className="order-modal" role="dialog" aria-modal="true" aria-labelledby="order-modal-title">
        <div className="modal-head">
          <div><span className="eyebrow">{editingId ? "РЕДАКТИРОВАНИЕ ЗАКАЗА" : "НОВЫЙ ПРОИЗВОДСТВЕННЫЙ ЗАКАЗ"}</span><h2 id="order-modal-title">{editingId ? `Изменить ${editingId}` : "Создать заказ на печать"}</h2></div>
          <button type="button" className="icon-button" onClick={closeModal} aria-label="Закрыть">×</button>
        </div>

        <form className="order-form" onSubmit={submitOrder}>
          <div className="order-form-main">
            <section className="form-section">
              <h3>Модель</h3>
              <label className="file-drop">
                <input type="file" onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) {
                    setFileName(file.name);
                    setFileBytes(file.size);
                    setFileSize(file.size < 1024 ? `${file.size} Б` : file.size < 1048576 ? `${Math.max(1, Math.round(file.size / 1024))} КБ` : `${(file.size / 1048576).toFixed(1)} МБ`);
                    if (!modelName) setModelName(file.name.replace(/\.[^.]+$/, ""));
                  }
                }}/>
                <span className="file-drop-icon"><Icon name="box" size={23}/></span>
                <div><b>{fileName || "Загрузить файл"}</b><small>{fileName ? `${fileSize} · Файл готов к добавлению в заказ` : "Любой формат файла"}</small></div>
                <button type="button" className="secondary-button">Выбрать файл</button>
              </label>
              <div className="order-form-grid">
                <label>Название модели<input value={modelName} onChange={(event) => setModelName(event.target.value)} placeholder="Например: Корпус датчика v5" autoFocus/></label>
                <label>Количество экземпляров<input type="number" min="1" max="100" step="1" value={quantity} onChange={(event) => setQuantity(Math.max(1, Math.min(100, Math.floor(Number(event.target.value) || 1))))}/></label>
              </div>
            </section>

            <section className="form-section">
              <h3>Параметры печати</h3>
              <div className="order-form-grid three-columns">
                <label>Материал<select value={material} onChange={(event) => { setMaterial(event.target.value); setMaterialRequired(0); }}>{materialRows.map((item) => <option key={item.name} value={item.name}>{item.name} · {formatMaterialAmount(getAvailableStock(item), item.unit)} доступно</option>)}</select></label>
                <label>{apiConnected ? "Принтер (назначение пока не подключено)" : printerAssignmentLocked ? "Принтер (закреплён)" : "Принтер"}<select value={printer} disabled={apiConnected || printerAssignmentLocked} onChange={(event) => setPrinter(event.target.value)}><option value="Автоматически">Автоматически</option>{!apiConnected && printerRows.filter((item) => item.status !== "Нет материала" || item.name === printer).map((item) => <option key={item.name} value={item.name}>{item.name} · {item.model}{item.status === "Нет материала" ? " · нет материала" : ""}</option>)}</select>{printerAssignmentLocked && <small className="printer-lock-hint">Чтобы сменить принтер, сначала верните заказ в очередь.</small>}</label>
                <label>Приоритет<select value={priority} onChange={(event) => setPriority(event.target.value)}><option>Низкий</option><option>Обычный</option><option>Высокий</option><option>Срочный</option></select></label>
                <label>Материал до завершения, {materialRows.find((item) => item.name === material)?.unit === "l" ? "л" : "кг"}<input type="number" min="0.1" step="0.01" value={materialRequired || ""} onChange={(event) => setMaterialRequired(Number(event.target.value) || 0)} placeholder="Укажите расход"/></label>
                <label>Высота слоя<select value={layerHeight} onChange={(event) => setLayerHeight(event.target.value)}><option>0.12 мм</option><option>0.16 мм</option><option>0.20 мм</option><option>0.28 мм</option></select></label>
                <label>Заполнение <span className="range-value">{infill}%</span><input className="range-input" type="range" min="5" max="100" step="5" value={infill} onChange={(event) => setInfill(Number(event.target.value))}/></label>
                <label className="toggle-label"><span>Поддержки</span><span className="toggle-row compact"><input type="checkbox" checked={supports} onChange={(event) => setSupports(event.target.checked)}/><i/></span></label>
              </div>
              <label>Комментарий к заказу<textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="Особенности, постобработка или детали установки" rows={3}/></label>
            </section>
          </div>

          <aside className="order-summary">
            <span className="eyebrow">ПРЕДВАРИТЕЛЬНО</span>
            <h3>Резюме заказа</h3>
            <dl>
              <div><dt>Модель</dt><dd>{modelName || "Не указана"}</dd></div>
              <div><dt>Экземпляры</dt><dd>{quantity} шт.</dd></div>
              <div><dt>Материал</dt><dd>{material}</dd></div>
              <div><dt>До завершения</dt><dd>{materialRequired > 0 ? formatMaterialAmount(materialRequired, materialRows.find((item) => item.name === material)?.unit ?? "kg") : "Укажите расход"}</dd></div>
              <div><dt>Слой</dt><dd>{layerHeight}</dd></div>
              <div><dt>Заполнение</dt><dd>{infill}%</dd></div>
              <div><dt>Поддержки</dt><dd>{supports ? "Да" : "Нет"}</dd></div>
              <div><dt>Принтер</dt><dd>{printer}</dd></div>
            </dl>
            <div className="estimate"><span>Расчётное время</span><b>{estimateLoading ? "Расчёт..." : estimateError ? "Недоступно" : `${estimate.hours} ч ${estimate.minutes} м`}</b></div>
            {estimateError && <p className="form-error" role="alert">{estimateError}</p>}
            {error && <p className="form-error">{error}</p>}
            <button type="submit" className="primary-button modal-submit"><Icon name="check"/>{editingId ? "Сохранить изменения" : "Создать заказ"}</button>
            <button type="button" className="secondary-button modal-cancel" onClick={closeModal}>Отмена</button>
          </aside>
        </form>
      </section>
    </div>}
  </div>;
}

type ActionItem = { label: string; tone?: "danger" | "normal"; disabled?: boolean; action: () => void };

function ActionMenu({ open, items, onToggle }: { open: boolean; items: ActionItem[]; onToggle: () => void }) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [position,setPosition]=useState({top:0,left:0});

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !wrapRef.current?.contains(target)) onToggle();
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open, onToggle]);

  return <div ref={wrapRef} className="action-menu-wrap">
    <button type="button" className="icon-button action-menu-button" onClick={(event) => {
      const rect=(event.currentTarget as HTMLButtonElement).getBoundingClientRect();
      const menuWidth = Math.min(256, window.innerWidth - 16);
      const menuHeight = Math.min(items.length * 56 + 12, window.innerHeight - 16);
      const openUp = rect.bottom + menuHeight + 12 > window.innerHeight;
      const top = openUp
        ? Math.max(8, rect.top - menuHeight - 6)
        : Math.min(window.innerHeight - menuHeight - 8, rect.bottom + 6);
      const left = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
      setPosition({ top, left });
      onToggle();
    }} aria-label="Действия" aria-expanded={open}><Icon name="more"/></button>
    {open && <div ref={(node) => { menuRef.current = node; }} className="action-menu action-menu-fixed" style={{top:position.top,left:position.left}}>
      {items.map((item) => <button type="button" className={item.tone === "danger" ? "danger" : ""} key={item.label} disabled={item.disabled} onClick={(event) => { event.stopPropagation(); item.action(); }}>{item.label}</button>)}
    </div>}
  </div>;
}

function ProductionActivityChart({ points }: { points: { label: string; date: string; hours: number }[] }) {
  const [selected, setSelected] = useState(points.length - 1);
  const maximum = Math.max(...points.map((point) => point.hours), 1);
  const chartMaximum = Math.ceil(maximum / 5) * 5;
  const W = 1200, H = 300, L = 62, R = 8, T = 12, B = 10;
  const base = H - B;
  const step = (W - L - R) / points.length;
  const gap = Math.min(18, step * .28);
  const barW = Math.max(5, step - gap);
  const chartPoints = points.map((point, i) => {
    const x = L + i * step + gap / 2;
    const y = base - point.hours / chartMaximum * (H - T - B);
    return { ...point, x, y, w: barW, h: base - y };
  });
  const visibleIndexes = points.length <= 7
    ? points.map((_, index) => index)
    : Array.from(new Set([0, Math.floor((points.length - 1) * .25), Math.floor((points.length - 1) * .5), Math.floor((points.length - 1) * .75), points.length - 1]));

  return <div className="production-funnel-widget">
    <div className="production-funnel-metrics" style={{ gridTemplateColumns: `repeat(${visibleIndexes.length}, minmax(0, 1fr))` }}>
      {visibleIndexes.map((index) => <button type="button" className={`production-funnel-metric ${selected === index ? "active" : ""}`} key={points[index].date} onClick={() => setSelected(index)}>
        <span>{points[index].label}</span><strong>{points[index].hours.toFixed(1)} ч</strong><small>{index === 0 ? "Начало периода" : `${points[index].hours >= points[index - 1].hours ? "+" : ""}${(points[index].hours - points[index - 1].hours).toFixed(1)} ч`}</small>
      </button>)}
    </div>
    <div className="production-funnel-chart">
      <div className="production-funnel-ylabels">{[chartMaximum, chartMaximum * .75, chartMaximum * .5, chartMaximum * .25].map(value => <span key={value}>{value.toFixed(0)} ч</span>)}</div>
      <div className="production-funnel-plot">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Производственная активность: ${points.length} точек периода`}>
          <defs>
            <linearGradient id="productionBarBase" x1="0" y1="0" x2="0" y2="1"><stop className="production-bar-base-0" offset="0" stopColor="#155bdc"/><stop className="production-bar-base-1" offset=".46" stopColor="#3989ed"/><stop className="production-bar-base-2" offset="1" stopColor="#b7d8f7"/></linearGradient>
            <linearGradient id="productionBarSelected" x1="0" y1="0" x2="1" y2="0"><stop className="production-bar-selected-0" offset="0" stopColor="#0878f5"/><stop className="production-bar-selected-1" offset=".48" stopColor="#145be9"/><stop className="production-bar-selected-2" offset="1" stopColor="#2523bd"/></linearGradient>
            <linearGradient id="productionConnector" x1="0" y1="0" x2="1" y2="0"><stop className="production-connector-0" offset="0" stopColor="#7fb4ef" stopOpacity=".96"/><stop className="production-connector-1" offset=".52" stopColor="#c5def8" stopOpacity=".94"/><stop className="production-connector-2" offset="1" stopColor="#8dbcf0" stopOpacity=".92"/></linearGradient>
            <pattern id="productionHatch" width="11" height="11" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><path className="production-hatch-line" d="M0 0V11" stroke="#eaf4ff" strokeWidth="3.1" opacity=".92"/></pattern>
            <filter id="productionPaperGrain" x="-8%" y="-8%" width="116%" height="116%" colorInterpolationFilters="sRGB"><feTurbulence type="fractalNoise" baseFrequency=".018 .07" numOctaves="3" seed="27" result="grain"/><feColorMatrix in="grain" type="saturate" values="0" result="monoGrain"/><feComponentTransfer in="monoGrain" result="softGrain"><feFuncA type="table" tableValues="0 .16"/></feComponentTransfer><feDisplacementMap in="SourceGraphic" in2="grain" scale="1.2" xChannelSelector="R" yChannelSelector="G" result="painted"/><feBlend in="painted" in2="softGrain" mode="soft-light" result="textured"/><feComposite in="textured" in2="SourceGraphic" operator="in"/></filter>
          </defs>
          {[.25,.5,.75,1].map(value => { const y = base - value * (H - T - B); return <line key={value} x1={L} y1={y} x2={chartPoints[chartPoints.length - 1].x + chartPoints[chartPoints.length - 1].w} y2={y} stroke="rgba(232,235,239,.72)" strokeWidth="1"/>; })}
          {chartPoints.map((point, i) => { const x = point.x + point.w / 2; return <line key={`vertical-${i}`} className="production-funnel-gridline" x1={x} y1={T} x2={x} y2={base} />; })}
          {chartPoints.slice(0, -1).map((point, i) => { const next = chartPoints[i + 1]; const x1 = point.x + point.w, x2 = next.x; return <path key={`connector-${i}`} d={`M${x1},${point.y} L${x2},${next.y} L${x2},${base} L${x1},${base} Z`} fill="url(#productionConnector)" filter="url(#productionPaperGrain)"/>; })}
          {chartPoints.map((point, i) => { const active = i === selected; const d = `M${point.x},${point.y} H${point.x + point.w} V${base} H${point.x} Z`; const capY = Math.max(2, point.y - 15), capX = point.x + point.w * .42, capW = point.w * .16; return <g key={i} onMouseEnter={() => setSelected(i)} onClick={() => setSelected(i)} className="production-funnel-bar"><path d={d} fill={active ? "url(#productionBarSelected)" : "url(#productionBarBase)"} filter="url(#productionPaperGrain)"/>{!active && <path d={d} fill="url(#productionHatch)" filter="url(#productionPaperGrain)"/>}<rect x={capX} y={capY} width={capW} height="6" rx="3" fill="#8ebaf1" opacity=".94"/><rect x={capX} y={capY} width={capW} height="2" rx="1" fill="#e5f1ff" opacity=".96"/></g>; })}
        </svg>
        <div className="production-funnel-xlabels" style={{ gridTemplateColumns: `repeat(${visibleIndexes.length}, 1fr)` }}>{visibleIndexes.map(index => <span key={points[index].date}>{points[index].label}</span>)}</div>
        <div className="production-funnel-tooltip" style={{ left: `${Math.max(22, Math.min(70, (chartPoints[selected].x + chartPoints[selected].w / 2) / W * 100))}%`, top: "4px" }}><strong>{chartPoints[selected].hours.toFixed(1)} ч</strong><span>|</span>{chartPoints[selected].label}</div>
      </div>
    </div>
  </div>;
}

function emptyAnalyticsSnapshot(period: ReportingPeriod): AnalyticsSnapshot {
  const end = new Date();
  const start = new Date(end.getTime() - (Number(period) - 1) * 24 * 60 * 60 * 1000);
  return {
    periodDays: Number(period),
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    printingHours: 0,
    previousPrintingHours: null,
    activity: [],
    printerStateMinutes: { printing: 0, idle: 0, maintenance: 0, offline: 0 },
    materialConsumption: [],
    quality: { successfulOrders: 0, failedOrders: 0, rejectedPrints: 0, onTimeOrders: 0 },
  };
}

function AnalyticsPage({ showSampleData }: { showSampleData: boolean }) {
  const [period, setPeriod] = useState<ReportingPeriod>("30");
  const snapshot = showSampleData ? analyticsByPeriod[period] : emptyAnalyticsSnapshot(period);
  const stateShares = getPrinterStateShares(snapshot);
  const printingShare = stateShares.find((item) => item.key === "printing")?.value ?? 0;
  const idleShare = stateShares.find((item) => item.key === "idle")?.value ?? 0;
  const maintenanceShare = stateShares.find((item) => item.key === "maintenance")?.value ?? 0;
  const offlineShare = stateShares.find((item) => item.key === "offline")?.value ?? 0;
  const consumption = aggregateConsumption(snapshot.materialConsumption);
  const completedOrders = snapshot.quality.successfulOrders + snapshot.quality.failedOrders;
  const successRate = completedOrders ? snapshot.quality.successfulOrders / completedOrders * 100 : 0;
  const onTimeRate = completedOrders ? snapshot.quality.onTimeOrders / completedOrders * 100 : 0;
  const change = snapshot.previousPrintingHours === null
    ? null
    : (snapshot.printingHours - snapshot.previousPrintingHours) / snapshot.previousPrintingHours * 100;
  const periodRange = `${new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short" }).format(new Date(snapshot.startDate))} — ${new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", year: "numeric" }).format(new Date(snapshot.endDate))}`;

  return <div className="analytics-grid">
    <div className="analytics-period-toolbar">
      <div><b>Отчётный период</b><span>{periodRange}</span></div>
      <div className="period-pills" role="group" aria-label="Отчётный период">
        {(["7", "30", "90"] as ReportingPeriod[]).map((value) => <button type="button" key={value} className={period === value ? "active" : ""} onClick={() => setPeriod(value)}>Последние {value} дней</button>)}
      </div>
    </div>
    <Card className="analytics-main"><SectionHead title="Производственная активность" subtitle={`${periodRange} · ${snapshot.activity.length} ${period === "90" ? "интервалов по 6 дней" : "дней"}`} action="Экспорт" onAction={() => window.print()}/><div className="big-number"><b>{snapshot.printingHours.toFixed(1)}</b><span>часов печати</span>{change !== null && <Badge tone={change >= 0 ? "green" : "red"}>{change >= 0 ? "+" : ""}{change.toFixed(1)}% к предыдущему периоду</Badge>}</div>{snapshot.activity.length ? <ProductionActivityChart key={period} points={snapshot.activity}/> : <div className="analytics-empty">Нет данных за выбранный период</div>}</Card>
    <Card><SectionHead title="Загрузка парка" subtitle={`Фактические состояния за ${period} дней`}/>{showSampleData ? <><div className="donut" role="img" aria-label={`Печать ${printingShare}%, ожидание ${idleShare}%, обслуживание ${maintenanceShare}%, офлайн ${offlineShare}%`} style={{"--printing":`${printingShare}%`, "--idle":`${printingShare + idleShare}%`, "--maintenance":`${printingShare + idleShare + maintenanceShare}%`} as React.CSSProperties}><div><b>{printingShare}%</b><span>фактическая загрузка</span></div></div><div className="util-list">{stateShares.map((item) => <span key={item.key}><i className={`dot ${item.key}-dot`}/>{item.label} <b>{item.value}%</b></span>)}</div><p className="chart-note">Проценты рассчитаны по сумме зафиксированных состояний и в сумме дают 100%.</p></> : <div className="analytics-empty">Нет данных за выбранный период</div>}</Card>
    <Card><SectionHead title="Расход по материалам" subtitle="Агрегировано по типу · единицы не смешиваются"/>{consumption.length === 0 ? <div className="analytics-empty">Нет данных за выбранный период</div> : <div className="horizontal-bars">{(["kg", "l"] as const).map((unit) => {
      const rows = consumption.filter((item) => item.unit === unit);
      if (!rows.length) return null;
      const maximum = Math.max(...rows.map((item) => item.amount), 1);
      return <div className="material-unit-group" key={unit}><h4>{unit === "kg" ? "По весу · кг" : "По объёму · л"}</h4>{rows.map((item) => <div key={item.type}><span><b>{item.type}</b><small>{item.amount.toFixed(1)} {unit}</small></span><Progress value={item.amount / maximum * 100}/></div>)}</div>;
    })}</div>}</Card>
    <Card><SectionHead title="Качество производства" subtitle="Только завершённые исходы заказов"/><div className="quality"><div><b>{successRate.toFixed(1)}%</b><span>Успешных заказов</span></div><div><b>{snapshot.quality.failedOrders}</b><span>Неуспешных заказов</span></div><div><b>{snapshot.quality.rejectedPrints}</b><span>Отклонённых печатей</span></div><div><b>{onTimeRate.toFixed(1)}%</b><span>Завершено в срок</span></div></div><p className="chart-note">Успешность = успешные заказы / (успешные + неуспешные заказы). Незавершённые заказы не входят в знаменатель.</p></Card>
  </div>;
}

function SettingsPage({
  onSave,
  apiConnected,
  simulationSpeed,
  onSpeedChange,
  resetEnabled,
  onReset,
}: {
  onSave: () => void;
  apiConnected: boolean;
  simulationSpeed: number;
  onSpeedChange: (speed: number) => Promise<void>;
  resetEnabled: boolean;
  onReset: (mode: WorkshopResetMode, pin: string) => Promise<void>;
}) {
  const notifications = ["Низкий остаток материала", "Ошибка или остановка принтера", "Заказ завершён", "Требуется обслуживание"];
  const [savingSpeed, setSavingSpeed] = useState(false);
  const [speedError, setSpeedError] = useState("");
  const [resetMode, setResetMode] = useState<WorkshopResetMode | null>(null);
  const [pin, setPin] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [resetError, setResetError] = useState("");
  const [resetting, setResetting] = useState(false);
  const confirmationPhrase = resetMode === "clear" ? "ОЧИСТИТЬ" : "ПО УМОЛЧАНИЮ";

  const handleSpeedChange = async (event: React.ChangeEvent<HTMLSelectElement>) => {
    const speed = Number(event.currentTarget.value);
    setSavingSpeed(true);
    setSpeedError("");
    try {
      await onSpeedChange(speed);
    } catch (error) {
      setSpeedError(error instanceof Error ? error.message : "Не удалось изменить скорость.");
    } finally {
      setSavingSpeed(false);
    }
  };

  const closeReset = () => {
    if (resetting) return;
    setResetMode(null);
    setPin("");
    setConfirmation("");
    setResetError("");
  };

  const submitReset = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!resetMode || confirmation !== confirmationPhrase || pin.length < 8) return;
    setResetting(true);
    setResetError("");
    try {
      await onReset(resetMode, pin);
      setResetMode(null);
      setPin("");
      setConfirmation("");
    } catch (error) {
      setResetError(error instanceof Error ? error.message : "Не удалось выполнить сброс.");
    } finally {
      setResetting(false);
    }
  };

  useEffect(() => {
    if (!resetMode) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || resetting) return;
      setResetMode(null);
      setPin("");
      setConfirmation("");
      setResetError("");
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [resetMode, resetting]);

  return <>
    <div className="settings-grid">
      <Card>
        <SectionHead title="Рабочее пространство" subtitle="Основные настройки компании"/>
        <div className="form-grid">
          <label>Название компании<input defaultValue="CURRICULLA"/></label>
          <label>Часовой пояс<select defaultValue="moscow"><option value="moscow">Москва (UTC+3)</option><option value="spb">Санкт-Петербург (UTC+3)</option></select></label>
          <label>Единица веса<select defaultValue="kg"><option value="kg">Килограммы (кг)</option><option value="g">Граммы (г)</option></select></label>
          <label>Валюта<select defaultValue="rub"><option value="rub">Российский рубль (₽)</option><option value="usd">Доллар США ($)</option></select></label>
        </div>
        <button className="primary-button" onClick={onSave}>Сохранить изменения</button>
      </Card>
      <Card>
        <SectionHead title="Уведомления" subtitle="Выберите важные для вас события"/>
        {notifications.map((item, index) => <label className="toggle-row" key={item}>
          <span><b>{item}</b><small>{index === 0 ? "Когда остаток ниже установленного минимума" : "Уведомление в центре событий и по почте"}</small></span>
          <input type="checkbox" defaultChecked={index < 3}/><i/>
        </label>)}
      </Card>
      <Card>
        <SectionHead title="Время производства" subtitle="Ускоряет печать, прогресс и расход материала"/>
        <div className="form-grid">
          <label>Скорость симуляции
            <select
              value={simulationSpeed}
              disabled={!apiConnected || savingSpeed}
              onChange={(event) => void handleSpeedChange(event)}
            >
              {[1, 2, 5, 10, 25, 50, 60, 100, 120, 150, 180, 200].map((speed) => (
                <option key={speed} value={speed}>{speed}×</option>
              ))}
            </select>
          </label>
          <p className="simulation-speed-hint">
            1× — обычное время. Ускорение применяется сразу ко всем активным печатям и сохраняется в базе.
          </p>
        </div>
        {!apiConnected && <p className="data-reset-notice">Подключи backend, чтобы изменить скорость симуляции.</p>}
        {speedError && <p className="form-error" role="alert">{speedError}</p>}
        {savingSpeed && <p className="chart-note" role="status">Сохраняю скорость…</p>}
      </Card>
      <Card className="data-reset-card">
        <SectionHead title="Данные мастерской" subtitle="Очистить текущие данные или восстановить демонстрационный набор"/>
        <p>Операции заменяют данные в базе, очередь закупок и журнал событий. Отменить сброс нельзя.</p>
        {(!apiConnected || !resetEnabled) && <div className="data-reset-notice" role="status">
          {!apiConnected
            ? "Для управления данными сначала подключи backend."
            : "Сброс отключён. Настрой CURICULLA_ADMIN_RESET_TOKEN (не менее 8 символов) и перезапусти backend."}
        </div>}
        <div className="data-reset-actions">
          <button type="button" className="danger-button" disabled={!apiConnected || !resetEnabled} onClick={() => setResetMode("clear")}>Удалить все данные</button>
          <button type="button" className="primary-button" disabled={!apiConnected || !resetEnabled} onClick={() => setResetMode("default")}>Загрузить по умолчанию</button>
        </div>
      </Card>
    </div>
    {resetMode && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) closeReset();
    }}>
      <section className="order-modal data-reset-modal" role="dialog" aria-modal="true" aria-labelledby="data-reset-title">
        <div className="modal-head">
          <div>
            <span className="eyebrow">НЕОБРАТИМОЕ ДЕЙСТВИЕ</span>
            <h2 id="data-reset-title">{resetMode === "clear" ? "Удалить все данные?" : "Загрузить набор по умолчанию?"}</h2>
          </div>
          <button type="button" className="icon-button" disabled={resetting} onClick={closeReset} aria-label="Закрыть">×</button>
        </div>
        <form className="data-reset-form" onSubmit={(event) => void submitReset(event)}>
          <p>{resetMode === "clear"
            ? "Будут удалены материалы и партии, поставки, заказы, принтеры, очередь закупок, уведомления и весь журнал. Вместимость склада останется настроенной."
            : "Текущие данные будут удалены. Создадутся один свободный принтер, три материала со случайным заполнением склада 65–85%, один заказ в очереди и демонстрационная история для графиков."}</p>
          <label>PIN сброса<input type="password" autoComplete="current-password" minLength={8} value={pin} onChange={(event) => setPin(event.target.value)} required/></label>
          <label>Для подтверждения введи <b>{confirmationPhrase}</b><input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" required/></label>
          {resetError && <p className="form-error" role="alert">{resetError}</p>}
          <div className="data-reset-actions">
            <button type="button" className="secondary-button" disabled={resetting} onClick={closeReset}>Отмена</button>
            <button type="submit" className={resetMode === "clear" ? "danger-button" : "primary-button"} disabled={resetting || pin.length < 8 || confirmation !== confirmationPhrase}>
              {resetting ? "Выполняется..." : resetMode === "clear" ? "Удалить всё" : "Заменить демо-набором"}
            </button>
          </div>
        </form>
      </section>
    </div>}
  </>;
}

function QrCodeLookup({ printerRows, onOpenPrinter }: {
  printerRows: Printer[];
  onOpenPrinter: (name: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [uploadStatus, setUploadStatus] = useState("");
  const [imageName, setImageName] = useState("");
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeModal = useCallback(() => {
    setOpen(false);
    setImageName("");
    setImagePreview(null);
    setUploadStatus("");
    triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!imagePreview) return;
    return () => URL.revokeObjectURL(imagePreview);
  }, [imagePreview]);

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeModal();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [open, closeModal]);

  const readQrImage = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    if (file.type && !file.type.startsWith("image/")) {
      setError("Выберите изображение с QR-кодом.");
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      setError("Размер изображения не должен превышать 15 МБ.");
      return;
    }

    setError("");
    setUploadStatus("Распознаю QR-код…");
    setImageName(file.name);
    setImagePreview(URL.createObjectURL(file));
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) {
        setUploadStatus("");
        setError("Не удалось обработать изображение. Попробуйте ввести код вручную.");
        return;
      }
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(data, width, height, { inversionAttempts: "attemptBoth" });
      if (!result) {
        setUploadStatus("");
        setError("QR-код на изображении не найден. Попробуйте другое фото или введите код вручную.");
        return;
      }
      setCode(result.data);
      setUploadStatus("QR-код считан. Нажмите «Открыть принтер».");
    } catch (decodeError) {
      console.error("Не удалось распознать QR-код на изображении:", decodeError);
      setUploadStatus("");
      setError("Не удалось прочитать изображение. Попробуйте PNG, JPG или WebP.");
    } finally {
      bitmap?.close();
    }
  };

  const submitCode = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const enteredCode = code.trim();
    if (!enteredCode) {
      setError("Введите код принтера или считайте его сканером.");
      return;
    }
    const tokens = new Set([
      enteredCode,
      ...enteredCode.split(/[/?#\s]+/).filter(Boolean),
      ...(enteredCode.match(/\bPR-\d+\b/gi) ?? []),
    ].map((token) => token.toLowerCase()));
    const printer = printerRows.find((row) => tokens.has(row.name.toLowerCase()));
    if (!printer) {
      setError("Принтер не найден. Проверьте код или введите ID, например PR-01.");
      return;
    }
    onOpenPrinter(printer.name);
    setCode("");
    setError("");
    closeModal();
  };

  return <>
    <button ref={triggerRef} type="button" className="icon-button qr-scan-button" aria-label="Сканировать QR-код" title="Найти принтер по QR-коду" onClick={() => { setCode(""); setError(""); setImageName(""); setImagePreview(null); setUploadStatus(""); setOpen(true); }}><Icon name="qr"/></button>
    {open && createPortal(
      <div className="modal-backdrop qr-modal-backdrop" role="presentation" onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeModal();
      }}>
        <section className="qr-modal" role="dialog" aria-modal="true" aria-labelledby="qr-modal-title">
          <div className="qr-modal-head">
            <div className="qr-modal-icon"><Icon name="qr" size={22}/></div>
            <div className="qr-modal-copy">
              <span className="eyebrow">СКАНЕР ОБОРУДОВАНИЯ</span>
              <h2 id="qr-modal-title">Найти принтер</h2>
              <p>Введите QR-код вручную или считайте его сканером, подключённым как клавиатура.</p>
            </div>
            <button type="button" className="icon-button qr-modal-close" onClick={closeModal} aria-label="Закрыть">×</button>
          </div>
          <div className="qr-modal-body">
            <label className="qr-upload-panel">
              <input className="qr-upload-input" type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => void readQrImage(event)}/>
              {imagePreview
                ? <div className="qr-upload-preview"><img src={imagePreview} alt={`Загруженное изображение: ${imageName}`}/><span>{imageName}</span></div>
                : <div className="qr-upload-placeholder">
                  <span className="qr-upload-icon"><Icon name="qr" size={25}/></span>
                  <b>Загрузите фото с QR-кодом</b>
                  <span>PNG, JPG или WebP · до 15 МБ</span>
                  <span className="qr-upload-action">Выбрать изображение</span>
                </div>}
            </label>
            <form className="qr-lookup-form" onSubmit={submitCode}>
              <label>
                <span>Или введите код вручную</span>
                <input autoFocus value={code} onChange={(event) => { setCode(event.target.value); setError(""); setUploadStatus(""); }} placeholder="Например, PR-01" autoComplete="off"/>
              </label>
              <p className="qr-modal-hint">Можно вставить ID или ссылку, в которой указан ID принтера.</p>
              {uploadStatus && <p className="qr-modal-success" role="status">{uploadStatus}</p>}
              {error && <p className="qr-modal-error" role="alert">{error}</p>}
              <div className="qr-modal-actions">
                <button type="button" className="secondary-button" onClick={closeModal}>Отмена</button>
                <button type="submit" className="primary-button">Открыть принтер</button>
              </div>
            </form>
          </div>
        </section>
      </div>,
      triggerRef.current?.closest(".app") ?? document.body,
    )}
  </>;
}

const CURRENT_PAGE_KEY = "curiculla.currentPage";
const CURRENT_PRINTER_KEY = "curiculla.currentPrinter";
const CURRENT_CATALOG_MODEL_KEY = "curiculla.currentCatalogModel";
const APP_PAGES = new Set([
  "Главная",
  "Заказы",
  "Принтеры",
  "Управление принтером",
  "Каталог принтеров",
  "Карточка модели",
  "Новая модель",
  "Материалы",
  "Учёт",
  "Аналитика",
  "Настройки",
]);

function readSessionValue(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(key);
  } catch (error) {
    console.error(`Не удалось прочитать состояние страницы (${key}):`, error);
    return null;
  }
}

function writeSessionValue(key: string, value: string | null) {
  if (typeof window === "undefined") return;
  try {
    if (value === null) {
      window.sessionStorage.removeItem(key);
    } else {
      window.sessionStorage.setItem(key, value);
    }
  } catch (error) {
    console.error(`Не удалось сохранить состояние страницы (${key}):`, error);
  }
}

function getInitialPage() {
  const savedPage = readSessionValue(CURRENT_PAGE_KEY);
  if (!savedPage || !APP_PAGES.has(savedPage)) return "Главная";
  if (
    savedPage === "Управление принтером" &&
    !readSessionValue(CURRENT_PRINTER_KEY)
  ) {
    return "Принтеры";
  }
  if (
    savedPage === "Карточка модели" &&
    !printerCatalog.some(
      (item) => item.id === readSessionValue(CURRENT_CATALOG_MODEL_KEY),
    )
  ) {
    return "Каталог принтеров";
  }
  return savedPage;
}

function App() {
  const [page, setPage] = useState(getInitialPage);
  const [theme, setTheme] = useState<"dark"|"light">("dark");
  const [query, setQuery] = useState("");
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchToolsRef = useRef<HTMLDivElement>(null);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const [searchNavigationRequest, setSearchNavigationRequest] = useState<SearchNavigationRequest | null>(null);
  const [toast, setToast] = useState("");
  const [printerRows, setPrinterRows] = useState(printers);
  const [orderRows, setOrderRows] = useState(orders);
  const [dashboardLogs, setDashboardLogs] = useState<ApiLog[]>([]);
  const [materialRows, setMaterialRows] = useState<MaterialInventoryRow[]>(() => materials.map((material) => ({ ...material, autoReorder: false })));
  const [purchaseQueue, setPurchaseQueue] = useState<PurchaseQueueItem[]>([]);
  const [warehouseCapacity, setWarehouseCapacity] = useState<ApiWarehouseCapacity>({
    capacity_kg: "160.000",
    occupied_kg: "0.000",
    free_kg: "160.000",
  });
  const [apiConnected, setApiConnected] = useState(false);
  const [adminResetEnabled, setAdminResetEnabled] = useState(false);
  const [simulationSpeed, setSimulationSpeed] = useState(1);
  const [apiConnectionError, setApiConnectionError] = useState("");
  const [orderEditRequestId, setOrderEditRequestId] = useState<string | null>(null);
  const [customModels, setCustomModels] = useState<PrinterCatalogItem[]>([]);
  const [selectedPrinterName, setSelectedPrinterName] = useState<string | null>(
    () => readSessionValue(CURRENT_PRINTER_KEY),
  );
  const [selectedCatalogModel, setSelectedCatalogModel] = useState<PrinterCatalogItem | null>(
    () => {
      const savedId = readSessionValue(CURRENT_CATALOG_MODEL_KEY);
      return printerCatalog.find((item) => item.id === savedId) ?? null;
    },
  );
  const clearOrderEditRequest = useCallback(() => setOrderEditRequestId(null), []);
  const clearSearchNavigationRequest = useCallback(() => setSearchNavigationRequest(null), []);
  const refreshApiData = useCallback(async () => {
    const data = await loadWorkshopData();
    setMaterialRows(data.materials.map(mapApiMaterial));
    const mappedOrders = data.orders.map(mapApiOrder);
    const mappedPrinters = data.printers.map((printer) => mapApiPrinter(printer, mappedOrders));
    const ordersWithPrinter = mappedOrders.map((order) => {
      const linkedPrinter = mappedPrinters.find((printer) => printer.orderId === order.id);
      return linkedPrinter ? { ...order, printer: linkedPrinter.name } : order;
    });
    setOrderRows(ordersWithPrinter);
    setPrinterRows(mappedPrinters);
    setDashboardLogs(data.logs);
    setPurchaseQueue(data.purchaseQueue.items);
    setWarehouseCapacity(data.purchaseQueue.warehouse);
    setAdminResetEnabled(data.adminResetEnabled);
    setSimulationSpeed(data.simulationState.speed_multiplier);
    setApiConnected(true);
    setApiConnectionError("");
  }, []);
  const applySimulationState = useCallback((state: ApiSimulationState) => {
    setSimulationSpeed(state.speed_multiplier);
    setPurchaseQueue(state.purchase_queue.items);
    setWarehouseCapacity(state.purchase_queue.warehouse);
    const ordersById = new Map(state.orders.map((order) => [order.id, order]));
    const printersById = new Map(state.printers.map((printer) => [printer.id, printer]));
    const materialsById = new Map(state.materials.map((material) => [material.id, material]));
    const orderStatusLabels: Record<ApiSimulationState["orders"][number]["status"], typeof orders[number]["status"]> = {
      pending: "Ожидает",
      blocked: "Заблокирован",
      printing: "В работе",
      paused: "На паузе",
      completed: "Готов",
      failed: "Неуспешно",
      cancelled: "Отменён",
    };
    setOrderRows((current) => current.map((order) => {
      if (!order.apiId) return order;
      const liveOrder = ordersById.get(order.apiId);
      if (!liveOrder) return order;
      const material = liveOrder.materials[0];
      const reserved = Number(material?.reserved_quantity ?? 0);
      const active = liveOrder.status === "printing" || liveOrder.status === "paused";
      const linkedPrinter = liveOrder.printer_id
        ? printersById.get(liveOrder.printer_id)
        : undefined;
      return {
        ...order,
        status: orderStatusLabels[liveOrder.status],
        printer: linkedPrinter?.identifier ?? order.printer,
        duration: active && liveOrder.remaining_seconds !== null
          ? formatPrintDuration(liveOrder.remaining_seconds)
          : liveOrder.estimated_duration_minutes
            ? `${Math.floor(liveOrder.estimated_duration_minutes / 60)}ч ${liveOrder.estimated_duration_minutes % 60}м`
            : "—",
        completedAt: liveOrder.completed_at,
        dueAt: liveOrder.estimated_finish_at ?? "",
        printProgress: liveOrder.progress_percent,
        remainingSeconds: active ? liveOrder.remaining_seconds ?? undefined : undefined,
        materialConsumed: Number(material?.consumed_quantity ?? order.materialConsumed ?? 0),
        materialReserved: reserved,
        materialReservation: reserved > 0
          ? { material: order.material, amount: reserved }
          : undefined,
      };
    }));
    setMaterialRows((current) => current.map((material) => {
      if (!material.apiId) return material;
      const liveMaterial = materialsById.get(material.apiId);
      if (!liveMaterial) return material;
      const stock = Number(liveMaterial.total_stock);
      const availableStock = Number(liveMaterial.available_stock);
      const minimumStock = material.minimumStock ?? 0;
      return {
        ...material,
        stock,
        reserved: Math.max(0, stock - availableStock),
        status: availableStock === 0
          ? "Нет доступного остатка"
          : availableStock < minimumStock
            ? "Ниже минимума"
            : "В наличии",
      };
    }));
    setPrinterRows((current) => current.map((printer) => {
      if (!printer.apiId) return printer;
      const livePrinter = printersById.get(printer.apiId);
      if (!livePrinter) return printer;
      const liveOrder = livePrinter.order_id
        ? ordersById.get(livePrinter.order_id)
        : undefined;
      const statusByApiStatus: Record<ApiPrinter["status"], Printer["status"]> = {
        available: "Свободен",
        printing: "Печатает",
        paused: "На паузе",
        maintenance: "Обслуживание",
        offline: "Офлайн",
        error: "Офлайн",
      };
      const active = liveOrder?.status === "printing" || liveOrder?.status === "paused";
      return {
        ...printer,
        status: statusByApiStatus[livePrinter.status],
        task: liveOrder?.model_name ?? "Готов к заданию",
        orderId: liveOrder?.order_number ?? null,
        speedPercent: livePrinter.speed_percent,
        temp: livePrinter.nozzle_temperature,
        bed: livePrinter.bed_temperature,
        progress: active ? liveOrder.progress_percent : 0,
        finish: active && liveOrder.remaining_seconds !== null
          ? formatPrintDuration(liveOrder.remaining_seconds)
          : "—",
      };
    }));
  }, []);
  useEffect(() => {
    refreshApiData().catch((error: unknown) => {
      setApiConnected(false);
      setApiConnectionError(error instanceof Error ? error.message : "Не удалось подключиться к API.");
    });
  }, [refreshApiData]);
  useEffect(() => {
    if (!apiConnected) return;
    let active = true;
    let requestInFlight = false;
    let hadPollingError = false;
    const pollSimulation = async () => {
      if (requestInFlight) return;
      requestInFlight = true;
      try {
        const state = await getSimulationState();
        if (!active) return;
        applySimulationState(state);
        if (hadPollingError) {
          hadPollingError = false;
          try {
            await refreshApiData();
          } catch (error) {
            if (!active) return;
            setApiConnectionError(
              error instanceof Error ? error.message : "Не удалось обновить данные API.",
            );
          }
        }
      } catch (error) {
        if (!active) return;
        hadPollingError = true;
        setApiConnectionError(
          error instanceof Error ? error.message : "Не удалось обновить симуляцию печати.",
        );
      } finally {
        requestInFlight = false;
      }
    };
    const intervalId = window.setInterval(() => void pollSimulation(), 1000);
    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [apiConnected, applySimulationState, refreshApiData]);
  const handleWorkshopReset = useCallback(async (mode: WorkshopResetMode, pin: string) => {
    const result = await resetWorkshopData({
      mode,
      pin,
      demo_logs: mode === "default" ? buildDemoResetLogs() : [],
    });
    setCustomModels([]);
    setSelectedPrinterName(null);
    setSelectedCatalogModel(null);
    setOrderEditRequestId(null);
    window.dispatchEvent(new Event("curiculla-log-created"));
    try {
      await refreshApiData();
    } catch (error) {
      setApiConnectionError(error instanceof Error ? error.message : "Не удалось обновить данные после сброса.");
      setToast(mode === "clear"
        ? "Данные очищены, но страницу не удалось обновить."
        : "Демо-набор загружен, но страницу не удалось обновить.");
      window.setTimeout(() => setToast(""), 3200);
      return;
    }

    setToast(mode === "clear"
      ? "Все данные и журнал очищены."
      : `Демо-набор загружен: 1 принтер, ${result.material_count} материала, 1 заказ; склад заполнен на ${result.fill_percent}%.`);
    window.setTimeout(() => setToast(""), 3200);
  }, [refreshApiData]);
  const selectedPrinter = printerRows.find((printer) => printer.name === selectedPrinterName) ?? null;
  useEffect(() => {
    writeSessionValue(CURRENT_PAGE_KEY, page);
  }, [page]);
  useEffect(() => {
    writeSessionValue(CURRENT_PRINTER_KEY, selectedPrinterName);
  }, [selectedPrinterName]);
  useEffect(() => {
    writeSessionValue(CURRENT_CATALOG_MODEL_KEY, selectedCatalogModel?.id ?? null);
  }, [selectedCatalogModel]);
  useEffect(() => {
    if (apiConnected && page === "Управление принтером" && !selectedPrinter) {
      setPage("Принтеры");
    }
  }, [apiConnected, page, selectedPrinter]);
  const globalSearchIndex = useMemo<GlobalSearchResult[]>(() => [
    ...orderRows.map((order) => ({
      key: `order-${order.id}`,
      kind: "order" as const,
      title: `${order.id} · ${order.model}`,
      subtitle: `${order.status} · ${order.material} · ${order.printer}`,
      searchableText: `${order.id} ${order.model} ${order.quantity} ${order.material} ${order.printer} ${order.duration} ${order.status} ${order.priority} ${order.customer} ${order.comment} ${printerRows.find((printer) => printer.orderId === order.id)?.manufacturer ?? ""} ${printerRows.find((printer) => printer.orderId === order.id)?.model ?? ""}`,
      targetId: order.id,
    })),
    ...printerRows.map((printer) => {
      const linkedOrder = orderRows.find((order) => order.id === printer.orderId);
      return {
        key: `printer-${printer.name}`,
        kind: "printer" as const,
        title: printer.name,
        subtitle: `${printer.manufacturer} ${printer.model} · ${printer.status} · ${printer.task}`,
        searchableText: `${printer.name} ${printer.manufacturer} ${printer.model} ${printer.status} ${printer.task} ${printer.orderId ?? ""} ${linkedOrder?.model ?? ""} ${linkedOrder?.material ?? ""}`,
        targetId: printer.name,
      };
    }),
    ...materialRows.map((material) => ({
      key: `material-${material.name}`,
      kind: "material" as const,
      title: material.name,
      subtitle: `${material.type} · ${material.colorName} · ${formatMaterialAmount(getAvailableStock(material), material.unit)} доступно`,
      searchableText: `${material.name} ${material.type} ${material.colorName} ${material.status} ${material.unit}`,
      targetId: material.name,
    })),
  ], [orderRows, printerRows, materialRows]);
  const globalSearchResults = useMemo(() => {
    const normalizedQuery = normalizeSearchText(query);
    if (!normalizedQuery) {
      return [
        ...globalSearchIndex.filter((result) => result.kind === "order").slice(0, 2),
        ...globalSearchIndex.filter((result) => result.kind === "printer").slice(0, 2),
        ...globalSearchIndex.filter((result) => result.kind === "material").slice(0, 2),
      ];
    }

    return globalSearchIndex
      .filter((result) => matchesSearchQuery(query, result.title, result.subtitle, result.searchableText))
      .sort((left, right) => {
        const score = (result: GlobalSearchResult) => {
          const title = normalizeSearchText(result.title);
          return title === normalizedQuery ? 0 : title.startsWith(normalizedQuery) ? 1 : title.includes(normalizedQuery) ? 2 : 3;
        };
        return score(left) - score(right) || left.title.localeCompare(right.title, "ru");
      })
      .slice(0, 8);
  }, [globalSearchIndex, query]);
  const headerNow = new Date();
  const headerDate = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" }).format(headerNow);
  const headerWeekday = new Intl.DateTimeFormat("ru-RU", { weekday: "long", hour: "2-digit", minute: "2-digit" }).format(headerNow);
  const logEvent = async (payload: LogPayload) => {
    try {
      const response = await fetch("/api/logs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({ error: "Не удалось записать журнал" }));
        throw new Error(result.error || "Не удалось записать журнал");
      }
      const result = await response.json() as { log: ApiLog };
      setDashboardLogs((current) => [
        result.log,
        ...current.filter((log) => log.id !== result.log.id),
      ].slice(0, 250));
      window.dispatchEvent(new Event("curiculla-log-created"));
    } catch (error) {
      console.error("Не удалось записать журнал:", error);
      setToast((current) => {
        if (!current) return "Не удалось записать событие в журнал";
        return current.includes("событие не сохранено в журнал")
          ? current
          : `${current} · событие не сохранено в журнал`;
      });
      window.setTimeout(() => setToast(""), 2600);
    }
  };
  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 2600);
    void logEvent({
      kind: "audit",
      category: "interface",
      title: "Действие пользователя",
      description: message,
      actor: "Локальный пользователь",
      severity: "info",
    });
  };
  const handlePrintSpeedChange = async (speed: number) => {
    const result = await updatePrintSpeed(speed);
    setSimulationSpeed(result.speed_multiplier);
    showToast(`Скорость симуляции установлена: ${result.speed_multiplier}×.`);
  };
  const handleApiPrinterTransition = useCallback(async (printer: Printer, action: "pause" | "resume") => {
    if (!printer.apiId) {
      showToast(`Принтер ${printer.name} не сохранён в базе данных.`);
      return;
    }
    try {
      await transitionPrinter(printer.apiId, action);
      await refreshApiData();
      showToast(action === "pause"
        ? `Заказ на принтере ${printer.name} поставлен на паузу.`
        : `Заказ на принтере ${printer.name} возобновлён.`);
    } catch (error) {
      showToast(`Не удалось изменить состояние принтера: ${error instanceof Error ? error.message : "ошибка API"}`);
    }
  }, [refreshApiData]);
  const handleApiStartOrder = useCallback(async (printer: Printer, order: typeof orders[number]) => {
    if (!printer.apiId || !order.apiId) {
      showToast("Принтер или заказ не найден в базе данных.");
      return;
    }
    try {
      if (order.status === "Заблокирован") {
        await confirmApiBlockedOrder(order.apiId);
      }
      await startPrinterOrder(printer.apiId, order.apiId);
      await refreshApiData();
      showToast(`Печать заказа ${order.id} запущена на ${printer.name}.`);
    } catch (error) {
      showToast(`Не удалось запустить заказ: ${error instanceof Error ? error.message : "ошибка API"}`);
    }
  }, [refreshApiData]);
  const handleApiPrinterSpeed = useCallback(async (printer: Printer, speedPercent: number) => {
    if (!printer.apiId) {
      showToast(`Принтер ${printer.name} не сохранён в базе данных.`);
      return;
    }
    try {
      await updatePrinterSpeed(printer.apiId, speedPercent);
      await refreshApiData();
      showToast(`Скорость ${printer.name} установлена на ${speedPercent}%.`);
    } catch (error) {
      showToast(`Не удалось изменить скорость: ${error instanceof Error ? error.message : "ошибка API"}`);
    }
  }, [refreshApiData]);
  const handleApiConfirmOrder = useCallback(async (order: typeof orders[number]) => {
    if (!order.apiId) {
      showToast("Заказ не найден в базе данных.");
      return;
    }
    try {
      const result = await confirmApiBlockedOrder(order.apiId);
      showToast(result.message);
      await refreshApiData();
    } catch (error) {
      showToast(`Не удалось подтвердить заказ: ${error instanceof Error ? error.message : "ошибка API"}`);
    }
  }, [refreshApiData]);
  useEffect(() => {
    if (isSearchOpen) searchInputRef.current?.focus();
  }, [isSearchOpen]);
  useEffect(() => {
    setActiveSearchIndex(0);
  }, [query]);
  useEffect(() => {
    if (!isSearchOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (!searchToolsRef.current?.contains(event.target as Node)) {
        setIsSearchOpen(false);
        setQuery("");
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [isSearchOpen]);
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setIsSearchOpen(true);
      } else if (event.key === "Escape" && isSearchOpen) {
        setIsSearchOpen(false);
        setQuery("");
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [isSearchOpen]);
  const selectSearchResult = (result: GlobalSearchResult) => {
    setIsSearchOpen(false);
    setQuery("");
    setSearchNavigationRequest(null);
    if (result.kind === "printer") {
      setSelectedPrinterName(result.targetId);
      setPage("Управление принтером");
      return;
    }

    setSearchNavigationRequest({
      kind: result.kind,
      query: result.targetId,
      token: Date.now(),
    });
    setPage(result.kind === "order" ? "Заказы" : "Материалы");
  };

  const titleMeta = useMemo<[string, string]>(() => {
    const titleMap: Record<string, [string, string]> = {
      "Главная": ["Центр управления", "Обзор мастерской и производственных процессов"],
      "Принтеры": ["Принтеры", "Управление оборудованием и его состоянием"],
      "Управление принтером": [selectedPrinter ? `${selectedPrinter.name} · Управление` : "Управление принтером", selectedPrinter?.model ?? "Состояние и управление оборудованием"],
      "Каталог принтеров": ["Каталог принтеров", "Выберите модель оборудования для парка"],
      "Карточка модели": [selectedCatalogModel ? `${selectedCatalogModel.model} · характеристики` : "Характеристики принтера", selectedCatalogModel?.manufacturer ?? "Технические данные и добавление в парк"],
      "Новая модель": ["Новая модель принтера", "Добавьте свою модель в каталог оборудования"],
      "Материалы": ["Материалы", "Остатки, расход и доступность сырья"],
      "Заказы": ["Производственные заказы", "Планирование и контроль выполнения"],
      "Учёт": ["Учёт и события", "Журнал работы мастерской"],
      "Аналитика": ["Аналитика", "Показатели эффективности производства"],
      "Настройки": ["Настройки", "Параметры рабочего пространства"],
    };
    return titleMap[page] || [page, ""];
  }, [page, selectedPrinter, selectedCatalogModel]);

  const printerPage = <PrintersPage
    onAction={showToast}
    printerRows={printerRows}
    orderRows={orderRows}
    setPrinterRows={setPrinterRows}
    setOrderRows={setOrderRows}
    onOpenPrinter={(name) => {
      setSelectedPrinterName(name);
      setPage("Управление принтером");
    }}
    onOpenCatalog={() => setPage("Каталог принтеров")}
    onLog={logEvent}
    apiConnected={apiConnected}
    onApiTransition={handleApiPrinterTransition}
  />;
  const catalogPage = <PrinterCatalogPage
    customModels={customModels}
    onBack={() => setPage("Принтеры")}
    onSelectModel={(item) => {
      setSelectedCatalogModel(item);
      setPage("Карточка модели");
    }}
    onAddCustom={() => setPage("Новая модель")}
  />;
  const customModelPage = <PrinterCustomModelPage
    existingModels={[...printerCatalog, ...customModels]}
    onBack={() => setPage("Каталог принтеров")}
    onSave={(item) => {
      setCustomModels((current) => [...current, item]);
      setSelectedCatalogModel(item);
      setPage("Карточка модели");
    }}
  />;
  const productPage = selectedCatalogModel ? <PrinterProductPage
    item={selectedCatalogModel}
    onBack={() => setPage("Каталог принтеров")}
    onAdd={(item, quantity) => {
      if (apiConnected) {
        void (async () => {
          try {
            const additions = [...printerRows];
            for (let index = 0; index < quantity; index += 1) {
              const identifier = getNextPrinterName(additions);
              await createPrinter({
                identifier,
                manufacturer: item.manufacturer,
                model: item.model,
              });
              additions.push({
                name: identifier,
                manufacturer: item.manufacturer,
                model: item.model,
                status: "Свободен",
                task: "Готов к заданию",
                orderId: null,
                missingMaterial: null,
                temp: 24,
                bed: 23,
                progress: 0,
                finish: "—",
                operatingHours: 0,
                operatingMinutes: 0,
                monitoredMinutes: 0,
              });
            }
            await refreshApiData();
            setPage("Принтеры");
            showToast(`В базу добавлено устройств: ${quantity}`);
          } catch (error) {
            showToast(`Не удалось добавить принтер: ${error instanceof Error ? error.message : "ошибка API"}`);
          }
        })();
        return;
      }
      setPrinterRows((current) => {
        const additions: Printer[] = [];
        for (let index = 0; index < quantity; index += 1) {
          additions.push({
            name: getNextPrinterName([...current, ...additions]),
            manufacturer: item.manufacturer,
            model: item.model,
            status: "Свободен",
            task: "Готов к заданию",
            orderId: null,
            missingMaterial: null,
            temp: 24,
            bed: 23,
            progress: 0,
            finish: "—",
            operatingHours: 0,
            operatingMinutes: 0,
            monitoredMinutes: 0,
          });
        }
        return [...current, ...additions];
      });
      setPage("Принтеры");
      showToast(`В парк добавлено устройств: ${quantity}`);
    }}
  /> : catalogPage;
  const detailPage = selectedPrinter ? <PrinterDetailPage
    printer={selectedPrinter}
    orderRows={orderRows}
    setOrderRows={setOrderRows}
    materialRows={materialRows}
    setMaterialRows={setMaterialRows}
    customModels={customModels}
    onBack={() => setPage("Принтеры")}
    onUpdate={(updated) => {
      setPrinterRows((current) => current.map((printer) => printer.name === selectedPrinter.name ? updated : printer));
      setSelectedPrinterName(updated.name);
    }}
    onDelete={() => {
      setPrinterRows((current) => current.filter((printer) => printer.name !== selectedPrinter.name));
      setSelectedPrinterName(null);
      setPage("Принтеры");
      showToast(`Принтер ${selectedPrinter.name} удалён`);
    }}
    onAction={showToast}
    onLog={logEvent}
    apiConnected={apiConnected}
    onApiTransition={handleApiPrinterTransition}
    onApiStartOrder={handleApiStartOrder}
    onApiSpeedChange={handleApiPrinterSpeed}
  /> : printerPage;
  const hasSampleAnalytics = dashboardLogs.some((log) => log.category.startsWith("analytics-"));
  const showSampleData = !apiConnected || hasSampleAnalytics;
  const content:Record<string,React.ReactNode>={
    "Главная":<Dashboard
      setPage={setPage}
      printerRows={printerRows}
      orderRows={orderRows}
      setOrderRows={setOrderRows}
      materialRows={materialRows}
      dashboardLogs={dashboardLogs}
      apiConnected={apiConnected}
      showSampleData={showSampleData}
      onAction={showToast}
      onEditOrder={(order) => {
        setOrderEditRequestId(order.id);
        setPage("Заказы");
      }}
      onLog={logEvent}
    />,
    "Принтеры":printerPage,
    "Управление принтером":detailPage,
    "Каталог принтеров":catalogPage,
    "Карточка модели":productPage,
    "Новая модель":customModelPage,
    "Материалы":<MaterialsPage onAction={showToast} onLog={logEvent} materialRows={materialRows} setMaterialRows={setMaterialRows} orderRows={orderRows} searchRequest={searchNavigationRequest} onSearchRequestHandled={clearSearchNavigationRequest} apiConnected={apiConnected} onReloadData={refreshApiData} purchaseQueue={purchaseQueue} setPurchaseQueue={setPurchaseQueue} warehouseCapacity={warehouseCapacity} setWarehouseCapacity={setWarehouseCapacity}/>,
    "Заказы":<OrdersPage
      onAction={showToast}
      onLog={logEvent}
      rows={orderRows}
      setRows={setOrderRows}
      editRequestId={orderEditRequestId}
      onEditRequestHandled={clearOrderEditRequest}
      printerRows={printerRows}
      setPrinterRows={setPrinterRows}
      materialRows={materialRows}
      setMaterialRows={setMaterialRows}
      searchRequest={searchNavigationRequest}
      onSearchRequestHandled={clearSearchNavigationRequest}
      apiConnected={apiConnected}
      onReloadData={refreshApiData}
      onApiTransition={handleApiPrinterTransition}
      onApiConfirmOrder={handleApiConfirmOrder}
      onOpenPrinter={(name) => {
        setSelectedPrinterName(name);
        setPage("Управление принтером");
      }}
    />,
    "Учёт":<LogsPage/>,
    "Аналитика":<AnalyticsPage showSampleData={showSampleData}/>,
    "Настройки":<SettingsPage onSave={() => {
      showToast("Изменения сохранены");
      void logEvent({ kind:"audit", category:"settings", title:"Настройки сохранены", description:"Пользователь сохранил настройки рабочего пространства", actor:"Локальный пользователь", severity:"success" });
    }} apiConnected={apiConnected} simulationSpeed={simulationSpeed} onSpeedChange={handlePrintSpeedChange} resetEnabled={adminResetEnabled} onReset={handleWorkshopReset}/>,
  };
  const activePage = ["Управление принтером", "Каталог принтеров", "Карточка модели", "Новая модель"].includes(page) ? "Принтеры" : page;
  const apiUnavailable = !apiConnected || Boolean(apiConnectionError);
  return <div className={`app ${theme}`}>
    <aside className="sidebar">
      <div className="brand"><img src="/assets/Frame%2018.svg" alt="CURRICULLA"/></div>
      <nav className="side-nav">
        {nav.filter(([label]) => label !== "Настройки").map(([label, icon]) => <button key={label} aria-label={label} aria-current={activePage === label ? "page" : undefined} className={activePage === label ? "active" : ""} onClick={() => setPage(label)}>
          <Icon name={icon}/><span>{label}</span>{label === "Заказы" && <em>{orderRows.filter((order) => ["Ожидает", "В работе", "На паузе", "Заблокирован"].includes(order.status)).length}</em>}
        </button>)}
      </nav>
      <div className="sidebar-bottom">
        <div className="utility-nav">
          <button aria-label="Учёт" aria-current={page === "Учёт" ? "page" : undefined} className={page === "Учёт" ? "active" : ""} onClick={() => setPage("Учёт")}><Icon name="log"/><span>Учёт</span></button>
          <button aria-label="Настройки" aria-current={page === "Настройки" ? "page" : undefined} className={page === "Настройки" ? "active" : ""} onClick={() => setPage("Настройки")}><Icon name="settings"/><span>Настройки</span></button>
        </div>
        <div className={`system-status ${apiUnavailable ? "disconnected" : "connected"}`}><span/><div><b>{apiConnected ? apiUnavailable ? "Нет связи с API" : "API подключен" : "Демо-режим"}</b><small>{apiConnected ? apiUnavailable ? "Показаны последние данные из базы" : "Склад и заказы в базе" : "Данные не сохранены в базе"}</small></div></div>
        <button className="profile"><span>АК</span><div><b>Локальный пользователь</b><small>Администратор</small></div><Icon name="more"/></button>
      </div>
    </aside>
    <main>
      <header>
        <div className="header-title"><span>CURRICULLA</span><h1>{titleMeta[0]}</h1><p>{titleMeta[1]}</p></div>
        <div className="header-actions">
          <div className="header-search-tools" ref={searchToolsRef}>
            <div className={`global-search ${isSearchOpen ? "is-open" : ""}`}>
              <button
                type="button"
                className="global-search-toggle"
                aria-label={isSearchOpen ? "Свернуть поиск" : "Открыть поиск"}
                aria-expanded={isSearchOpen}
                aria-controls="global-search-input"
                onClick={() => {
                  if (isSearchOpen) {
                    setIsSearchOpen(false);
                    setQuery("");
                  } else {
                    setIsSearchOpen(true);
                  }
                }}
              >
                <Icon name="search"/>
              </button>
              <input
                ref={searchInputRef}
                id="global-search-input"
                aria-label="Поиск по системе"
                aria-hidden={!isSearchOpen}
                tabIndex={isSearchOpen ? 0 : -1}
                role="combobox"
                aria-autocomplete="list"
                aria-controls={isSearchOpen ? "global-search-results" : undefined}
                aria-expanded={isSearchOpen}
                aria-activedescendant={isSearchOpen && globalSearchResults[activeSearchIndex] ? `global-search-result-${activeSearchIndex}` : undefined}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown" && globalSearchResults.length > 0) {
                    event.preventDefault();
                    setActiveSearchIndex((current) => (current + 1) % globalSearchResults.length);
                  } else if (event.key === "ArrowUp" && globalSearchResults.length > 0) {
                    event.preventDefault();
                    setActiveSearchIndex((current) => (current - 1 + globalSearchResults.length) % globalSearchResults.length);
                  } else if (event.key === "Enter" && globalSearchResults[activeSearchIndex]) {
                    event.preventDefault();
                    selectSearchResult(globalSearchResults[activeSearchIndex]);
                  }
                }}
                placeholder="Поиск по системе"
              />
            </div>
            {isSearchOpen && <div className="global-search-results" id="global-search-results" role="listbox" aria-label="Результаты поиска">
              <div className="global-search-results-heading">
                <b>{normalizeSearchText(query) ? `Найдено: ${globalSearchResults.length}` : "Быстрый доступ"}</b>
                <span>↑↓ · Enter</span>
              </div>
              {globalSearchResults.length > 0
                ? globalSearchResults.map((result, index) => <button
                  type="button"
                  role="option"
                  id={`global-search-result-${index}`}
                  aria-selected={activeSearchIndex === index}
                  className={`global-search-result ${activeSearchIndex === index ? "active" : ""}`}
                  key={result.key}
                  onMouseEnter={() => setActiveSearchIndex(index)}
                  onClick={() => selectSearchResult(result)}
                >
                  <span className="global-search-result-icon"><Icon name={result.kind === "order" ? "orders" : result.kind === "printer" ? "printer" : "box"}/></span>
                  <span className="global-search-result-copy"><b>{result.title}</b><small>{result.subtitle}</small></span>
                  <span className="global-search-result-type">{result.kind === "order" ? "Заказ" : result.kind === "printer" ? "Принтер" : "Материал"}</span>
                </button>)
                : <div className="global-search-empty">Совпадений нет. Попробуйте номер заказа, модель принтера или материал.</div>}
              <div className="global-search-help">
                {normalizeSearchText(query) ? "Поиск по заказам, принтерам и материалам" : "Введите номер заказа, модель принтера или название материала"}
                <button type="button" onClick={() => { setIsSearchOpen(false); setQuery(""); }}>Esc · Закрыть</button>
              </div>
            </div>}
            <QrCodeLookup printerRows={printerRows} onOpenPrinter={(name) => {
              setSelectedPrinterName(name);
              setPage("Управление принтером");
            }}/>
          </div>
          <button className="icon-button theme-toggle" onClick={() => {
            setTheme(theme === "dark" ? "light" : "dark");
            void logEvent({kind:"audit",category:"settings",title:"Тема интерфейса изменена",description:`Выбрана ${theme === "dark" ? "светлая" : "тёмная"} тема`,actor:"Локальный пользователь",severity:"info"});
          }} aria-label="Сменить тему"><Icon name={theme === "dark" ? "sun" : "moon"}/></button>
          <div className="date-box"><b>{headerDate}</b><small>{headerWeekday}</small></div>
        </div>
      </header>
      <div className="content">
        {apiUnavailable && <div className="api-connection-banner" role="status">
          <div><b>{apiConnected ? "Связь с backend потеряна — показаны последние загруженные данные." : "Backend не подключён — показаны демонстрационные данные."}</b><span>{apiConnectionError || "Проверяем подключение к API."}{apiConnected ? " Действия, требующие API, могут быть недоступны." : " Создай локальную базу и примени миграцию."}</span></div>
          <button type="button" className="secondary-button" onClick={() => refreshApiData().catch((error: unknown) => setApiConnectionError(error instanceof Error ? error.message : "Не удалось подключиться к API."))}>Повторить</button>
        </div>}
        {content[page]}
      </div>
    </main>
    {toast && <div className="toast" role="status">{toast}</div>}
  </div>;
}

export default App;

function MaterialRetentionChart({ data }: { data: typeof dashboardWeightConsumption }) {
  const [selected,setSelected] = useState(data.length - 1);
  const [showTooltip,setShowTooltip] = useState(false);
  const W=720,H=300,left=58,right=702,top=28,bottom=260;
  const xAt=(i:number)=>left+(right-left)*i/(data.length-1);
  const maximum = Math.max(...data.map((item) => item.amountKg), 1);
  const yAt=(value:number)=>bottom-value/(maximum * 1.2)*(bottom-top);
  const points=data.map((item,i)=>({x:xAt(i),y:yAt(item.amountKg)}));
  const stepPath=points.reduce((path,point,i)=>i===0?`M ${point.x} ${point.y}`:`${path} H ${point.x} V ${point.y}`,"");
  const areaPath=`${stepPath} L ${points[points.length-1].x} ${bottom} L ${points[0].x} ${bottom} Z`;
  const active=points[selected];
  return <div className="material-retention-chart" onMouseLeave={()=>setShowTooltip(false)}>
    <div className="material-retention-ylabels">{[maximum * .25, maximum * .5, maximum * .75, maximum].reverse().map(value=><span key={value}>{value.toFixed(1)} кг</span>)}</div>
    <div className="material-retention-plot">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Расход материалов по весу за семь дней">
        <defs>
          <linearGradient id="materialArea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#3989ed" stopOpacity=".46"/><stop offset=".48" stopColor="#0878f5" stopOpacity=".22"/><stop offset="1" stopColor="#2523bd" stopOpacity=".02"/></linearGradient>
          <linearGradient id="materialLine" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#1767e9"/><stop offset=".52" stopColor="#3989ed"/><stop offset="1" stopColor="#0878f5"/></linearGradient>
          <pattern id="materialStripe" width="10" height="10" patternUnits="userSpaceOnUse"><rect width="10" height="10" fill="transparent"/><rect x="1" y="0" width="5" height="10" fill="#0878f5" opacity=".20"/></pattern>
        </defs>
        <line className="material-retention-axis" x1={left} y1={bottom} x2={right} y2={bottom}/>
        <g><path d={areaPath} fill="url(#materialArea)"/><path d={areaPath} fill="url(#materialStripe)" opacity=".9"/></g>
        <path d="M18 208 C70 190 105 198 158 174 S250 188 310 156 S410 172 466 142 S560 158 610 124 S674 132 702 104" fill="none" stroke="#3989ed" strokeWidth="2" strokeDasharray="7 8" opacity=".72"/>
        <path d={stepPath} fill="none" stroke="url(#materialLine)" strokeWidth="5.8" vectorEffect="non-scaling-stroke" strokeLinejoin="miter" strokeLinecap="square"/>
        {data.map((item,i)=><rect key={item.date} x={points[i].x-12} y={top} width="24" height={bottom-top} fill="transparent" onMouseEnter={()=>{setSelected(i);setShowTooltip(true)}} onClick={()=>{setSelected(i);setShowTooltip(true)}} style={{cursor:"pointer"}}/>)}
      </svg>
      <span className="material-retention-marker" style={{left:`${active.x/W*100}%`,top:`${active.y/H*100}%`}} aria-hidden="true"/>
      {showTooltip&&<div className="material-retention-tooltip" style={{left:`${active.x/W*100}%`,top:`${active.y/H*100}%`}}>{data[selected].amountKg.toFixed(1)} кг</div>}
    </div>
    <div className="material-retention-xlabels">{data.map(item=><span key={item.date}>{new Intl.DateTimeFormat("ru-RU",{weekday:"short"}).format(new Date(item.date))}</span>)}</div>
  </div>;
}

function LogsPage() {
  const [logs, setLogs] = useState<WorkshopLog[]>([]);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | LogKind>("all");
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [exportFormat, setExportFormat] = useState<"csv" | "txt">("csv");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const loadLogs = async () => {
      setLoading(true);
      setError("");
      try {
        const response = await fetch(`/api/logs?kind=${kind}&days=${days}`, { signal: controller.signal });
        if (!response.ok) {
          const result = await response.json().catch(() => ({ error: "Не удалось загрузить журнал" }));
          throw new Error(result.error || "Не удалось загрузить журнал");
        }
        const result = await response.json() as { logs: WorkshopLog[] };
        setLogs(result.logs);
      } catch (requestError) {
        if (requestError instanceof DOMException && requestError.name === "AbortError") return;
        setError(requestError instanceof Error ? requestError.message : "Не удалось загрузить журнал");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void loadLogs();
    const refresh = () => void loadLogs();
    window.addEventListener("curiculla-log-created", refresh);
    return () => {
      controller.abort();
      window.removeEventListener("curiculla-log-created", refresh);
    };
  }, [kind, days]);

  const filtered = logs.filter((log) => matchesSearchQuery(query, log.title, log.description, log.actor, log.target, log.category, log.kind, log.timestamp));
  const formatLogTimestamp = (timestamp: string) => new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));

  const periodOptions = [
    { value: 7, label: "Последние 7 дней" },
    { value: 30, label: "Последние 30 дней" },
    { value: 90, label: "Последние 90 дней" },
  ] as const;

  const kindOptions = [
    { value: "all", label: "Все типы" },
    { value: "production", label: "Производство" },
    { value: "audit", label: "Действия пользователей" },
  ] as const;

  return <div>
    <div className="page-actions log-page-actions">
      <div className="table-tools">
        <SearchField value={query} onChange={setQuery} placeholder="Поиск по журналу..." ariaLabel="Поиск по журналу"/>
        <LogSelect
          label="Тип журнала"
          value={kind}
          options={kindOptions}
          onChange={(value) => setKind(value as "all" | LogKind)}
        />
        <LogSelect
          label="Период журнала"
          value={days}
          options={periodOptions}
          onChange={(value) => setDays(Number(value) as 7 | 30 | 90)}
        />
      </div>
      <div className="log-export-controls">
        <LogSelect
          label="Формат экспорта"
          value={exportFormat}
          options={[
            { value: "csv", label: "CSV" },
            { value: "txt", label: "TXT" },
          ]}
          compact
          onChange={(value) => setExportFormat(value as "csv" | "txt")}
        />
        <a className="secondary-button" href={`/api/logs/export?kind=${kind}&days=${days}&format=${exportFormat}`} download={`curricula-logs-${days}-days.${exportFormat}`}>Экспорт {exportFormat.toUpperCase()}</a>
      </div>
    </div>
    <Card className="log-card">
      <SectionHead title="Журнал событий" subtitle="Производственные события и действия пользователей"/>
      {error && <p className="form-error log-error">{error}</p>}
      {loading ? <div className="empty-state">Загрузка журнала...</div> : <div className="log-list">
        {filtered.map((log) => <div className="log-row" key={log.id}>
          <time>{formatLogTimestamp(log.timestamp)}</time>
          <span className={`log-dot ${log.severity}`}/>
          <b>{log.kind === "production" ? "Производство" : "Действия"}</b>
          <div><strong>{log.title}</strong><p>{log.description}</p></div>
          <small>{log.actor}{log.target ? ` · ${log.target}` : ""}</small>
        </div>)}
      </div>}
      {!loading && !error && filtered.length === 0 && <div className="empty-state">{query ? "События по запросу не найдены" : "События за выбранный период не найдены"}</div>}
    </Card>
  </div>;
}

function LogSelect<T extends string | number>({ label, value, options, compact = false, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  compact?: boolean;
  onChange: (value: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const selected = options.find((option) => option.value === value)?.label ?? "";
  return <div ref={wrapperRef} className={`log-select ${compact ? "compact" : ""} ${open ? "open" : ""}`}>
    <button type="button" aria-label={label} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
      <span>{selected}</span><Icon name="arrow" size={14}/>
    </button>
    {open && <div className="log-select-menu" role="listbox" aria-label={label}>
      {options.map((option) => <button
        type="button"
        role="option"
        aria-selected={option.value === value}
        className={option.value === value ? "active" : ""}
        key={option.value}
        onClick={() => {
          onChange(option.value);
          setOpen(false);
        }}
      >{option.label}{option.value === value && <Icon name="check" size={14}/>}</button>)}
    </div>}
  </div>;
}