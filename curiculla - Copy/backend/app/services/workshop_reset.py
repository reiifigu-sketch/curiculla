from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from secrets import randbelow
from uuid import uuid4

from sqlalchemy import delete, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from backend import estimate_server
from backend.app.models import (
    Alert,
    Delivery,
    Material,
    MaterialAllocation,
    OrderMaterial,
    Printer,
    PrinterEvent,
    ProductionOrder,
    PurchaseQueueEntry,
    StockBatch,
    StockMovement,
    Supplier,
)
from backend.app.services.print_simulation import get_simulation_settings
from backend.app.services.procurement import lock_warehouse_state, warehouse_summary

DEFAULT_FILL_MIN_PERCENT = 65
DEFAULT_FILL_MAX_PERCENT = 85
DEMO_ORDER_QUANTITY = Decimal("0.240")
DEMO_MATERIALS = (
    ("PLA-DEMO", "PLA Matte", "PLA", "kg", "Bambu Lab", Decimal("2.000")),
    ("PETG-DEMO", "PETG Basic", "PETG", "kg", "Prusament", Decimal("2.000")),
    ("ABS-DEMO", "ABS Pro", "ABS", "kg", "Elegoo", Decimal("2.000")),
)


def _delete_workshop_data(db: Session) -> None:
    for model in (
        PrinterEvent,
        MaterialAllocation,
        StockMovement,
        OrderMaterial,
        PurchaseQueueEntry,
        StockBatch,
        ProductionOrder,
        Printer,
        Alert,
        Delivery,
        Supplier,
        Material,
    ):
        db.execute(delete(model))


def _log_record(
    *,
    timestamp: datetime,
    category: str,
    title: str,
    description: str,
    target: str = "",
) -> dict:
    return {
        "id": str(uuid4()),
        "timestamp": timestamp.isoformat(),
        "kind": "production",
        "category": category,
        "title": title,
        "description": description,
        "actor": "Система · демо-набор",
        "target": target,
        "severity": "info",
    }


def _seed_default_workshop(db: Session) -> tuple[int, int, list[dict]]:
    state = lock_warehouse_state(db)
    capacity = state.capacity_kg
    fill_percent = DEFAULT_FILL_MIN_PERCENT + randbelow(
        DEFAULT_FILL_MAX_PERCENT - DEFAULT_FILL_MIN_PERCENT + 1
    )
    order_consumption = min(DEMO_ORDER_QUANTITY, capacity / 1000).quantize(
        Decimal("0.001")
    )
    if order_consumption <= 0:
        order_consumption = Decimal("0.001")
    target_occupied = (capacity * Decimal(fill_percent) / 100).quantize(
        Decimal("0.001")
    )
    total_received = target_occupied
    first_share = Decimal(25 + randbelow(20))
    second_share = Decimal(25 + randbelow(20))
    quantities = [
        (total_received * first_share / 100).quantize(Decimal("0.001")),
        (total_received * second_share / 100).quantize(Decimal("0.001")),
    ]
    quantities.append(total_received - sum(quantities))
    if any(quantity <= 0 for quantity in quantities):
        raise ValueError("Warehouse capacity is too small for the default dataset")

    supplier = Supplier(name="Демо-поставщик CURICULLA")
    printer = Printer(
        identifier="PR-01",
        manufacturer="Bambu Lab",
        model="X1C",
        technology="FDM",
        status="available",
    )
    db.add_all([supplier, printer])
    db.flush()

    materials: list[Material] = []
    now = datetime.now(UTC)
    demo_logs = [
        _log_record(
            timestamp=now,
            category="demo-printer",
            title="Добавлен демонстрационный принтер PR-01",
            description="Bambu Lab X1C готов к запуску заказа.",
            target="PR-01",
        )
    ]
    for index, (code, name, material_type, unit, brand, minimum_stock) in enumerate(
        DEMO_MATERIALS
    ):
        material = Material(
            code=code,
            name=name,
            material_type=material_type,
            unit=unit,
            brand=brand,
            minimum_stock=minimum_stock,
        )
        db.add(material)
        db.flush()
        delivery = Delivery(
            delivery_number=f"DEMO-IN-{index + 1:03}",
            supplier_id=supplier.id,
            status="received",
            received_at=now,
            notes="Поставка демонстрационного набора",
        )
        db.add(delivery)
        db.flush()
        batch = StockBatch(
            batch_number=f"DEMO-BATCH-{index + 1:03}",
            material_id=material.id,
            delivery_id=delivery.id,
            initial_quantity=quantities[index],
            remaining_quantity=quantities[index],
            unit=unit,
            received_at=now,
            recommended_use_by=date.today() + timedelta(days=180 + index * 30),
            status="available",
        )
        db.add(batch)
        db.flush()
        db.add(
            StockMovement(
                material_id=material.id,
                batch_id=batch.id,
                delivery_id=delivery.id,
                movement_type="incoming",
                quantity_delta=quantities[index],
                unit=unit,
                reason="Начальный остаток демонстрационного набора",
            )
        )
        materials.append(material)
        demo_logs.append(
            _log_record(
                timestamp=now,
                category="demo-material",
                title=f"На склад поступил материал {name}",
                description=f"Начальный остаток: {quantities[index]} {unit}.",
                target=name,
            )
        )

    demo_order = ProductionOrder(
        order_number="CR-DEMO-001",
        model_name="Демо: корпус датчика",
        description="Тестовый заказ для проверки запуска печати.",
        quantity=1,
        estimated_duration_minutes=90,
        priority="high",
        status="pending",
    )
    db.add(demo_order)
    db.flush()
    order_material = OrderMaterial(
        order_id=demo_order.id,
        material_id=materials[0].id,
        required_quantity=order_consumption,
        consumed_quantity=Decimal(0),
        unit="kg",
    )
    db.add(order_material)
    db.flush()
    first_batch = db.scalar(
        select(StockBatch).where(StockBatch.material_id == materials[0].id)
    )
    if first_batch is None:
        raise RuntimeError("Demo stock batch was not created")
    db.add(
        MaterialAllocation(
            order_material_id=order_material.id,
            batch_id=first_batch.id,
            quantity=order_consumption,
            consumed_quantity=Decimal(0),
        )
    )
    demo_logs.append(
        _log_record(
            timestamp=now,
            category="demo-order",
            title=f"Создан заказ {demo_order.order_number}",
            description=(
                f"{demo_order.model_name}; требуется {order_consumption} кг "
                f"{materials[0].name}; материал зарезервирован, заказ ожидает запуска."
            ),
            target=demo_order.order_number,
        )
    )
    return fill_percent, len(materials), demo_logs


def reset_workshop_data(
    db: Session, *, mode: str, replacement_logs: list[dict]
) -> dict:
    previous_logs: list[dict] | None = None
    fill_percent = 0
    material_count = 0
    demo_logs: list[dict] = []
    try:
        with db.begin():
            lock_warehouse_state(db)
            _delete_workshop_data(db)
            get_simulation_settings(db, lock=True).speed_multiplier = 1
            if mode == "default":
                fill_percent, material_count, demo_logs = _seed_default_workshop(db)
            logs = replacement_logs + demo_logs
            previous_logs = estimate_server.replace_logs(logs)
    except SQLAlchemyError:
        if previous_logs is not None:
            estimate_server.replace_logs(previous_logs)
        raise

    summary = warehouse_summary(db)
    return {
        "mode": mode,
        "printer_count": 1 if mode == "default" else 0,
        "material_count": material_count,
        "order_count": 1 if mode == "default" else 0,
        "log_count": len(replacement_logs) + len(demo_logs),
        "fill_percent": fill_percent,
        "warehouse": summary,
    }
