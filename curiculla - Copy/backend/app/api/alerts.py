from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.models import Alert
from backend.app.services.alerts import serialize_alert

router = APIRouter(prefix="/api/v1/alerts", tags=["alerts"])
DbSession = Annotated[Session, Depends(get_db)]


@router.get("")
def list_alerts(
    db: DbSession,
    active_only: bool = True,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[dict]:
    statement = select(Alert).order_by(Alert.created_at.desc(), Alert.id.desc())
    if active_only:
        statement = statement.where(Alert.is_resolved.is_(False))
    return [
        serialize_alert(alert)
        for alert in db.scalars(statement.limit(limit).offset(offset)).all()
    ]


@router.patch("/{alert_id}/read")
def mark_alert_read(alert_id: int, db: DbSession) -> dict:
    alert = db.get(Alert, alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    alert.is_read = True
    db.commit()
    return serialize_alert(alert)


@router.patch("/{alert_id}/resolve")
def resolve_alert(alert_id: int, db: DbSession) -> dict:
    alert = db.get(Alert, alert_id)
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found")
    alert.is_resolved = True
    alert.resolved_at = datetime.now(UTC)
    db.commit()
    return serialize_alert(alert)
