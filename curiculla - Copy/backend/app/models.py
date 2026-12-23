from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import (
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from backend.app.database import Base


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )


class Material(TimestampMixin, Base):
    __tablename__ = "materials"
    __table_args__ = (
        CheckConstraint("minimum_stock >= 0", name="ck_material_minimum_stock"),
        UniqueConstraint("code", name="uq_material_code"),
        UniqueConstraint("name", name="uq_material_name"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    code: Mapped[str] = mapped_column(String(80), nullable=False)
    name: Mapped[str] = mapped_column(String(160), nullable=False)
    material_type: Mapped[str] = mapped_column(String(40), nullable=False)
    brand: Mapped[str | None] = mapped_column(String(120))
    unit: Mapped[str] = mapped_column(String(16), nullable=False)
    minimum_stock: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), default=0, nullable=False
    )
    description: Mapped[str | None] = mapped_column(Text)
    is_active: Mapped[bool] = mapped_column(default=True, nullable=False)


class Supplier(TimestampMixin, Base):
    __tablename__ = "suppliers"
    __table_args__ = (UniqueConstraint("name", name="uq_supplier_name"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(180), nullable=False)
    email: Mapped[str | None] = mapped_column(String(254))
    phone: Mapped[str | None] = mapped_column(String(40))
    address: Mapped[str | None] = mapped_column(String(300))
    notes: Mapped[str | None] = mapped_column(Text)
    is_active: Mapped[bool] = mapped_column(default=True, nullable=False)


class Delivery(TimestampMixin, Base):
    __tablename__ = "deliveries"
    __table_args__ = (
        UniqueConstraint("delivery_number", name="uq_delivery_number"),
        CheckConstraint(
            "status IN ('draft', 'received', 'cancelled')",
            name="ck_delivery_status",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    delivery_number: Mapped[str] = mapped_column(String(80), nullable=False)
    supplier_id: Mapped[int] = mapped_column(
        ForeignKey("suppliers.id", ondelete="RESTRICT"), nullable=False
    )
    status: Mapped[str] = mapped_column(String(20), default="draft", nullable=False)
    received_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    notes: Mapped[str | None] = mapped_column(Text)


class StockBatch(TimestampMixin, Base):
    __tablename__ = "stock_batches"
    __table_args__ = (
        CheckConstraint("initial_quantity > 0", name="ck_batch_initial_quantity"),
        CheckConstraint(
            "remaining_quantity >= 0 AND remaining_quantity <= initial_quantity",
            name="ck_batch_remaining_quantity",
        ),
        CheckConstraint(
            "status IN ('available', 'quarantined', 'expired', 'depleted')",
            name="ck_batch_status",
        ),
        Index("ix_batch_material_expiry", "material_id", "recommended_use_by"),
        Index("ix_batch_delivery", "delivery_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    batch_number: Mapped[str | None] = mapped_column(String(100), unique=True)
    material_id: Mapped[int] = mapped_column(
        ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False
    )
    delivery_id: Mapped[int] = mapped_column(
        ForeignKey("deliveries.id", ondelete="RESTRICT"), nullable=False
    )
    initial_quantity: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    remaining_quantity: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    unit: Mapped[str] = mapped_column(String(16), nullable=False)
    received_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    recommended_use_by: Mapped[date | None] = mapped_column(Date)
    status: Mapped[str] = mapped_column(
        String(20), default="available", nullable=False
    )


class ProductionOrder(TimestampMixin, Base):
    __tablename__ = "production_orders"
    __table_args__ = (
        UniqueConstraint("order_number", name="uq_order_number"),
        CheckConstraint("quantity > 0", name="ck_order_quantity"),
        CheckConstraint(
            "status IN ('pending', 'blocked', 'printing', 'paused', "
            "'completed', 'failed', 'cancelled')",
            name="ck_order_status",
        ),
        Index("ix_order_status_created", "status", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    order_number: Mapped[str] = mapped_column(String(80), nullable=False)
    model_name: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    quantity: Mapped[int] = mapped_column(Integer, nullable=False)
    estimated_duration_minutes: Mapped[int | None] = mapped_column(Integer)
    priority: Mapped[str] = mapped_column(
        String(24), default="normal", nullable=False
    )
    status: Mapped[str] = mapped_column(String(20), default="pending", nullable=False)
    printer_id: Mapped[int | None] = mapped_column(
        ForeignKey("printers.id", ondelete="RESTRICT")
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    elapsed_seconds: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), default=0, nullable=False
    )
    last_progress_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    failure_reason: Mapped[str | None] = mapped_column(Text)
    printer: Mapped[Printer | None] = relationship(back_populates="current_order")


class OrderMaterial(Base):
    __tablename__ = "order_materials"
    __table_args__ = (
        UniqueConstraint("order_id", "material_id", name="uq_order_material"),
        CheckConstraint("required_quantity > 0", name="ck_order_material_required"),
        CheckConstraint(
            "consumed_quantity >= 0",
            name="ck_order_material_consumed",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    order_id: Mapped[int] = mapped_column(
        ForeignKey("production_orders.id", ondelete="CASCADE"), nullable=False
    )
    material_id: Mapped[int] = mapped_column(
        ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False
    )
    required_quantity: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    consumed_quantity: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), default=0, nullable=False
    )
    unit: Mapped[str] = mapped_column(String(16), nullable=False)


class MaterialAllocation(Base):
    __tablename__ = "material_allocations"
    __table_args__ = (
        UniqueConstraint(
            "order_material_id", "batch_id", name="uq_allocation_order_batch"
        ),
        CheckConstraint("quantity > 0", name="ck_allocation_quantity"),
        CheckConstraint(
            "consumed_quantity >= 0 AND consumed_quantity <= quantity",
            name="ck_allocation_consumed_quantity",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    order_material_id: Mapped[int] = mapped_column(
        ForeignKey("order_materials.id", ondelete="RESTRICT"), nullable=False
    )
    batch_id: Mapped[int] = mapped_column(
        ForeignKey("stock_batches.id", ondelete="RESTRICT"), nullable=False
    )
    quantity: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    consumed_quantity: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), default=0, nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class StockMovement(Base):
    __tablename__ = "stock_movements"
    __table_args__ = (
        CheckConstraint("quantity_delta != 0", name="ck_movement_nonzero"),
        CheckConstraint(
            "movement_type IN ('incoming', 'consumption', 'adjustment', 'write_off')",
            name="ck_movement_type",
        ),
        Index("ix_movement_material_created", "material_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    material_id: Mapped[int] = mapped_column(
        ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False
    )
    batch_id: Mapped[int] = mapped_column(
        ForeignKey("stock_batches.id", ondelete="RESTRICT"), nullable=False
    )
    delivery_id: Mapped[int | None] = mapped_column(
        ForeignKey("deliveries.id", ondelete="RESTRICT")
    )
    order_id: Mapped[int | None] = mapped_column(
        ForeignKey("production_orders.id", ondelete="RESTRICT")
    )
    movement_type: Mapped[str] = mapped_column(String(24), nullable=False)
    quantity_delta: Mapped[Decimal] = mapped_column(Numeric(14, 3), nullable=False)
    unit: Mapped[str] = mapped_column(String(16), nullable=False)
    reason: Mapped[str | None] = mapped_column(String(300))
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )


class Printer(TimestampMixin, Base):
    __tablename__ = "printers"
    __table_args__ = (
        UniqueConstraint("identifier", name="uq_printer_identifier"),
        CheckConstraint(
            "status IN ('available', 'printing', 'paused', 'maintenance', 'offline', 'error')",
            name="ck_printer_status",
        ),
        CheckConstraint(
            "speed_percent BETWEEN 50 AND 150 AND speed_percent % 5 = 0",
            name="ck_printer_speed_percent",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    identifier: Mapped[str] = mapped_column(String(80), nullable=False)
    manufacturer: Mapped[str] = mapped_column(String(120), nullable=False)
    model: Mapped[str] = mapped_column(String(120), nullable=False)
    serial_number: Mapped[str | None] = mapped_column(String(120))
    technology: Mapped[str | None] = mapped_column(String(40))
    status: Mapped[str] = mapped_column(
        String(20), default="available", nullable=False
    )
    speed_percent: Mapped[int] = mapped_column(
        Integer, default=100, server_default="100", nullable=False
    )
    nozzle_temperature: Mapped[Decimal] = mapped_column(
        Numeric(5, 1), default=23, server_default="23", nullable=False
    )
    bed_temperature: Mapped[Decimal] = mapped_column(
        Numeric(5, 1), default=23, server_default="23", nullable=False
    )
    temperature_updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    maintenance_due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    current_order: Mapped[ProductionOrder | None] = relationship(
        back_populates="printer",
        foreign_keys="ProductionOrder.printer_id",
    )


class PrinterEvent(Base):
    __tablename__ = "printer_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    printer_id: Mapped[int] = mapped_column(
        ForeignKey("printers.id", ondelete="RESTRICT"), nullable=False
    )
    order_id: Mapped[int | None] = mapped_column(
        ForeignKey("production_orders.id", ondelete="RESTRICT")
    )
    event_type: Mapped[str] = mapped_column(String(40), nullable=False)
    description: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    __table_args__ = (Index("ix_printer_event_created", "printer_id", "created_at"),)


class Alert(Base):
    __tablename__ = "alerts"
    __table_args__ = (
        UniqueConstraint("deduplication_key", name="uq_alert_deduplication_key"),
        CheckConstraint(
            "severity IN ('info', 'warning', 'critical')",
            name="ck_alert_severity",
        ),
        Index("ix_alert_active_created", "is_resolved", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    deduplication_key: Mapped[str] = mapped_column(String(200), nullable=False)
    alert_type: Mapped[str] = mapped_column(String(40), nullable=False)
    severity: Mapped[str] = mapped_column(String(16), nullable=False)
    title: Mapped[str] = mapped_column(String(240), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False)
    related_entity_type: Mapped[str] = mapped_column(String(40), nullable=False)
    related_entity_id: Mapped[int] = mapped_column(Integer, nullable=False)
    is_read: Mapped[bool] = mapped_column(default=False, nullable=False)
    is_resolved: Mapped[bool] = mapped_column(default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class WarehouseState(Base):
    __tablename__ = "warehouse_state"
    __table_args__ = (
        CheckConstraint("capacity_kg > 0", name="ck_warehouse_capacity_positive"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    capacity_kg: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), default=160, nullable=False
    )


class PrintSimulationSettings(Base):
    __tablename__ = "print_simulation_settings"
    __table_args__ = (
        CheckConstraint(
            "speed_multiplier IN (1, 2, 5, 10, 25, 50, 60, 100, 120, 150, 180, 200)",
            name="ck_print_simulation_speed",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    speed_multiplier: Mapped[int] = mapped_column(Integer, default=1, nullable=False)


class PurchaseQueueEntry(TimestampMixin, Base):
    __tablename__ = "purchase_queue"
    __table_args__ = (
        CheckConstraint("requested_quantity > 0", name="ck_purchase_requested_quantity"),
        CheckConstraint(
            "remaining_quantity >= 0 AND remaining_quantity <= requested_quantity",
            name="ck_purchase_remaining_quantity",
        ),
        CheckConstraint(
            "status IN ('queued', 'completed')",
            name="ck_purchase_queue_status",
        ),
        Index("ix_purchase_queue_status_priority", "status", "priority"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    material_id: Mapped[int] = mapped_column(
        ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False
    )
    requested_quantity: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), nullable=False
    )
    remaining_quantity: Mapped[Decimal] = mapped_column(
        Numeric(14, 3), nullable=False
    )
    unit: Mapped[str] = mapped_column(String(16), nullable=False)
    priority: Mapped[int] = mapped_column(Integer, nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)
