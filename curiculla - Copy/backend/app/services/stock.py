from __future__ import annotations

from datetime import date
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import (
    Material,
    MaterialAllocation,
    OrderMaterial,
    ProductionOrder,
    StockBatch,
)


def reserved_quantities_by_batch(
    db: Session, batch_ids: set[int] | None = None
) -> dict[int, Decimal]:
    statement = (
        select(
            MaterialAllocation.batch_id,
            func.sum(
                MaterialAllocation.quantity - MaterialAllocation.consumed_quantity
            ),
        )
        .join(OrderMaterial, OrderMaterial.id == MaterialAllocation.order_material_id)
        .join(ProductionOrder, ProductionOrder.id == OrderMaterial.order_id)
        .where(
            ProductionOrder.status.in_(("pending", "printing", "paused")),
            MaterialAllocation.quantity > MaterialAllocation.consumed_quantity,
        )
        .group_by(MaterialAllocation.batch_id)
    )
    if batch_ids is not None:
        if not batch_ids:
            return {}
        statement = statement.where(MaterialAllocation.batch_id.in_(batch_ids))
    return {
        batch_id: Decimal(quantity or 0)
        for batch_id, quantity in db.execute(statement)
    }


def available_batch_quantity(
    batch: StockBatch, reserved_by_batch: dict[int, Decimal]
) -> Decimal:
    return max(
        Decimal(0),
        batch.remaining_quantity - reserved_by_batch.get(batch.id, Decimal(0)),
    )


def material_stock_totals(db: Session, material: Material) -> tuple[Decimal, Decimal]:
    batches = db.scalars(
        select(StockBatch).where(StockBatch.material_id == material.id)
    ).all()
    total = sum((batch.remaining_quantity for batch in batches), Decimal(0))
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
    return total, available
