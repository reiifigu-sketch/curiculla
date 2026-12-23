from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import (
    Material,
    MaterialAllocation,
    OrderMaterial,
    Printer,
    ProductionOrder,
    PurchaseQueueEntry,
)
from backend.app.services.print_simulation import (
    estimated_finish_at,
    get_simulation_settings,
    order_progress,
    sync_print_progress,
    sync_printer_telemetry,
)
from backend.app.services.procurement import queue_entry_readiness, warehouse_summary
from backend.app.services.stock import material_stock_totals

router = APIRouter(prefix="/api/v1/simulation", tags=["print simulation"])
DbSession = Annotated[Session, Depends(get_db)]
PrintSpeed = Literal[1, 2, 5, 10, 25, 50, 60, 100, 120, 150, 180, 200]


class PrintSpeedUpdate(BaseModel):
    speed_multiplier: PrintSpeed


def _state_response(
    db: Session,
) -> dict:
    settings = get_simulation_settings(db, lock=True)
    orders = db.scalars(
        select(ProductionOrder)
        .order_by(ProductionOrder.created_at.desc(), ProductionOrder.id.desc())
        .limit(500)
    ).all()
    printers = db.scalars(select(Printer).order_by(Printer.identifier)).all()
    printer_speed_by_id = {
        printer.id: printer.speed_percent for printer in printers
    }
    materials = db.scalars(
        select(Material).where(Material.is_active.is_(True)).order_by(Material.id)
    ).all()
    queue_entries = db.scalars(
        select(PurchaseQueueEntry)
        .where(PurchaseQueueEntry.status == "queued")
        .order_by(PurchaseQueueEntry.priority, PurchaseQueueEntry.id)
    ).all()
    queue_readiness = queue_entry_readiness(db, queue_entries)
    now = datetime.now(UTC)
    order_states = []
    for order in orders:
        order_material_states = []
        order_materials = db.scalars(
            select(OrderMaterial)
            .where(OrderMaterial.order_id == order.id)
            .order_by(OrderMaterial.material_id)
        ).all()
        for order_material in order_materials:
            allocations = db.scalars(
                select(MaterialAllocation).where(
                    MaterialAllocation.order_material_id == order_material.id
                )
            ).all()
            order_material_states.append(
                {
                    "material_id": order_material.material_id,
                    "consumed_quantity": order_material.consumed_quantity,
                    "reserved_quantity": sum(
                        (
                            allocation.quantity - allocation.consumed_quantity
                            for allocation in allocations
                        ),
                        Decimal(0),
                    ),
                }
            )
        order_states.append(
            {
                "id": order.id,
                "order_number": order.order_number,
                "model_name": order.model_name,
                "status": order.status,
                "printer_id": order.printer_id,
                "completed_at": order.completed_at,
                "estimated_duration_minutes": order.estimated_duration_minutes,
                **order_progress(order),
                "estimated_finish_at": estimated_finish_at(
                    order,
                    speed_multiplier=settings.speed_multiplier,
                    printer_speed_percent=printer_speed_by_id.get(
                        order.printer_id, 100
                    ),
                    now=now,
                ),
                "materials": order_material_states,
            }
        )

    material_states = []
    for material in materials:
        total, available = material_stock_totals(db, material)
        material_states.append(
            {
                "id": material.id,
                "total_stock": total,
                "available_stock": available,
            }
        )

    queue_items = []
    for entry in queue_entries:
        material = db.get(Material, entry.material_id)
        if material is None:
            continue
        queue_items.append(
            {
                "id": entry.id,
                "material_id": entry.material_id,
                "material_name": material.name,
                "material_type": material.material_type,
                "brand": material.brand,
                "unit": entry.unit,
                "requested_quantity": entry.requested_quantity,
                "remaining_quantity": entry.remaining_quantity,
                "ready_quantity": queue_readiness.get(entry.id, Decimal(0)),
                "priority": entry.priority,
                "created_at": entry.created_at,
            }
        )

    return {
        "speed_multiplier": settings.speed_multiplier,
        "orders": order_states,
        "printers": [
            {
                "id": printer.id,
                "identifier": printer.identifier,
                "status": printer.status,
                "order_id": (
                    printer.current_order.id if printer.current_order else None
                ),
                "speed_percent": printer.speed_percent,
                "nozzle_temperature": float(printer.nozzle_temperature),
                "bed_temperature": float(printer.bed_temperature),
            }
            for printer in printers
        ],
        "materials": material_states,
        "purchase_queue": {
            "items": queue_items,
            "warehouse": warehouse_summary(db),
        },
    }


@router.get("/state")
def get_simulation_state(db: DbSession) -> dict:
    with db.begin():
        sync_print_progress(db)
        sync_printer_telemetry(db)
        response = _state_response(db)
    return response


@router.put("/speed")
def update_print_speed(payload: PrintSpeedUpdate, db: DbSession) -> dict[str, int]:
    with db.begin():
        sync_print_progress(db)
        settings = get_simulation_settings(db, lock=True)
        settings.speed_multiplier = payload.speed_multiplier
    return {"speed_multiplier": payload.speed_multiplier}
