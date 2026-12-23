export type MaterialUnit = "kg" | "l";

export type MaterialType = "PLA" | "PETG" | "ABS" | "Resin" | "Other";

export interface Material {
  name: string;
  type: MaterialType;
  color: string;
  colorName: string;
  stock: number;
  reserved: number;
  unit: MaterialUnit;
  hours: number;
  max: number;
  status: string;
  expirationAt: string;
}

export interface MaterialCatalogItem {
  id: string;
  name: string;
  brand: string;
  type: MaterialType;
  color: string;
  colorName: string;
  unit: MaterialUnit;
  packageSize: number;
  stock: number;
  inStock: boolean;
  diameter: string;
  variant: string;
}

export type PrinterStatus =
  | "Печатает"
  | "Свободен"
  | "На паузе"
  | "Нет материала"
  | "Обслуживание"
  | "Офлайн";

export interface Printer {
  name: string;
  manufacturer: string;
  model: string;
  status: PrinterStatus;
  task: string;
  orderId: string | null;
  missingMaterial: string | null;
  temp: number;
  bed: number;
  progress: number;
  speedPercent?: number;
  finish: string;
  operatingHours: number;
  operatingMinutes: number;
  monitoredMinutes: number;
  apiId?: number;
}

export interface ProductionOrder {
  id: string;
  model: string;
  quantity: number;
  material: string;
  printer: string;
  duration: string;
  materialRequired: number;
  materialReservation?: { material: string; amount: number };
  priority: string;
  status: "В работе" | "Готов" | "Заблокирован" | "Ожидает" | "На паузе" | "Завершён" | "Неуспешно" | "Отменён";
  completedAt: string | null;
  dueAt: string;
  customer?: string;
  acceptedAt?: string;
  comment?: string;
  layerHeight?: string;
  infill?: number;
  supports?: boolean;
  apiId?: number;
  materialConsumed?: number;
  materialReserved?: number;
  printProgress?: number;
  remainingSeconds?: number;
}

export type AlertSeverity = "critical" | "warning" | "maintenance" | "info";

export interface DashboardAlert {
  id: string;
  severity: AlertSeverity;
  title: string;
  description: string;
  timestamp: string;
  targetPage: "Материалы" | "Принтеры" | "Заказы";
  targetId?: string;
}

export type TimelineEventType =
  | "order-created"
  | "production-started"
  | "material-consumed"
  | "printing-completed"
  | "printing-failed"
  | "maintenance"
  | "order-blocked";

export interface TimelineEvent {
  id: string;
  type: TimelineEventType;
  title: string;
  description: string;
  timestamp: string;
  targetPage: "Материалы" | "Принтеры" | "Заказы";
  targetId?: string;
}

export interface DashboardConsumptionPoint {
  date: string;
  amountKg: number;
}

export const materials: Material[] = [
  { name: "PLA Matte", type: "PLA", color: "#8FAFC5", colorName: "Steel Blue", stock: 8.4, reserved: 1.8, unit: "kg", hours: 126, max: 12, status: "В наличии", expirationAt: "2027-05-12T00:00:00+03:00" },
  { name: "PETG Basic", type: "PETG", color: "#353D48", colorName: "Graphite", stock: 5.8, reserved: 2.1, unit: "kg", hours: 82, max: 10, status: "В наличии", expirationAt: "2026-12-24T00:00:00+03:00" },
  { name: "PLA Basic", type: "PLA", color: "#D0A967", colorName: "Sand", stock: 1.2, reserved: 0.8, unit: "kg", hours: 18, max: 8, status: "Заканчивается", expirationAt: "2027-02-08T00:00:00+03:00" },
  { name: "ABS Pro", type: "ABS", color: "#AEB5C2", colorName: "Silver", stock: 3.6, reserved: 0.6, unit: "kg", hours: 44, max: 8, status: "В наличии", expirationAt: "2027-06-20T00:00:00+03:00" },
  { name: "Resin Tough", type: "Resin", color: "#687A9D", colorName: "Slate", stock: 0.8, reserved: 0.2, unit: "l", hours: 11, max: 5, status: "Мало", expirationAt: "2026-12-21T00:00:00+03:00" },
];

export const materialCatalog: MaterialCatalogItem[] = [
  { id: "pla-azure", name: "PLA Azure", brand: "Bambu Lab", type: "PLA", color: "#a8becf", colorName: "Azure", unit: "kg", packageSize: 1, stock: 12, inStock: true, diameter: "1.75 мм", variant: "Basic" },
  { id: "pla-bambu-green", name: "PLA Bambu Green", brand: "Bambu Lab", type: "PLA", color: "#55c68a", colorName: "Bambu Green", unit: "kg", packageSize: 1, stock: 8, inStock: true, diameter: "1.75 мм", variant: "Basic" },
  { id: "pla-black", name: "PLA Black", brand: "Bambu Lab", type: "PLA", color: "#1d2228", colorName: "Black", unit: "kg", packageSize: 1, stock: 14, inStock: true, diameter: "1.75 мм", variant: "Basic" },
  { id: "abs-black", name: "ABS Black", brand: "Bambu Lab", type: "ABS", color: "#252a30", colorName: "Black", unit: "kg", packageSize: 3, stock: 5, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "abs-gold", name: "ABS Gold", brand: "Bambu Lab", type: "ABS", color: "#d2ad55", colorName: "Gold", unit: "kg", packageSize: 1, stock: 3, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "abs-hyper", name: "ABS Hyper", brand: "Bambu Lab", type: "ABS", color: "#2f353c", colorName: "Graphite", unit: "kg", packageSize: 3, stock: 2, inStock: true, diameter: "1.75 мм", variant: "Hyper" },
  { id: "petg-white", name: "PETG White", brand: "Prusament", type: "PETG", color: "#d9dde0", colorName: "White", unit: "kg", packageSize: 1, stock: 9, inStock: true, diameter: "1.75 мм", variant: "Basic" },
  { id: "asa-black", name: "ASA Black", brand: "Prusament", type: "Other", color: "#24282d", colorName: "Black", unit: "kg", packageSize: 1, stock: 6, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "asa-blue", name: "ASA Blue", brand: "Prusament", type: "Other", color: "#3d78b8", colorName: "Blue", unit: "kg", packageSize: 1, stock: 4, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "asa-light-purple", name: "ASA Light Purple", brand: "Elegoo", type: "Other", color: "#9178c8", colorName: "Light Purple", unit: "kg", packageSize: 1, stock: 7, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "asa-marble", name: "ASA Marble", brand: "Elegoo", type: "Other", color: "#c7c1b9", colorName: "Marble", unit: "kg", packageSize: 1, stock: 5, inStock: true, diameter: "1.75 мм", variant: "Standard" },
  { id: "resin-clear", name: "Resin Clear", brand: "Elegoo", type: "Resin", color: "#cbd4db", colorName: "Clear", unit: "l", packageSize: 1, stock: 3, inStock: true, diameter: "—", variant: "Standard" },
  { id: "petg-orange", name: "PETG Orange", brand: "Prusament", type: "PETG", color: "#de7836", colorName: "Orange", unit: "kg", packageSize: 1, stock: 2, inStock: true, diameter: "1.75 мм", variant: "Basic" },
  { id: "petg-red", name: "PETG Red", brand: "Prusament", type: "PETG", color: "#bd4f55", colorName: "Red", unit: "kg", packageSize: 1, stock: 0, inStock: false, diameter: "1.75 мм", variant: "Basic" },
];

export const printers: Printer[] = [
  { name: "PR-01", manufacturer: "Bambu Lab", model: "X1C", status: "Печатает", task: "Корпус датчика v4", orderId: "CR-2481", missingMaterial: null, temp: 218, bed: 60, progress: 72, finish: "01:24", operatingHours: 426, operatingMinutes: 348, monitoredMinutes: 480 },
  { name: "PR-02", manufacturer: "Prusa", model: "MK4", status: "Свободен", task: "Готов к заданию", orderId: null, missingMaterial: null, temp: 24, bed: 23, progress: 0, finish: "—", operatingHours: 509, operatingMinutes: 74, monitoredMinutes: 480 },
  { name: "PR-03", manufacturer: "Raise3D", model: "Pro3", status: "Печатает", task: "Крепление Axis", orderId: "CR-2482", missingMaterial: null, temp: 245, bed: 80, progress: 38, finish: "03:48", operatingHours: 592, operatingMinutes: 298, monitoredMinutes: 480 },
  { name: "PR-04", manufacturer: "Bambu Lab", model: "P1S", status: "Нет материала", task: "Набор фиксаторов ×12", orderId: "CR-2484", missingMaterial: "PLA Basic", temp: 32, bed: 28, progress: 46, finish: "—", operatingHours: 675, operatingMinutes: 0, monitoredMinutes: 480 },
];

export const orders: ProductionOrder[] = [
  { id: "CR-2481", model: "Корпус датчика v4", quantity: 1, material: "PLA Matte", printer: "PR-01", duration: "4ч 20м", materialRequired: 0.32, materialReservation: { material: "PLA Matte", amount: 0.32 }, priority: "Высокий", status: "В работе", completedAt: null, dueAt: "2026-12-15T17:00:00+03:00", customer: "ООО «ТехноЛаб»", acceptedAt: "2026-12-14T09:35:00+03:00", comment: "Сохранить посадочные отверстия, постобработка — снять поддержки.", layerHeight: "0.20 мм", infill: 25, supports: true },
  { id: "CR-2482", model: "Крепление Axis", quantity: 1, material: "PETG Basic", printer: "PR-03", duration: "6ч 10м", materialRequired: 0.45, materialReservation: { material: "PETG Basic", amount: 0.45 }, priority: "Обычный", status: "В работе", completedAt: null, dueAt: "2026-12-15T20:00:00+03:00", customer: "ИП Орлов Д.С.", acceptedAt: "2026-12-14T14:10:00+03:00", comment: "Высокая точность посадочных поверхностей.", layerHeight: "0.16 мм", infill: 40, supports: false },
  { id: "CR-2483", model: "Прототип редуктора", quantity: 1, material: "ABS Pro", printer: "—", duration: "8ч 40м", materialRequired: 0, priority: "Высокий", status: "Готов", completedAt: null, dueAt: "2026-12-16T12:00:00+03:00", customer: "Проектный отдел", acceptedAt: "2026-12-15T10:20:00+03:00", comment: "Подготовить к сборке и приложить испытательный протокол.", layerHeight: "0.20 мм", infill: 50, supports: true },
  { id: "CR-2484", model: "Набор фиксаторов ×12", quantity: 1, material: "PLA Basic", printer: "PR-04", duration: "3ч 15м", materialRequired: 0.6, priority: "Обычный", status: "Заблокирован", completedAt: null, dueAt: "2026-12-15T15:00:00+03:00", customer: "ООО «МехСервис»", acceptedAt: "2026-12-14T16:45:00+03:00", comment: "Нужны все 12 экземпляров одного цвета.", layerHeight: "0.20 мм", infill: 20, supports: false },
  { id: "CR-2485", model: "Панель управления", quantity: 1, material: "PETG Basic", printer: "—", duration: "5ч 30м", materialRequired: 0.6, priority: "Низкий", status: "Ожидает", completedAt: null, dueAt: "2026-12-17T10:00:00+03:00", customer: "АО «СмартИнжиниринг»", acceptedAt: "2026-12-15T11:05:00+03:00", comment: "Не допускать смещения резьбовых вставок.", layerHeight: "0.28 мм", infill: 35, supports: true },
];

export const dashboardAlerts: DashboardAlert[] = [
  { id: "alert-expired-resin", severity: "critical", title: "Срок хранения Resin Tough истекает", description: "Партия R-214 · осталось менее 24 часов", timestamp: "2026-12-15T11:42:00+03:00", targetPage: "Материалы", targetId: "Resin Tough" },
  { id: "alert-blocked-order", severity: "critical", title: "CR-2484 заблокирован", description: "Недостаточно PLA Basic для продолжения печати", timestamp: "2026-12-15T11:30:00+03:00", targetPage: "Заказы", targetId: "CR-2484" },
  { id: "alert-low-stock", severity: "warning", title: "PLA Basic заканчивается", description: "Доступно 0.4 кг · зарезервировано 0.8 кг", timestamp: "2026-12-15T10:55:00+03:00", targetPage: "Материалы", targetId: "PLA Basic" },
  { id: "alert-expiration", severity: "warning", title: "PETG Basic скоро потребуется проверить", description: "Партия B-109 · срок хранения заканчивается через 9 дней", timestamp: "2026-12-15T08:40:00+03:00", targetPage: "Материалы", targetId: "PETG Basic" },
  { id: "alert-maintenance", severity: "maintenance", title: "PR-03 требует проверки сопла", description: "Рекомендован осмотр после 120 часов эксплуатации", timestamp: "2026-12-15T08:15:00+03:00", targetPage: "Принтеры", targetId: "PR-03" },
];

export const timelineEvents: TimelineEvent[] = [
  { id: "event-1", type: "order-blocked", title: "CR-2484 заблокирован", description: "Недостаточно PLA Basic · PR-04", timestamp: "2026-12-15T11:30:00+03:00", targetPage: "Заказы", targetId: "CR-2484" },
  { id: "event-2", type: "material-consumed", title: "Израсходовано 0.32 кг PLA Matte", description: "CR-2481 · партия P-418", timestamp: "2026-12-15T10:48:00+03:00", targetPage: "Материалы", targetId: "PLA Matte" },
  { id: "event-3", type: "production-started", title: "CR-2481 — печать начата", description: "PR-01 · Корпус датчика v4", timestamp: "2026-12-15T09:12:00+03:00", targetPage: "Заказы", targetId: "CR-2481" },
  { id: "event-4", type: "printing-completed", title: "CR-2479 завершён", description: "Комплект шестерён · PR-02", timestamp: "2026-12-15T08:32:00+03:00", targetPage: "Заказы", targetId: "CR-2479" },
  { id: "event-5", type: "order-created", title: "CR-2485 создан", description: "Панель управления · ожидает назначения", timestamp: "2026-12-14T16:20:00+03:00", targetPage: "Заказы", targetId: "CR-2485" },
  { id: "event-6", type: "maintenance", title: "PR-03 переведён на осмотр", description: "Рекомендована проверка сопла", timestamp: "2026-12-14T14:05:00+03:00", targetPage: "Принтеры", targetId: "PR-03" },
];

function dashboardDate(daysAgo: number): string {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - daysAgo);
  return date.toISOString();
}

export const dashboardWeightConsumption: DashboardConsumptionPoint[] = [
  1.7, 2.3, 1.1, 1.8, 2.5, 1.4, 2.1,
].map((amountKg, index) => ({
  date: dashboardDate(6 - index),
  amountKg,
}));

export function formatMaterialAmount(value: number, unit: MaterialUnit): string {
  return `${value.toLocaleString("ru-RU", { maximumFractionDigits: 2 })} ${unit === "kg" ? "кг" : "л"}`;
}

export function getAvailableStock(material: Material): number {
  return Math.max(0, material.stock - material.reserved);
}

export function getAvailableStockForOrder(material: Material, reservationAmount = 0): number {
  const reservedByOthers = Math.max(0, material.reserved - Math.max(0, reservationAmount));
  return Math.max(0, material.stock - reservedByOthers);
}

export function getPrinterUtilization(printer: Printer): number {
  if (printer.monitoredMinutes <= 0) return 0;
  return Math.round(printer.operatingMinutes / printer.monitoredMinutes * 100);
}
