from __future__ import annotations

from datetime import UTC, date, datetime
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.models import Alert, Material, StockBatch
from backend.app.services.stock import (
    available_batch_quantity,
    reserved_quantities_by_batch,
)
from backend.app.settings import get_settings


def available_quantity(db: Session, material_id: int) -> Decimal:
    today = date.today()
    batches = db.scalars(
        select(StockBatch).where(StockBatch.material_id == material_id)
    ).all()
    reserved_by_batch = reserved_quantities_by_batch(
        db, {batch.id for batch in batches}
    )
    return sum(
        (
            available_batch_quantity(batch, reserved_by_batch)
            for batch in batches
            if batch.status == "available"
            and batch.remaining_quantity > 0
            and (batch.recommended_use_by is None or batch.recommended_use_by >= today)
        ),
        Decimal(0),
    )


def sync_low_stock_alert(db: Session, material: Material) -> None:
    available = available_quantity(db, material.id)
    key = f"low-stock:{material.id}"
    alert = db.scalar(
        select(Alert).where(Alert.deduplication_key == key).with_for_update()
    )
    if available < material.minimum_stock:
        description = (
            f"Доступно {available} {material.unit}; минимум "
            f"{material.minimum_stock} {material.unit}."
        )
        if alert is None:
            db.add(
                Alert(
                    deduplication_key=key,
                    alert_type="low_stock",
                    severity="warning",
                    title=f"Низкий остаток: {material.name}",
                    description=description,
                    related_entity_type="material",
                    related_entity_id=material.id,
                )
            )
        else:
            was_resolved = alert.is_resolved
            alert.description = description
            if was_resolved:
                alert.is_read = False
            alert.is_resolved = False
            alert.resolved_at = None
    elif alert is not None and not alert.is_resolved:
        alert.is_resolved = True
        alert.resolved_at = datetime.now(UTC)


def sync_batch_expiry_alert(db: Session, batch: StockBatch, material: Material) -> None:
    if batch.recommended_use_by is None:
        return
    today = date.today()
    days_remaining = (batch.recommended_use_by - today).days
    warning_days = get_settings().expiry_warning_days
    key = f"batch-expiry:{batch.id}"
    alert = db.scalar(
        select(Alert).where(Alert.deduplication_key == key).with_for_update()
    )
    if days_remaining < 0:
        alert_type = "expired_batch"
        severity = "critical"
        title = f"Партия {batch.batch_number or batch.id} просрочена"
        description = (
            f"Материал «{material.name}», партия {batch.batch_number or batch.id}: "
            f"рекомендованный срок хранения истёк."
        )
    elif days_remaining <= warning_days:
        alert_type = "expiring_batch"
        severity = "warning"
        title = f"Скоро истекает срок партии {batch.batch_number or batch.id}"
        description = (
            f"Материал «{material.name}», партия {batch.batch_number or batch.id}: "
            f"осталось {days_remaining} дн."
        )
    else:
        if alert is not None and not alert.is_resolved:
            alert.is_resolved = True
            alert.resolved_at = datetime.now(UTC)
        return

    if alert is None:
        db.add(
            Alert(
                deduplication_key=key,
                alert_type=alert_type,
                severity=severity,
                title=title,
                description=description,
                related_entity_type="stock_batch",
                related_entity_id=batch.id,
            )
        )
    else:
        alert.alert_type = alert_type
        alert.severity = severity
        alert.title = title
        alert.description = description
        alert.is_read = False
        alert.is_resolved = False
        alert.resolved_at = None


def serialize_alert(alert: Alert) -> dict:
    return {
        "id": alert.id,
        "type": alert.alert_type,
        "severity": alert.severity,
        "title": alert.title,
        "description": alert.description,
        "related_entity_type": alert.related_entity_type,
        "related_entity_id": alert.related_entity_id,
        "is_read": alert.is_read,
        "is_resolved": alert.is_resolved,
        "created_at": alert.created_at,
        "resolved_at": alert.resolved_at,
    }
