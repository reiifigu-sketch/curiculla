from __future__ import annotations

import asyncio
import logging
import math
from datetime import UTC, datetime, timedelta
from decimal import ROUND_CEILING, ROUND_DOWN, ROUND_HALF_UP, Decimal

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from backend.app.database import SessionLocal
from backend.app.models import (
    Material,
    MaterialAllocation,
    OrderMaterial,
    Printer,
    PrinterEvent,
    PrintSimulationSettings,
    ProductionOrder,
    StockBatch,
    StockMovement,
)
from backend.app.services.alerts import sync_low_stock_alert

STOCK_QUANTUM = Decimal("0.001")
TEMPERATURE_QUANTUM = Decimal("0.1")
AMBIENT_TEMPERATURE = 23.0
logger = logging.getLogger(__name__)


def get_simulation_settings(db: Session, *, lock: bool = False) -> PrintSimulationSettings:
    statement = select(PrintSimulationSettings).where(PrintSimulationSettings.id == 1)
    if lock:
        statement = statement.with_for_update()
    settings = db.scalar(statement)
    if settings is None:
        settings = PrintSimulationSettings(id=1, speed_multiplier=1)
        db.add(settings)
        db.flush()
    return settings


def _utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def printer_temperature_targets(
    *,
    status: str,
    material_type: str | None,
    speed_percent: int,
) -> tuple[float, float]:
    if status != "printing":
        return AMBIENT_TEMPERATURE, AMBIENT_TEMPERATURE

    profiles = {
        "PLA": (210.0, 60.0),
        "PETG": (240.0, 80.0),
        "ABS": (250.0, 100.0),
        "ASA": (250.0, 100.0),
        "TPU": (220.0, 50.0),
    }
    nozzle_base, bed_base = profiles.get((material_type or "").upper(), (210.0, 60.0))
    speed_offset = (speed_percent - 100) / 50
    return (
        nozzle_base + speed_offset * 10,
        bed_base + speed_offset * 5,
    )


def sync_printer_telemetry(
    db: Session, *, now: datetime | None = None
) -> None:
    current_time = _utc(now or datetime.now(UTC))
    settings = get_simulation_settings(db, lock=True)
    printers = db.scalars(
        select(Printer).order_by(Printer.id).with_for_update()
    ).all()
    for printer in printers:
        previous_update = _utc(printer.temperature_updated_at or current_time)
        elapsed_wall_seconds = max(
            0.0, (current_time - previous_update).total_seconds()
        )
        elapsed_seconds = elapsed_wall_seconds * settings.speed_multiplier
        order = printer.current_order
        material_type = None
        if printer.status == "printing" and order is not None:
            material_type = db.scalar(
                select(Material.material_type)
                .join(OrderMaterial, OrderMaterial.material_id == Material.id)
                .where(OrderMaterial.order_id == order.id)
                .order_by(OrderMaterial.material_id)
                .limit(1)
            )
        nozzle_target, bed_target = printer_temperature_targets(
            status=printer.status,
            material_type=material_type,
            speed_percent=printer.speed_percent,
        )
        if elapsed_seconds > 0:
            nozzle_current = float(printer.nozzle_temperature)
            bed_current = float(printer.bed_temperature)
            nozzle_tau = 45 if nozzle_target > nozzle_current else 90
            bed_tau = 180 if bed_target > bed_current else 300
            nozzle_fraction = 1 - math.exp(-elapsed_seconds / nozzle_tau)
            bed_fraction = 1 - math.exp(-elapsed_seconds / bed_tau)
            printer.nozzle_temperature = Decimal(
                str(
                    nozzle_current + (nozzle_target - nozzle_current) * nozzle_fraction
                )
            ).quantize(TEMPERATURE_QUANTUM, rounding=ROUND_HALF_UP)
            printer.bed_temperature = Decimal(
                str(
                    bed_current + (bed_target - bed_current) * bed_fraction
                )
            ).quantize(TEMPERATURE_QUANTUM, rounding=ROUND_HALF_UP)
        printer.temperature_updated_at = current_time


def order_progress(order: ProductionOrder) -> dict[str, int | float | None]:
    duration_seconds = (
        Decimal(order.estimated_duration_minutes * 60)
        if order.estimated_duration_minutes is not None
        else None
    )
    elapsed = Decimal(order.elapsed_seconds or 0)
    if duration_seconds is None or duration_seconds <= 0:
        return {
            "elapsed_seconds": int(elapsed),
            "remaining_seconds": None,
            "progress_percent": 0,
        }
    bounded_elapsed = min(elapsed, duration_seconds)
    remaining = max(Decimal(0), duration_seconds - bounded_elapsed)
    progress = int(
        (bounded_elapsed * 100 / duration_seconds).to_integral_value(
            rounding=ROUND_DOWN
        )
    )
    return {
        "elapsed_seconds": int(bounded_elapsed),
        "remaining_seconds": int(
            remaining.to_integral_value(rounding=ROUND_CEILING)
        ),
        "progress_percent": min(100, progress),
    }


def _consume_allocated_material(
    db: Session,
    order: ProductionOrder,
    *,
    progress_ratio: Decimal,
) -> None:
    touched_material_ids: set[int] = set()
    order_materials = db.scalars(
        select(OrderMaterial)
        .where(OrderMaterial.order_id == order.id)
        .order_by(OrderMaterial.material_id)
        .with_for_update()
    ).all()
    for order_material in order_materials:
        allocations = db.scalars(
            select(MaterialAllocation)
            .where(MaterialAllocation.order_material_id == order_material.id)
            .order_by(MaterialAllocation.batch_id)
            .with_for_update()
        ).all()
        allocated_quantity = sum(
            (allocation.quantity for allocation in allocations),
            Decimal(0),
        )
        if allocated_quantity < order_material.required_quantity:
            raise RuntimeError(
                f"Order {order.order_number} is missing a material reservation"
            )
        for allocation in allocations:
            target_consumed = (
                allocation.quantity
                if progress_ratio >= 1
                else (allocation.quantity * progress_ratio).quantize(
                    STOCK_QUANTUM, rounding=ROUND_DOWN
                )
            )
            delta = target_consumed - allocation.consumed_quantity
            if delta <= 0:
                continue
            batch = db.scalar(
                select(StockBatch)
                .where(StockBatch.id == allocation.batch_id)
                .with_for_update()
            )
            if batch is None or batch.remaining_quantity < delta:
                raise RuntimeError(
                    f"Reserved batch quantity is inconsistent for order {order.order_number}"
                )
            batch.remaining_quantity -= delta
            if batch.remaining_quantity == 0:
                batch.status = "depleted"
            allocation.consumed_quantity = target_consumed
            order_material.consumed_quantity += delta
            db.add(
                StockMovement(
                    material_id=order_material.material_id,
                    batch_id=batch.id,
                    order_id=order.id,
                    movement_type="consumption",
                    quantity_delta=-delta,
                    unit=order_material.unit,
                    reason=f"Печать заказа {order.order_number}",
                )
            )
            touched_material_ids.add(order_material.material_id)
        if progress_ratio >= 1:
            order_material.consumed_quantity = order_material.required_quantity
    for material_id in touched_material_ids:
        material = db.get(Material, material_id)
        if material is not None:
            sync_low_stock_alert(db, material)


def finish_print_order(
    db: Session,
    order: ProductionOrder,
    *,
    completed_at: datetime,
    automatic: bool = False,
) -> None:
    _consume_allocated_material(db, order, progress_ratio=Decimal(1))
    if order.estimated_duration_minutes is not None:
        order.elapsed_seconds = Decimal(order.estimated_duration_minutes * 60)
    order.status = "completed"
    order.completed_at = completed_at
    order.last_progress_at = None
    printer_id = order.printer_id
    order.printer_id = None
    if printer_id is None:
        return
    printer = db.scalar(
        select(Printer).where(Printer.id == printer_id).with_for_update()
    )
    if printer is not None:
        printer.status = "available"
        db.add(
            PrinterEvent(
                printer_id=printer.id,
                order_id=order.id,
                event_type="order_completed",
                description=(
                    f"Заказ {order.order_number} завершён автоматически"
                    if automatic
                    else f"Заказ {order.order_number} завершён"
                ),
                created_at=completed_at,
            )
        )
        db.flush()
        db.expire(printer, ["current_order"])


def sync_print_progress(
    db: Session, *, now: datetime | None = None
) -> None:
    current_time = _utc(now or datetime.now(UTC))
    settings = get_simulation_settings(db, lock=True)
    multiplier = Decimal(settings.speed_multiplier)
    orders = db.scalars(
        select(ProductionOrder)
        .where(ProductionOrder.status == "printing")
        .order_by(ProductionOrder.id)
        .with_for_update()
    ).all()
    for order in orders:
        if order.estimated_duration_minutes is None:
            continue
        printer = db.get(Printer, order.printer_id) if order.printer_id else None
        order_multiplier = multiplier * Decimal(
            printer.speed_percent if printer is not None else 100
        ) / Decimal(100)
        previous_update = _utc(order.last_progress_at or current_time)
        elapsed_wall_seconds = max(
            Decimal(0),
            Decimal(str((current_time - previous_update).total_seconds())),
        )
        duration_seconds = Decimal(order.estimated_duration_minutes * 60)
        previous_elapsed = Decimal(order.elapsed_seconds or 0)
        next_elapsed = min(
            duration_seconds,
            previous_elapsed + elapsed_wall_seconds * order_multiplier,
        )
        order.elapsed_seconds = next_elapsed.quantize(STOCK_QUANTUM)
        progress_ratio = order.elapsed_seconds / duration_seconds
        _consume_allocated_material(
            db,
            order,
            progress_ratio=progress_ratio,
        )
        if next_elapsed >= duration_seconds:
            seconds_to_finish = max(
                Decimal(0),
                (duration_seconds - previous_elapsed) / order_multiplier,
            )
            completed_at = previous_update + timedelta(
                seconds=float(seconds_to_finish)
            )
            finish_print_order(
                db,
                order,
                completed_at=completed_at,
                automatic=True,
            )
        else:
            order.last_progress_at = current_time


def estimated_finish_at(
    order: ProductionOrder,
    *,
    speed_multiplier: int,
    printer_speed_percent: int = 100,
    now: datetime | None = None,
) -> datetime | None:
    if order.status != "printing" or order.estimated_duration_minutes is None:
        return None
    remaining_seconds = order_progress(order)["remaining_seconds"]
    if remaining_seconds is None:
        return None
    current_time = _utc(now or datetime.now(UTC))
    effective_multiplier = (
        Decimal(speed_multiplier)
        * Decimal(printer_speed_percent)
        / Decimal(100)
    )
    return current_time + timedelta(
        seconds=float(Decimal(remaining_seconds) / effective_multiplier)
    )


def _sync_worker_once() -> None:
    with SessionLocal() as db, db.begin():
        sync_print_progress(db)
        sync_printer_telemetry(db)


async def run_print_simulation_worker() -> None:
    while True:
        try:
            await asyncio.to_thread(_sync_worker_once)
        except (SQLAlchemyError, RuntimeError):
            logger.exception("Print simulation progress update failed")
        await asyncio.sleep(1)
