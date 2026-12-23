from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Annotated
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import (
    Material,
    MaterialAllocation,
    OrderMaterial,
    Printer,
    ProductionOrder,
    StockBatch,
)
from backend.app.services.alerts import sync_low_stock_alert
from backend.app.services.print_simulation import (
    estimated_finish_at,
    get_simulation_settings,
    order_progress,
    sync_print_progress,
)
from backend.app.services.stock import (
    available_batch_quantity,
    reserved_quantities_by_batch,
)

router = APIRouter(prefix="/api/v1", tags=["production orders"])
DbSession = Annotated[Session, Depends(get_db)]


class OrderMaterialRequest(BaseModel):
    material_id: int = Field(gt=0)
    required_quantity: Decimal = Field(gt=0, max_digits=14, decimal_places=3)
    unit: str = Field(min_length=1, max_length=16)


class ProductionOrderCreate(BaseModel):
    model_name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=4000)
    quantity: int = Field(default=1, ge=1, le=10000)
    estimated_duration_minutes: int | None = Field(default=None, gt=0)
    priority: str = Field(default="normal", max_length=24)
    materials: list[OrderMaterialRequest] = Field(min_length=1, max_length=50)


def _lock_eligible_batches(db: Session, material_id: int) -> list[StockBatch]:
    today = date.today()
    statement = (
        select(StockBatch)
        .where(
            StockBatch.material_id == material_id,
            StockBatch.status == "available",
            StockBatch.remaining_quantity > 0,
            or_(
                StockBatch.recommended_use_by.is_(None),
                StockBatch.recommended_use_by >= today,
            ),
        )
        .order_by(
            StockBatch.recommended_use_by.asc().nulls_last(),
            StockBatch.received_at,
            StockBatch.id,
        )
        .with_for_update()
    )
    return list(db.scalars(statement).all())


def _get_availability(
    requested: OrderMaterialRequest,
    material: Material,
    batches: list[StockBatch],
    reserved_by_batch: dict[int, Decimal],
) -> dict:
    available = sum(
        (available_batch_quantity(batch, reserved_by_batch) for batch in batches),
        Decimal(0),
    )
    shortage = max(Decimal(0), requested.required_quantity - available)
    return {
        "material_id": material.id,
        "material_name": material.name,
        "required_quantity": requested.required_quantity,
        "available_quantity": available,
        "shortage_quantity": shortage,
        "unit": material.unit,
    }


def _reserve_material(
    db: Session,
    order_material: OrderMaterial,
    batches: list[StockBatch],
    reserved_by_batch: dict[int, Decimal],
) -> list[dict]:
    remaining = order_material.required_quantity
    allocations = []
    for batch in batches:
        if remaining <= 0:
            break
        reserved = min(
            available_batch_quantity(batch, reserved_by_batch),
            remaining,
        )
        if reserved <= 0:
            continue
        allocation = MaterialAllocation(
            order_material_id=order_material.id,
            batch_id=batch.id,
            quantity=reserved,
            consumed_quantity=Decimal(0),
        )
        db.add(allocation)
        allocations.append(
            {
                "material_id": order_material.material_id,
                "batch_id": batch.id,
                "batch_number": batch.batch_number,
                "quantity": reserved,
                "unit": batch.unit,
            }
        )
        reserved_by_batch[batch.id] = (
            reserved_by_batch.get(batch.id, Decimal(0)) + reserved
        )
        remaining -= reserved
    if remaining > 0:
        raise RuntimeError("Locked batch quantities changed during material reservation")
    return allocations


def _persist_order(
    db: Session,
    payload: ProductionOrderCreate,
    *,
    order: ProductionOrder | None = None,
) -> tuple[ProductionOrder, list[dict], list[dict]]:
    requested_material_ids = [item.material_id for item in payload.materials]
    if len(set(requested_material_ids)) != len(requested_material_ids):
        raise HTTPException(
            status_code=422, detail="A material may only appear once per order"
        )

    materials = db.scalars(
        select(Material)
        .where(Material.id.in_(requested_material_ids), Material.is_active.is_(True))
        .order_by(Material.id)
    ).all()
    materials_by_id = {material.id: material for material in materials}
    if len(materials_by_id) != len(requested_material_ids):
        raise HTTPException(
            status_code=422, detail="One or more active materials were not found"
        )
    for item in payload.materials:
        if materials_by_id[item.material_id].unit != item.unit:
            raise HTTPException(
                status_code=422,
                detail=f"Unit does not match material {materials_by_id[item.material_id].name}",
            )

    batches_by_material = {
        material_id: _lock_eligible_batches(db, material_id)
        for material_id in sorted(requested_material_ids)
    }
    reserved_by_batch = reserved_quantities_by_batch(
        db,
        {
            batch.id
            for batches in batches_by_material.values()
            for batch in batches
        },
    )
    availability = [
        _get_availability(
            item,
            materials_by_id[item.material_id],
            batches_by_material[item.material_id],
            reserved_by_batch,
        )
        for item in payload.materials
    ]
    shortages = [item for item in availability if item["shortage_quantity"] > 0]

    if order is None:
        order = ProductionOrder(
            order_number=f"CR-{uuid4().hex[:10].upper()}",
            model_name=payload.model_name,
            description=payload.description,
            quantity=payload.quantity,
            estimated_duration_minutes=payload.estimated_duration_minutes,
            priority=payload.priority,
            status="blocked" if shortages else "pending",
        )
        db.add(order)
        db.flush()

    existing_order_materials = {}
    if order.id is not None:
        existing_order_materials = {
            item.material_id: item
            for item in db.scalars(
                select(OrderMaterial).where(OrderMaterial.order_id == order.id)
            ).all()
        }
    order_materials = []
    for item in payload.materials:
        order_material = existing_order_materials.get(item.material_id)
        if order_material is None:
            order_material = OrderMaterial(
                order_id=order.id,
                material_id=item.material_id,
                required_quantity=item.required_quantity,
                consumed_quantity=0,
                unit=item.unit,
            )
            db.add(order_material)
        else:
            order_material.required_quantity = item.required_quantity
            order_material.unit = item.unit
        order_materials.append(order_material)
    db.flush()

    allocations = []
    if not shortages:
        order.status = "pending"
        for order_material in order_materials:
            allocations.extend(
                _reserve_material(
                    db,
                    order_material,
                    batches_by_material[order_material.material_id],
                    reserved_by_batch,
                )
            )
        db.flush()
        for order_material in order_materials:
            sync_low_stock_alert(db, materials_by_id[order_material.material_id])
    return order, availability, allocations


@router.post("/orders", status_code=status.HTTP_201_CREATED)
def create_order(payload: ProductionOrderCreate, db: DbSession) -> dict:
    try:
        with db.begin():
            order, availability, allocations = _persist_order(db, payload)
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(status_code=409, detail="Could not save production order") from error
    return {
        "id": order.id,
        "order_number": order.order_number,
        "model_name": order.model_name,
        "quantity": order.quantity,
        "status": order.status,
        "availability": availability,
        "allocations": allocations,
        "message": (
            "Недостаточно материала; запрос сохранён в стоп-листе без списания."
            if order.status == "blocked"
            else "Заказ подтверждён; материал зарезервирован по FEFO."
        ),
    }


@router.post("/orders/{order_id}/confirm")
def confirm_blocked_order(order_id: int, db: DbSession) -> dict:
    try:
        with db.begin():
            order = db.scalar(
                select(ProductionOrder)
                .where(ProductionOrder.id == order_id)
                .with_for_update()
            )
            if order is None:
                raise HTTPException(status_code=404, detail="Production order not found")
            if order.status != "blocked":
                raise HTTPException(
                    status_code=409,
                    detail="Only a blocked order can be confirmed",
                )
            order_materials = db.scalars(
                select(OrderMaterial)
                .where(OrderMaterial.order_id == order.id)
                .order_by(OrderMaterial.material_id)
            ).all()
            payload = ProductionOrderCreate(
                model_name=order.model_name,
                description=order.description,
                quantity=order.quantity,
                estimated_duration_minutes=order.estimated_duration_minutes,
                priority=order.priority,
                materials=[
                    OrderMaterialRequest(
                        material_id=item.material_id,
                        required_quantity=item.required_quantity,
                        unit=item.unit,
                    )
                    for item in order_materials
                ],
            )
            order, availability, allocations = _persist_order(
                db, payload, order=order
            )
            if any(item["shortage_quantity"] > 0 for item in availability):
                raise HTTPException(
                    status_code=409,
                    detail=jsonable_encoder(
                        {
                            "message": "Недостаточно материала",
                            "availability": availability,
                        }
                    ),
                )
            if order.estimated_duration_minutes is None:
                raise HTTPException(
                    status_code=409,
                    detail="Order requires an estimated print duration before it can be confirmed",
                )
    except HTTPException:
        raise
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(status_code=409, detail="Could not confirm production order") from error
    return {
        "id": order.id,
        "order_number": order.order_number,
        "status": order.status,
        "availability": availability,
        "allocations": allocations,
        "message": "Заказ подтверждён; материал зарезервирован по FEFO.",
    }


def _reserved_order_quantity(db: Session, order_material: OrderMaterial) -> Decimal:
    allocations = db.scalars(
        select(MaterialAllocation).where(
            MaterialAllocation.order_material_id == order_material.id
        )
    ).all()
    return sum(
        (
            allocation.quantity - allocation.consumed_quantity
            for allocation in allocations
        ),
        Decimal(0),
    )


@router.get("/orders")
def list_orders(
    db: DbSession,
    order_status: str | None = Query(default=None, alias="status"),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[dict]:
    sync_print_progress(db)
    db.commit()
    settings = get_simulation_settings(db)
    db.commit()
    now = datetime.now(UTC)
    statement = select(ProductionOrder).order_by(
        ProductionOrder.created_at.desc(), ProductionOrder.id.desc()
    )
    if order_status is not None:
        statement = statement.where(ProductionOrder.status == order_status)
    statement = statement.limit(limit).offset(offset)
    result = []
    for order in db.scalars(statement).all():
        printer = db.get(Printer, order.printer_id) if order.printer_id else None
        result.append({
            "id": order.id,
            "order_number": order.order_number,
            "model_name": order.model_name,
            "quantity": order.quantity,
            "priority": order.priority,
            "status": order.status,
            "printer_id": order.printer_id,
            "created_at": order.created_at,
            "completed_at": order.completed_at,
            "estimated_duration_minutes": order.estimated_duration_minutes,
            **order_progress(order),
            "estimated_finish_at": estimated_finish_at(
                order,
                speed_multiplier=settings.speed_multiplier,
                printer_speed_percent=(
                    printer.speed_percent if printer is not None else 100
                ),
                now=now,
            ),
            "materials": [
                {
                    "material_id": item.material_id,
                    "material_name": material.name,
                    "required_quantity": item.required_quantity,
                    "consumed_quantity": item.consumed_quantity,
                    "reserved_quantity": _reserved_order_quantity(db, item),
                    "unit": item.unit,
                }
                for item in db.scalars(
                    select(OrderMaterial).where(OrderMaterial.order_id == order.id)
                ).all()
                if (material := db.get(Material, item.material_id)) is not None
            ],
        })
    return result


@router.get("/stop-list")
def get_stop_list(db: DbSession) -> list[dict]:
    blocked_orders = db.scalars(
        select(ProductionOrder)
        .where(ProductionOrder.status == "blocked")
        .order_by(ProductionOrder.created_at, ProductionOrder.id)
    ).all()
    stop_list = []
    for order in blocked_orders:
        order_materials = db.scalars(
            select(OrderMaterial).where(OrderMaterial.order_id == order.id)
        ).all()
        missing_materials = []
        for item in order_materials:
            material = db.get(Material, item.material_id)
            if material is None:
                continue
            batches = db.scalars(
                select(StockBatch).where(StockBatch.material_id == material.id)
            ).all()
            reserved_by_batch = reserved_quantities_by_batch(
                db, {batch.id for batch in batches}
            )
            today = date.today()
            available = sum(
                (
                    available_batch_quantity(batch, reserved_by_batch)
                    for batch in batches
                    if batch.status == "available"
                    and batch.remaining_quantity > 0
                    and (
                        batch.recommended_use_by is None
                        or batch.recommended_use_by >= today
                    )
                ),
                Decimal(0),
            )
            shortage = max(Decimal(0), item.required_quantity - available)
            if shortage > 0:
                missing_materials.append(
                    {
                        "material_id": material.id,
                        "material_name": material.name,
                        "required_quantity": item.required_quantity,
                        "available_quantity": available,
                        "shortage_quantity": shortage,
                        "unit": material.unit,
                    }
                )
        if missing_materials:
            stop_list.append(
                {
                    "order_id": order.id,
                    "order_number": order.order_number,
                    "model_name": order.model_name,
                    "missing_materials": missing_materials,
                }
            )
    return stop_list

