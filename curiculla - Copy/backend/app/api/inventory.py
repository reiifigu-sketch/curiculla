from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import (
    Delivery,
    Material,
    StockBatch,
    StockMovement,
    Supplier,
)
from backend.app.services.alerts import sync_batch_expiry_alert, sync_low_stock_alert
from backend.app.services.procurement import lock_warehouse_state, warehouse_summary
from backend.app.services.stock import material_stock_totals

router = APIRouter(prefix="/api/v1", tags=["inventory"])
DbSession = Annotated[Session, Depends(get_db)]
MaterialUnit = Literal["kg", "g", "l", "ml", "pcs"]
MaterialType = Literal["PLA", "PETG", "ABS", "Resin", "Other"]


class MaterialCreate(BaseModel):
    code: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=160)
    material_type: MaterialType
    unit: MaterialUnit
    brand: str | None = Field(default=None, max_length=120)
    minimum_stock: Decimal = Field(default=Decimal(0), ge=0, max_digits=14, decimal_places=3)
    description: str | None = Field(default=None, max_length=4000)


class MaterialResponse(BaseModel):
    id: int
    code: str
    name: str
    material_type: str
    unit: str
    brand: str | None
    minimum_stock: Decimal
    total_stock: Decimal
    available_stock: Decimal


class SupplierCreate(BaseModel):
    name: str = Field(min_length=1, max_length=180)
    email: str | None = Field(default=None, max_length=254)
    phone: str | None = Field(default=None, max_length=40)
    address: str | None = Field(default=None, max_length=300)
    notes: str | None = Field(default=None, max_length=4000)


class SupplierResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    email: str | None
    phone: str | None
    address: str | None
    notes: str | None
    is_active: bool


class DeliveryLineCreate(BaseModel):
    material_id: int = Field(gt=0)
    quantity: Decimal = Field(gt=0, max_digits=14, decimal_places=3)
    unit: MaterialUnit
    batch_number: str | None = Field(default=None, max_length=100)
    recommended_use_by: date | None = None


class DeliveryCreate(BaseModel):
    delivery_number: str = Field(min_length=1, max_length=80)
    supplier_id: int = Field(gt=0)
    received_at: datetime | None = None
    notes: str | None = Field(default=None, max_length=4000)
    items: list[DeliveryLineCreate] = Field(min_length=1, max_length=100)


class BatchResponse(BaseModel):
    id: int
    batch_number: str | None
    material_id: int
    material_name: str
    delivery_id: int
    quantity: Decimal
    unit: str
    received_at: datetime
    recommended_use_by: date | None
    status: str


class InventoryDomainError(Exception):
    def __init__(self, message: str, status_code: int = 400) -> None:
        self.message = message
        self.status_code = status_code


def _material_availability(
    db: Session, material: Material
) -> tuple[Decimal, Decimal]:
    return material_stock_totals(db, material)


@router.post(
    "/materials",
    response_model=MaterialResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_material(payload: MaterialCreate, db: DbSession) -> MaterialResponse:
    material = Material(**payload.model_dump())
    db.add(material)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Material code or name already exists",
        ) from error
    db.refresh(material)
    return MaterialResponse(
        id=material.id,
        code=material.code,
        name=material.name,
        material_type=material.material_type,
        unit=material.unit,
        brand=material.brand,
        minimum_stock=material.minimum_stock,
        total_stock=Decimal(0),
        available_stock=Decimal(0),
    )


@router.get("/materials", response_model=list[MaterialResponse])
def list_materials(db: DbSession) -> list[MaterialResponse]:
    materials = db.scalars(
        select(Material).where(Material.is_active.is_(True)).order_by(Material.name)
    ).all()
    return [
        MaterialResponse(
            id=material.id,
            code=material.code,
            name=material.name,
            material_type=material.material_type,
            unit=material.unit,
            brand=material.brand,
            minimum_stock=material.minimum_stock,
            total_stock=(stock := _material_availability(db, material))[0],
            available_stock=stock[1],
        )
        for material in materials
    ]


@router.post(
    "/suppliers",
    response_model=SupplierResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_supplier(payload: SupplierCreate, db: DbSession) -> SupplierResponse:
    supplier = Supplier(**payload.model_dump())
    db.add(supplier)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Supplier name already exists",
        ) from error
    db.refresh(supplier)
    return SupplierResponse.model_validate(supplier)


@router.get("/suppliers", response_model=list[SupplierResponse])
def list_suppliers(db: DbSession) -> list[SupplierResponse]:
    suppliers = db.scalars(
        select(Supplier)
        .where(Supplier.is_active.is_(True))
        .order_by(Supplier.name)
    ).all()
    return [SupplierResponse.model_validate(supplier) for supplier in suppliers]


@router.post(
    "/deliveries",
    status_code=status.HTTP_201_CREATED,
)
def receive_delivery(payload: DeliveryCreate, db: DbSession) -> dict:
    lock_warehouse_state(db)
    incoming_weight = sum(
        (
            item.quantity if item.unit == "kg" else item.quantity / 1000
            for item in payload.items
            if item.unit in {"kg", "g"}
        ),
        Decimal(0),
    )
    warehouse = warehouse_summary(db)
    if incoming_weight > warehouse["free_kg"]:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "Delivery exceeds the free warehouse capacity",
                "free_kg": str(warehouse["free_kg"]),
                "incoming_kg": str(incoming_weight),
            },
        )
    supplier = db.get(Supplier, payload.supplier_id)
    if supplier is None or not supplier.is_active:
        raise HTTPException(status_code=404, detail="Active supplier not found")
    if db.scalar(
        select(Delivery.id).where(Delivery.delivery_number == payload.delivery_number)
    ):
        raise HTTPException(status_code=409, detail="Delivery number already exists")

    material_ids = {item.material_id for item in payload.items}
    materials_by_id = {
        material.id: material
        for material in db.scalars(
            select(Material).where(
                Material.id.in_(material_ids), Material.is_active.is_(True)
            )
        ).all()
    }
    if len(materials_by_id) != len(material_ids):
        raise HTTPException(status_code=422, detail="One or more active materials were not found")
    for item in payload.items:
        if materials_by_id[item.material_id].unit != item.unit:
            raise HTTPException(
                status_code=422,
                detail=f"Unit does not match material {materials_by_id[item.material_id].name}",
            )

    received_at = payload.received_at or datetime.now(UTC)
    delivery = Delivery(
        delivery_number=payload.delivery_number,
        supplier_id=payload.supplier_id,
        status="received",
        received_at=received_at,
        notes=payload.notes,
    )
    try:
        db.add(delivery)
        db.flush()
        created_batches = []
        batch_records = []
        for item in payload.items:
            material = materials_by_id[item.material_id]
            expired = (
                item.recommended_use_by is not None
                and item.recommended_use_by < date.today()
            )
            batch = StockBatch(
                batch_number=item.batch_number,
                material_id=material.id,
                delivery_id=delivery.id,
                initial_quantity=item.quantity,
                remaining_quantity=item.quantity,
                unit=item.unit,
                received_at=received_at,
                recommended_use_by=item.recommended_use_by,
                status="expired" if expired else "available",
            )
            db.add(batch)
            db.flush()
            batch_records.append((batch, material))
            db.add(
                StockMovement(
                    material_id=material.id,
                    batch_id=batch.id,
                    delivery_id=delivery.id,
                    movement_type="incoming",
                    quantity_delta=item.quantity,
                    unit=item.unit,
                    reason=f"Поступление {delivery.delivery_number}",
                )
            )
            created_batches.append(
                {
                    "id": batch.id,
                    "batch_number": batch.batch_number,
                    "material_id": material.id,
                    "material_name": material.name,
                    "quantity": batch.remaining_quantity,
                    "unit": batch.unit,
                    "recommended_use_by": batch.recommended_use_by,
                    "status": batch.status,
                }
            )
        for batch, material in batch_records:
            sync_batch_expiry_alert(db, batch, material)
        for material in materials_by_id.values():
            sync_low_stock_alert(db, material)
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Delivery or batch number already exists",
        ) from error

    return {
        "id": delivery.id,
        "delivery_number": delivery.delivery_number,
        "supplier_id": delivery.supplier_id,
        "status": delivery.status,
        "received_at": delivery.received_at,
        "batches": created_batches,
    }


@router.get("/stock/batches", response_model=list[BatchResponse])
def list_stock_batches(
    db: DbSession,
    material_id: int | None = Query(default=None, gt=0),
    batch_status: str | None = Query(default=None, alias="status"),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[BatchResponse]:
    statement = (
        select(StockBatch, Material.name)
        .join(Material, Material.id == StockBatch.material_id)
        .order_by(StockBatch.recommended_use_by.asc().nulls_last(), StockBatch.received_at, StockBatch.id)
        .limit(limit)
        .offset(offset)
    )
    if material_id is not None:
        statement = statement.where(StockBatch.material_id == material_id)
    if batch_status is not None:
        statement = statement.where(StockBatch.status == batch_status)
    return [
        BatchResponse(
            id=batch.id,
            batch_number=batch.batch_number,
            material_id=batch.material_id,
            material_name=material_name,
            delivery_id=batch.delivery_id,
            quantity=batch.remaining_quantity,
            unit=batch.unit,
            received_at=batch.received_at,
            recommended_use_by=batch.recommended_use_by,
            status=batch.status,
        )
        for batch, material_name in db.execute(statement)
    ]


@router.get("/stock/movements")
def list_stock_movements(
    db: DbSession,
    material_id: int | None = Query(default=None, gt=0),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[dict]:
    statement = (
        select(StockMovement, Material.name)
        .join(Material, Material.id == StockMovement.material_id)
        .order_by(StockMovement.created_at.desc(), StockMovement.id.desc())
        .limit(limit)
        .offset(offset)
    )
    if material_id is not None:
        statement = statement.where(StockMovement.material_id == material_id)
    return [
        {
            "id": movement.id,
            "material_id": movement.material_id,
            "material_name": material_name,
            "batch_id": movement.batch_id,
            "delivery_id": movement.delivery_id,
            "order_id": movement.order_id,
            "movement_type": movement.movement_type,
            "quantity_delta": movement.quantity_delta,
            "unit": movement.unit,
            "reason": movement.reason,
            "created_at": movement.created_at,
        }
        for movement, material_name in db.execute(statement)
    ]


@router.get("/deliveries")
def list_deliveries(
    db: DbSession,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[dict]:
    statement = (
        select(Delivery, Supplier.name)
        .join(Supplier, Supplier.id == Delivery.supplier_id)
        .order_by(Delivery.created_at.desc(), Delivery.id.desc())
        .limit(limit)
        .offset(offset)
    )
    return [
        {
            "id": delivery.id,
            "delivery_number": delivery.delivery_number,
            "supplier_id": delivery.supplier_id,
            "supplier_name": supplier_name,
            "status": delivery.status,
            "created_at": delivery.created_at,
            "received_at": delivery.received_at,
            "notes": delivery.notes,
        }
        for delivery, supplier_name in db.execute(statement)
    ]

