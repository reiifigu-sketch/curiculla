from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from uuid import uuid4

from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from backend.app.models import (
    Delivery,
    Material,
    PurchaseQueueEntry,
    StockBatch,
    StockMovement,
    Supplier,
    WarehouseState,
)
from backend.app.services.alerts import sync_low_stock_alert

DEFAULT_WAREHOUSE_CAPACITY_KG = Decimal(160)
INTERNAL_STORE_NAME = "Магазин CURICULLA"


def lock_warehouse_state(db: Session) -> WarehouseState:
    state = db.scalar(
        select(WarehouseState)
        .where(WarehouseState.id == 1)
        .with_for_update()
    )
    if state is None:
        state = WarehouseState(id=1, capacity_kg=DEFAULT_WAREHOUSE_CAPACITY_KG)
        db.add(state)
        db.flush()
    return state


def warehouse_summary(db: Session) -> dict[str, Decimal]:
    state = db.get(WarehouseState, 1)
    capacity = state.capacity_kg if state else DEFAULT_WAREHOUSE_CAPACITY_KG
    occupied = db.scalar(
        select(
            func.coalesce(
                func.sum(
                    case(
                        (StockBatch.unit == "kg", StockBatch.remaining_quantity),
                        (StockBatch.unit == "g", StockBatch.remaining_quantity / 1000),
                        else_=0,
                    )
                ),
                0,
            )
        )
    )
    occupied_quantity = Decimal(occupied or 0)
    return {
        "capacity_kg": capacity,
        "occupied_kg": occupied_quantity,
        "free_kg": max(Decimal(0), capacity - occupied_quantity),
    }


def get_or_create_catalog_material(
    db: Session,
    *,
    code: str,
    name: str,
    material_type: str,
    unit: str,
    brand: str | None,
) -> Material:
    material = db.scalar(select(Material).where(Material.name == name))
    if material is not None:
        if material.unit != unit or material.material_type != material_type:
            raise ValueError("Material name already exists with a different type or unit")
        return material

    existing_code = db.scalar(select(Material).where(Material.code == code))
    if existing_code is not None:
        raise ValueError("Material code already exists")

    material = Material(
        code=code,
        name=name,
        material_type=material_type,
        unit=unit,
        brand=brand,
        minimum_stock=Decimal(0),
    )
    db.add(material)
    db.flush()
    return material


def record_store_purchase(
    db: Session, material: Material, quantity: Decimal
) -> Delivery:
    supplier = db.scalar(
        select(Supplier).where(Supplier.name == INTERNAL_STORE_NAME)
    )
    if supplier is None:
        supplier = Supplier(name=INTERNAL_STORE_NAME)
        db.add(supplier)
        db.flush()

    received_at = datetime.now(UTC)
    delivery = Delivery(
        delivery_number=f"SHOP-{uuid4().hex[:12].upper()}",
        supplier_id=supplier.id,
        status="received",
        received_at=received_at,
        notes="Покупка из каталога CURICULLA",
    )
    db.add(delivery)
    db.flush()

    batch = StockBatch(
        material_id=material.id,
        delivery_id=delivery.id,
        initial_quantity=quantity,
        remaining_quantity=quantity,
        unit=material.unit,
        received_at=received_at,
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
            quantity_delta=quantity,
            unit=material.unit,
            reason=f"Покупка из магазина {delivery.delivery_number}",
        )
    )
    sync_low_stock_alert(db, material)
    return delivery


def queue_entry_readiness(
    db: Session, entries: list[PurchaseQueueEntry]
) -> dict[int, Decimal]:
    if not entries:
        return {}
    summary = warehouse_summary(db)
    first = entries[0]
    ready_quantity = (
        min(first.remaining_quantity, summary["free_kg"])
        if first.unit == "kg"
        else first.remaining_quantity
    )
    return {entry.id: ready_quantity if entry.id == first.id else Decimal(0) for entry in entries}
