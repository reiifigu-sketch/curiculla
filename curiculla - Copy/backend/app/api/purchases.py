from __future__ import annotations

from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import Material, PurchaseQueueEntry
from backend.app.services.procurement import (
    get_or_create_catalog_material,
    lock_warehouse_state,
    queue_entry_readiness,
    record_store_purchase,
    warehouse_summary,
)

router = APIRouter(prefix="/api/v1", tags=["purchases"])
DbSession = Annotated[Session, Depends(get_db)]
ShopUnit = Literal["kg", "l"]
ShopMaterialType = Literal["PLA", "PETG", "ABS", "Resin", "Other"]


class StorePurchaseCreate(BaseModel):
    code: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=160)
    material_type: ShopMaterialType
    unit: ShopUnit
    brand: str | None = Field(default=None, max_length=120)
    quantity: Decimal = Field(gt=0, max_digits=14, decimal_places=3)


class PurchaseQueueReorder(BaseModel):
    entry_ids: list[int] = Field(max_length=500)


class PurchaseQueueConfirm(BaseModel):
    quantity: Decimal | None = Field(default=None, gt=0, max_digits=14, decimal_places=3)


def _serialize_queue(db: Session) -> dict:
    entries = db.scalars(
        select(PurchaseQueueEntry)
        .where(PurchaseQueueEntry.status == "queued")
        .order_by(PurchaseQueueEntry.priority, PurchaseQueueEntry.id)
    ).all()
    readiness = queue_entry_readiness(db, entries)
    items = []
    for entry in entries:
        material = db.get(Material, entry.material_id)
        if material is None:
            continue
        items.append(
            {
                "id": entry.id,
                "material_id": material.id,
                "material_name": material.name,
                "material_type": material.material_type,
                "brand": material.brand,
                "unit": entry.unit,
                "requested_quantity": entry.requested_quantity,
                "remaining_quantity": entry.remaining_quantity,
                "ready_quantity": readiness.get(entry.id, Decimal(0)),
                "priority": entry.priority,
                "created_at": entry.created_at,
            }
        )
    return {"items": items, "warehouse": warehouse_summary(db)}


@router.get("/warehouse/capacity")
def get_warehouse_capacity(db: DbSession) -> dict:
    return warehouse_summary(db)


@router.get("/purchase-queue")
def get_purchase_queue(db: DbSession) -> dict:
    return _serialize_queue(db)


@router.post("/purchases", status_code=status.HTTP_201_CREATED)
def request_store_purchase(payload: StorePurchaseCreate, db: DbSession) -> dict:
    with db.begin():
        lock_warehouse_state(db)
        try:
            material = get_or_create_catalog_material(
                db,
                code=payload.code,
                name=payload.name,
                material_type=payload.material_type,
                unit=payload.unit,
                brand=payload.brand,
            )
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

        pending_entries = db.scalars(
            select(PurchaseQueueEntry)
            .where(PurchaseQueueEntry.status == "queued")
            .order_by(PurchaseQueueEntry.priority, PurchaseQueueEntry.id)
            .with_for_update()
        ).all()
        summary = warehouse_summary(db)
        immediate_quantity = (
            min(payload.quantity, summary["free_kg"])
            if payload.unit == "kg" and not pending_entries
            else Decimal(0) if payload.unit == "kg" else payload.quantity
        )
        queued_quantity = payload.quantity - immediate_quantity
        delivery = (
            record_store_purchase(db, material, immediate_quantity)
            if immediate_quantity > 0
            else None
        )
        queue_entry_id = None
        if queued_quantity > 0:
            next_priority = max(
                (entry.priority for entry in pending_entries), default=-1
            ) + 1
            entry = PurchaseQueueEntry(
                material_id=material.id,
                requested_quantity=queued_quantity,
                remaining_quantity=queued_quantity,
                unit=payload.unit,
                priority=next_priority,
                status="queued",
            )
            db.add(entry)
            db.flush()
            queue_entry_id = entry.id

    return {
        "material_id": material.id,
        "material_name": material.name,
        "requested_quantity": payload.quantity,
        "purchased_quantity": immediate_quantity,
        "queued_quantity": queued_quantity,
        "delivery_number": delivery.delivery_number if delivery else None,
        "queue_entry_id": queue_entry_id,
        "warehouse": warehouse_summary(db),
    }


@router.put("/purchase-queue/order")
def reorder_purchase_queue(payload: PurchaseQueueReorder, db: DbSession) -> dict:
    with db.begin():
        entries = db.scalars(
            select(PurchaseQueueEntry)
            .where(PurchaseQueueEntry.status == "queued")
            .order_by(PurchaseQueueEntry.priority, PurchaseQueueEntry.id)
            .with_for_update()
        ).all()
        existing_ids = {entry.id for entry in entries}
        if len(payload.entry_ids) != len(existing_ids) or set(payload.entry_ids) != existing_ids:
            raise HTTPException(
                status_code=422,
                detail="Queue order must include every active entry exactly once",
            )
        entries_by_id = {entry.id: entry for entry in entries}
        for priority, entry_id in enumerate(payload.entry_ids):
            entries_by_id[entry_id].priority = priority
    return _serialize_queue(db)


@router.post("/purchase-queue/{entry_id}/confirm")
def confirm_queued_purchase(
    entry_id: int,
    payload: PurchaseQueueConfirm,
    db: DbSession,
) -> dict:
    with db.begin():
        lock_warehouse_state(db)
        entry = db.scalar(
            select(PurchaseQueueEntry)
            .where(
                PurchaseQueueEntry.id == entry_id,
                PurchaseQueueEntry.status == "queued",
            )
            .with_for_update()
        )
        if entry is None:
            raise HTTPException(status_code=404, detail="Queued purchase not found")
        first_entry = db.scalar(
            select(PurchaseQueueEntry)
            .where(PurchaseQueueEntry.status == "queued")
            .order_by(PurchaseQueueEntry.priority, PurchaseQueueEntry.id)
            .with_for_update()
            .limit(1)
        )
        if first_entry is None or first_entry.id != entry.id:
            raise HTTPException(
                status_code=409,
                detail="Only the highest-priority purchase can be confirmed",
            )

        summary = warehouse_summary(db)
        ready_quantity = (
            min(entry.remaining_quantity, summary["free_kg"])
            if entry.unit == "kg"
            else entry.remaining_quantity
        )
        purchase_quantity = payload.quantity or ready_quantity
        if purchase_quantity <= 0 or purchase_quantity > ready_quantity:
            raise HTTPException(
                status_code=409,
                detail={
                    "message": "Requested purchase quantity does not fit the free warehouse capacity",
                    "ready_quantity": str(ready_quantity),
                    "unit": entry.unit,
                },
            )
        material = db.get(Material, entry.material_id)
        if material is None:
            raise HTTPException(status_code=409, detail="Queued material no longer exists")
        delivery = record_store_purchase(db, material, purchase_quantity)
        entry.remaining_quantity -= purchase_quantity
        if entry.remaining_quantity == 0:
            entry.status = "completed"
        db.flush()

    return {
        "entry_id": entry.id,
        "material_name": material.name,
        "purchased_quantity": purchase_quantity,
        "remaining_quantity": entry.remaining_quantity,
        "delivery_number": delivery.delivery_number,
        "warehouse": warehouse_summary(db),
    }
