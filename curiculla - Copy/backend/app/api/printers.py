from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import (
    MaterialAllocation,
    OrderMaterial,
    Printer,
    PrinterEvent,
    ProductionOrder,
)
from backend.app.services.print_simulation import (
    finish_print_order,
    sync_print_progress,
    sync_printer_telemetry,
)

router = APIRouter(prefix="/api/v1/printers", tags=["printers"])
DbSession = Annotated[Session, Depends(get_db)]
PrinterStatus = Literal["available", "printing", "paused", "maintenance", "offline", "error"]


class PrinterCreate(BaseModel):
    identifier: str = Field(min_length=1, max_length=80)
    manufacturer: str = Field(min_length=1, max_length=120)
    model: str = Field(min_length=1, max_length=120)
    serial_number: str | None = Field(default=None, max_length=120)
    technology: str | None = Field(default=None, max_length=40)


class PrinterSpeedUpdate(BaseModel):
    speed_percent: int = Field(ge=50, le=150, multiple_of=5)


def _serialize_printer(printer: Printer) -> dict:
    return {
        "id": printer.id,
        "identifier": printer.identifier,
        "manufacturer": printer.manufacturer,
        "model": printer.model,
        "serial_number": printer.serial_number,
        "technology": printer.technology,
        "status": printer.status,
        "speed_percent": printer.speed_percent,
        "nozzle_temperature": float(printer.nozzle_temperature),
        "bed_temperature": float(printer.bed_temperature),
        "maintenance_due_at": printer.maintenance_due_at,
        "order_id": printer.current_order.id if printer.current_order else None,
        "order_number": printer.current_order.order_number if printer.current_order else None,
    }


@router.get("")
def list_printers(db: DbSession) -> list[dict]:
    sync_print_progress(db)
    sync_printer_telemetry(db)
    db.commit()
    printers = db.scalars(select(Printer).order_by(Printer.identifier)).all()
    return [_serialize_printer(printer) for printer in printers]


@router.post("", status_code=status.HTTP_201_CREATED)
def create_printer(payload: PrinterCreate, db: DbSession) -> dict:
    printer = Printer(**payload.model_dump())
    db.add(printer)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(status_code=409, detail="Printer identifier already exists") from error
    db.refresh(printer)
    return _serialize_printer(printer)


@router.put("/{printer_id}/speed")
def update_printer_speed(
    printer_id: int, payload: PrinterSpeedUpdate, db: DbSession
) -> dict:
    with db.begin():
        sync_print_progress(db)
        printer = db.scalar(
            select(Printer).where(Printer.id == printer_id).with_for_update()
        )
        if printer is None:
            raise HTTPException(status_code=404, detail="Printer not found")
        printer.speed_percent = payload.speed_percent
        db.flush()
    return _serialize_printer(printer)


@router.post("/{printer_id}/orders/{order_id}/start")
def start_order(printer_id: int, order_id: int, db: DbSession) -> dict:
    with db.begin():
        sync_print_progress(db)
        printer = db.scalar(
            select(Printer).where(Printer.id == printer_id).with_for_update()
        )
        order = db.scalar(
            select(ProductionOrder)
            .where(ProductionOrder.id == order_id)
            .with_for_update()
        )
        if printer is None:
            raise HTTPException(status_code=404, detail="Printer not found")
        if order is None:
            raise HTTPException(status_code=404, detail="Production order not found")
        if printer.status != "available" or printer.current_order is not None:
            raise HTTPException(status_code=409, detail="Printer is not available")
        if order.status != "pending" or order.printer_id is not None:
            raise HTTPException(status_code=409, detail="Order is not waiting for a printer")
        if order.estimated_duration_minutes is None:
            raise HTTPException(
                status_code=409,
                detail="Order requires an estimated print duration before it can start",
            )
        order_materials = db.scalars(
            select(OrderMaterial).where(OrderMaterial.order_id == order.id)
        ).all()
        for order_material in order_materials:
            allocations = db.scalars(
                select(MaterialAllocation).where(
                    MaterialAllocation.order_material_id == order_material.id
                )
            ).all()
            reserved_quantity = sum(
                (
                    allocation.quantity - allocation.consumed_quantity
                    for allocation in allocations
                ),
                Decimal(0),
            )
            required_quantity = (
                order_material.required_quantity - order_material.consumed_quantity
            )
            if reserved_quantity < required_quantity:
                raise HTTPException(
                    status_code=409,
                    detail="Order does not have enough reserved material to start",
                )
        printer.status = "printing"
        order.status = "printing"
        order.printer_id = printer.id
        now = datetime.now(UTC)
        order.started_at = order.started_at or now
        order.last_progress_at = now
        db.add(
            PrinterEvent(
                printer_id=printer.id,
                order_id=order.id,
                event_type="order_started",
                description=f"Печать заказа {order.order_number} начата",
            )
        )
        db.flush()
        db.expire(printer, ["current_order"])
    return {"printer": _serialize_printer(printer), "order_number": order.order_number}


@router.post("/{printer_id}/pause")
def pause_printer(printer_id: int, db: DbSession) -> dict:
    return _transition_print(printer_id, db, action="pause")


@router.post("/{printer_id}/resume")
def resume_printer(printer_id: int, db: DbSession) -> dict:
    return _transition_print(printer_id, db, action="resume")


@router.post("/{printer_id}/complete")
def complete_printer_order(printer_id: int, db: DbSession) -> dict:
    with db.begin():
        sync_print_progress(db)
        printer = db.scalar(
            select(Printer).where(Printer.id == printer_id).with_for_update()
        )
        if printer is None:
            raise HTTPException(status_code=404, detail="Printer not found")
        order = printer.current_order
        if printer.status not in {"printing", "paused"} or order is None:
            raise HTTPException(
                status_code=409,
                detail="Printer has no active order to complete",
            )
        if order.status != printer.status:
            raise HTTPException(
                status_code=409,
                detail="Printer and order statuses are inconsistent",
            )
        order_number = order.order_number
        finish_print_order(db, order, completed_at=datetime.now(UTC))
        db.flush()
        db.expire(printer, ["current_order"])
    return {"printer": _serialize_printer(printer), "order_number": order_number}


def _transition_print(printer_id: int, db: Session, *, action: Literal["pause", "resume"]) -> dict:
    expected_status = "printing" if action == "pause" else "paused"
    next_status = "paused" if action == "pause" else "printing"
    with db.begin():
        sync_print_progress(db)
        printer = db.scalar(
            select(Printer).where(Printer.id == printer_id).with_for_update()
        )
        if printer is None:
            raise HTTPException(status_code=404, detail="Printer not found")
        order = printer.current_order
        if printer.status != expected_status or order is None:
            raise HTTPException(
                status_code=409,
                detail="Printer and assigned order are not in a compatible state",
            )
        if order.status != expected_status:
            raise HTTPException(
                status_code=409,
                detail="Printer and order statuses are inconsistent",
            )
        printer.status = next_status
        order.status = next_status
        order.last_progress_at = (
            datetime.now(UTC) if action == "resume" else None
        )
        db.add(
            PrinterEvent(
                printer_id=printer.id,
                order_id=order.id,
                event_type=f"order_{action}",
                description=f"Заказ {order.order_number}: {next_status}",
            )
        )
        db.flush()
        db.expire(printer, ["current_order"])
    return {"printer": _serialize_printer(printer), "order_number": order.order_number}
