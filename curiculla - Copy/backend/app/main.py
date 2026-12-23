from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from backend import estimate_server
from backend.app.api.admin import router as admin_router
from backend.app.api.alerts import router as alerts_router
from backend.app.api.inventory import router as inventory_router
from backend.app.api.orders import router as orders_router
from backend.app.api.printers import router as printers_router
from backend.app.api.purchases import router as purchases_router
from backend.app.api.simulation import router as simulation_router
from backend.app.database import get_db
from backend.app.services.print_simulation import run_print_simulation_worker
from backend.app.settings import get_settings
from backend.estimate import calculate_print_time

settings = get_settings()


@asynccontextmanager
async def lifespan(_: FastAPI):
    worker = asyncio.create_task(run_print_simulation_worker())
    try:
        yield
    finally:
        worker.cancel()
        try:
            await worker
        except asyncio.CancelledError:
            pass


app = FastAPI(
    title="CURICULLA API",
    description="API сервиса управления мастерской 3D-печати",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization"],
)
app.include_router(inventory_router)
app.include_router(orders_router)
app.include_router(alerts_router)
app.include_router(printers_router)
app.include_router(purchases_router)
app.include_router(simulation_router)
app.include_router(admin_router)


class EstimateRequest(BaseModel):
    file_bytes: int = Field(default=0, ge=0)
    quantity: int = Field(default=1, ge=1, le=100)
    material: str = Field(default="", min_length=1, max_length=120)
    printer: str = Field(default="", max_length=80)
    layer_height_mm: float = Field(default=0.20, ge=0.12, le=0.28)
    infill: int = Field(default=20, ge=5, le=100)
    supports: bool = True
    priority: str = Field(default="Обычный", max_length=40)


class EstimateResponse(BaseModel):
    total_minutes: int
    hours: int
    minutes: int


class LogRequest(BaseModel):
    kind: Literal["production", "audit"]
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(min_length=1, max_length=4000)
    category: str = Field(default="system", max_length=80)
    actor: str = Field(default="Система", max_length=120)
    target: str = Field(default="", max_length=240)
    severity: str = Field(default="info", max_length=40)


def _legacy_error(error: ValueError | RuntimeError | TypeError) -> HTTPException:
    status_code = 500 if isinstance(error, (RuntimeError, TypeError)) else 400
    return HTTPException(status_code=status_code, detail=str(error))


@app.get("/api/health")
def health_check() -> dict[str, str]:
    return {"status": "ok", "service": "curriculla-api"}


@app.get("/api/health/db")
def database_health_check(db: Annotated[Session, Depends(get_db)]) -> dict[str, str]:
    try:
        db.execute(text("SELECT 1"))
    except SQLAlchemyError as error:
        raise HTTPException(
            status_code=503, detail="Database connection is unavailable"
        ) from error
    return {"status": "ok", "service": "postgresql"}


@app.post("/api/estimate", response_model=EstimateResponse)
def estimate_print_time(payload: EstimateRequest) -> dict[str, int]:
    return calculate_print_time(**payload.model_dump())


@app.post("/api/logs", status_code=201)
def create_log(payload: LogRequest) -> dict[str, dict]:
    try:
        log = estimate_server.create_log(payload.model_dump())
    except (TypeError, ValueError, RuntimeError) as error:
        raise _legacy_error(error) from error
    return {"log": log}


@app.get("/api/logs")
def get_logs(
    kind: Literal["all", "production", "audit"] = "all",
    days: int = Query(default=30, ge=1, le=365),
) -> dict[str, list[dict]]:
    if days not in {7, 30, 90}:
        raise HTTPException(status_code=400, detail="Допустимые периоды: 7, 30 или 90 дней")
    try:
        logs = estimate_server.filter_logs({"kind": [kind], "days": [str(days)]})
    except (TypeError, ValueError, RuntimeError) as error:
        raise _legacy_error(error) from error
    return {"logs": logs}


@app.get("/api/logs/export")
def export_logs(
    kind: Literal["all", "production", "audit"] = "all",
    days: int = Query(default=30, ge=1, le=365),
    export_format: Literal["csv", "txt"] = Query(default="csv", alias="format"),
) -> Response:
    if days not in {7, 30, 90}:
        raise HTTPException(status_code=400, detail="Допустимые периоды: 7, 30 или 90 дней")
    try:
        logs = estimate_server.filter_logs({"kind": [kind], "days": [str(days)]})
    except (TypeError, ValueError, RuntimeError) as error:
        raise _legacy_error(error) from error

    if export_format == "txt":
        content = estimate_server.build_txt(logs)
        media_type = "text/plain; charset=utf-8"
        filename = "curricula-logs.txt"
    else:
        content = estimate_server.build_csv(logs).encode("utf-8-sig")
        media_type = "text/csv; charset=utf-8"
        filename = "curricula-logs.csv"

    return Response(
        content=content,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
