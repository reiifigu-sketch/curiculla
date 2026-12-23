export type ApiMaterial = {
  id: number;
  code: string;
  name: string;
  material_type: "PLA" | "PETG" | "ABS" | "Resin" | "Other";
  unit: "kg" | "l";
  brand: string | null;
  minimum_stock: string;
  total_stock: string;
  available_stock: string;
};

export type ApiLog = {
  id: string;
  timestamp: string;
  kind: "production" | "audit";
  category: string;
  title: string;
  description: string;
  actor: string;
  target: string;
  severity: string;
};

export type ApiSupplier = {
  id: number;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  notes: string | null;
  is_active: boolean;
};

export type ApiOrder = {
  id: number;
  order_number: string;
  model_name: string;
  quantity: number;
  priority: string;
  status: "pending" | "blocked" | "printing" | "paused" | "completed" | "failed" | "cancelled";
  printer_id: number | null;
  created_at: string;
  completed_at: string | null;
  estimated_duration_minutes: number | null;
  elapsed_seconds: number;
  remaining_seconds: number | null;
  progress_percent: number;
  estimated_finish_at: string | null;
  materials: Array<{
    material_id: number;
    material_name: string;
    required_quantity: string;
    consumed_quantity: string;
    reserved_quantity: string;
    unit: "kg" | "l";
  }>;
};

export type ApiSimulationState = {
  speed_multiplier: number;
  orders: Array<{
    id: number;
    order_number: string;
    model_name: string;
    status: ApiOrder["status"];
    printer_id: number | null;
    completed_at: string | null;
    estimated_duration_minutes: number | null;
    elapsed_seconds: number;
    remaining_seconds: number | null;
    progress_percent: number;
    estimated_finish_at: string | null;
    materials: Array<{
      material_id: number;
      consumed_quantity: string;
      reserved_quantity: string;
    }>;
  }>;
  printers: Array<{
    id: number;
    identifier: string;
    status: ApiPrinter["status"];
    order_id: number | null;
    speed_percent: number;
    nozzle_temperature: number;
    bed_temperature: number;
  }>;
  materials: Array<{
    id: number;
    total_stock: string;
    available_stock: string;
  }>;
  purchase_queue: {
    items: PurchaseQueueItem[];
    warehouse: WarehouseCapacity;
  };
};

export type ApiPrinter = {
  id: number;
  identifier: string;
  manufacturer: string;
  model: string;
  serial_number: string | null;
  technology: string | null;
  status: "available" | "printing" | "paused" | "maintenance" | "offline" | "error";
  order_id: number | null;
  order_number: string | null;
  speed_percent: number;
  nozzle_temperature: number;
  bed_temperature: number;
};

export type PurchaseQueueItem = {
  id: number;
  material_id: number;
  material_name: string;
  material_type: string;
  brand: string | null;
  unit: "kg" | "l";
  requested_quantity: string;
  remaining_quantity: string;
  ready_quantity: string;
  priority: number;
  created_at: string;
};

export type WarehouseCapacity = {
  capacity_kg: string;
  occupied_kg: string;
  free_kg: string;
};

export type AdminResetLog = {
  timestamp: string;
  kind: "production" | "audit";
  category: string;
  title: string;
  description: string;
  actor: string;
  target: string;
  severity: string;
};

export type WorkshopResetMode = "clear" | "default";

export type WorkshopData = {
  materials: ApiMaterial[];
  orders: ApiOrder[];
  suppliers: ApiSupplier[];
  printers: ApiPrinter[];
  logs: ApiLog[];
  purchaseQueue: { items: PurchaseQueueItem[]; warehouse: WarehouseCapacity };
  adminResetEnabled: boolean;
  simulationState: ApiSimulationState;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null) as { detail?: unknown } | null;
    const detail = typeof body?.detail === "string"
      ? body.detail
      : body?.detail
        ? JSON.stringify(body.detail)
        : `Ошибка API (${response.status})`;
    throw new Error(detail);
  }

  return response.json() as Promise<T>;
}

export async function loadWorkshopData(): Promise<WorkshopData> {
  await request<{ status: string }>("/api/health/db");
  const simulationState = await getSimulationState();
  const [materials, orders, suppliers, printers, logs, purchaseQueue, adminReset] = await Promise.all([
    request<ApiMaterial[]>("/api/v1/materials"),
    request<ApiOrder[]>("/api/v1/orders"),
    request<ApiSupplier[]>("/api/v1/suppliers"),
    request<ApiPrinter[]>("/api/v1/printers"),
    request<{ logs: ApiLog[] }>("/api/logs?days=90"),
    request<{ items: PurchaseQueueItem[]; warehouse: WarehouseCapacity }>("/api/v1/purchase-queue"),
    request<{ enabled: boolean }>("/api/v1/admin/reset-status"),
  ]);
  return {
    materials,
    orders,
    suppliers,
    printers,
    logs: logs.logs,
    purchaseQueue,
    adminResetEnabled: adminReset.enabled,
    simulationState,
  };
}

export function getSimulationState() {
  return request<ApiSimulationState>("/api/v1/simulation/state");
}

export function updatePrintSpeed(speedMultiplier: number) {
  return request<{ speed_multiplier: number }>("/api/v1/simulation/speed", {
    method: "PUT",
    body: JSON.stringify({ speed_multiplier: speedMultiplier }),
  });
}

export function resetWorkshopData(payload: {
  mode: WorkshopResetMode;
  pin: string;
  demo_logs: AdminResetLog[];
}) {
  return request<{
    mode: WorkshopResetMode;
    printer_count: number;
    material_count: number;
    order_count: number;
    log_count: number;
    fill_percent: number;
    warehouse: WarehouseCapacity;
  }>("/api/v1/admin/workshop-data/reset", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function createMaterial(payload: {
  code: string;
  name: string;
  material_type: string;
  unit: "kg" | "l";
  brand: string;
  minimum_stock: number;
}) {
  return request<ApiMaterial>("/api/v1/materials", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function requestStorePurchase(payload: {
  code: string;
  name: string;
  material_type: string;
  unit: "kg" | "l";
  brand: string;
  quantity: number;
}) {
  return request<{
    material_name: string;
    requested_quantity: string;
    purchased_quantity: string;
    queued_quantity: string;
    delivery_number: string | null;
    queue_entry_id: number | null;
    warehouse: WarehouseCapacity;
  }>("/api/v1/purchases", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function confirmQueuedPurchase(entryId: number, quantity: number) {
  return request<{
    entry_id: number;
    material_name: string;
    purchased_quantity: string;
    remaining_quantity: string;
    delivery_number: string;
    warehouse: WarehouseCapacity;
  }>(`/api/v1/purchase-queue/${entryId}/confirm`, {
    method: "POST",
    body: JSON.stringify({ quantity }),
  });
}

export function reorderPurchaseQueue(entryIds: number[]) {
  return request<{ items: PurchaseQueueItem[]; warehouse: WarehouseCapacity }>(
    "/api/v1/purchase-queue/order",
    {
      method: "PUT",
      body: JSON.stringify({ entry_ids: entryIds }),
    },
  );
}

export function createSupplier(name: string) {
  return request<ApiSupplier>("/api/v1/suppliers", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function listSuppliers() {
  return request<ApiSupplier[]>("/api/v1/suppliers");
}

export function receiveDelivery(payload: {
  delivery_number: string;
  supplier_id: number;
  items: Array<{
    material_id: number;
    quantity: number;
    unit: "kg" | "l";
    batch_number: string | null;
    recommended_use_by: string | null;
  }>;
}) {
  return request<{ id: number; delivery_number: string; batches: Array<{ id: number }> }>(
    "/api/v1/deliveries",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export function createProductionOrder(payload: {
  model_name: string;
  quantity: number;
  estimated_duration_minutes: number;
  priority: string;
  materials: Array<{ material_id: number; required_quantity: number; unit: "kg" | "l" }>;
}) {
  return request<{
    id: number;
    order_number: string;
    model_name: string;
    quantity: number;
    status: "pending" | "blocked";
    availability: Array<{
      material_id: number;
      material_name: string;
      required_quantity: string;
      available_quantity: string;
      shortage_quantity: string;
      unit: "kg" | "l";
    }>;
    message: string;
  }>("/api/v1/orders", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function confirmBlockedOrder(orderId: number) {
  return request<{ id: number; status: "pending"; message: string }>(
    `/api/v1/orders/${orderId}/confirm`,
    { method: "POST" },
  );
}

export function createPrinter(payload: {
  identifier: string;
  manufacturer: string;
  model: string;
}) {
  return request<ApiPrinter>("/api/v1/printers", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function startPrinterOrder(printerId: number, orderId: number) {
  return request<{ printer: ApiPrinter; order_number: string }>(
    `/api/v1/printers/${printerId}/orders/${orderId}/start`,
    { method: "POST" },
  );
}

export function updatePrinterSpeed(printerId: number, speedPercent: number) {
  return request<ApiPrinter>(`/api/v1/printers/${printerId}/speed`, {
    method: "PUT",
    body: JSON.stringify({ speed_percent: speedPercent }),
  });
}

export function transitionPrinter(printerId: number, action: "pause" | "resume") {
  return request<{ printer: ApiPrinter; order_number: string }>(
    `/api/v1/printers/${printerId}/${action}`,
    { method: "POST" },
  );
}

