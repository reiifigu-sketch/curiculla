from __future__ import annotations

import secrets
from datetime import datetime
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from backend.app.database import get_db
from backend.app.services.workshop_reset import reset_workshop_data
from backend.app.settings import get_settings

router = APIRouter(prefix="/api/v1/admin", tags=["administration"])
DbSession = Annotated[Session, Depends(get_db)]


class ResetLog(BaseModel):
    timestamp: datetime
    kind: Literal["production", "audit"]
    category: str = Field(min_length=1, max_length=80)
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(min_length=1, max_length=4000)
    actor: str = Field(default="CURICULLA · демо", max_length=120)
    target: str = Field(default="", max_length=240)
    severity: str = Field(default="info", max_length=40)


class WorkshopResetRequest(BaseModel):
    mode: Literal["clear", "default"]
    pin: str = Field(min_length=8, max_length=256)
    demo_logs: list[ResetLog] = Field(default_factory=list, max_length=250)


def get_admin_reset_token() -> SecretStr | None:
    return get_settings().admin_reset_token


ResetToken = Annotated[SecretStr | None, Depends(get_admin_reset_token)]


@router.get("/reset-status")
def get_reset_status(token: ResetToken) -> dict[str, bool]:
    return {"enabled": token is not None and bool(token.get_secret_value())}


@router.post("/workshop-data/reset")
def reset_data(
    payload: WorkshopResetRequest,
    db: DbSession,
    token: ResetToken,
) -> dict:
    if token is None or not token.get_secret_value():
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Сброс отключён: настрой CURICULLA_ADMIN_RESET_TOKEN и перезапусти backend",
        )
    if not secrets.compare_digest(payload.pin, token.get_secret_value()):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Неверный PIN",
        )
    if payload.mode == "default" and not payload.demo_logs:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Для демонстрационного набора нужны демонстрационные журнальные записи",
        )

    logs = [
        {"id": str(uuid4()), **entry.model_dump(mode="json")}
        for entry in payload.demo_logs
    ]
    try:
        return reset_workshop_data(
            db,
            mode=payload.mode,
            replacement_logs=[] if payload.mode == "clear" else logs,
        )
    except SQLAlchemyError as error:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Не удалось сбросить данные мастерской; операция отменена",
        ) from error
