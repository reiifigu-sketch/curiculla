"""Add warehouse capacity and the material purchase queue.

Revision ID: 4f2c9a1d6b30
Revises: e3b0dd55fee7
Create Date: 2026-12-18 02:30:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "4f2c9a1d6b30"
down_revision: str | Sequence[str] | None = "e3b0dd55fee7"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "warehouse_state",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("capacity_kg", sa.Numeric(14, 3), nullable=False),
        sa.CheckConstraint(
            "capacity_kg > 0",
            name="ck_warehouse_capacity_positive",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.bulk_insert(
        sa.table(
            "warehouse_state",
            sa.column("id", sa.Integer()),
            sa.column("capacity_kg", sa.Numeric(14, 3)),
        ),
        [{"id": 1, "capacity_kg": 160}],
    )
    op.create_table(
        "purchase_queue",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("material_id", sa.Integer(), nullable=False),
        sa.Column("requested_quantity", sa.Numeric(14, 3), nullable=False),
        sa.Column("remaining_quantity", sa.Numeric(14, 3), nullable=False),
        sa.Column("unit", sa.String(length=16), nullable=False),
        sa.Column("priority", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(length=16), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "requested_quantity > 0",
            name="ck_purchase_requested_quantity",
        ),
        sa.CheckConstraint(
            "remaining_quantity >= 0 AND remaining_quantity <= requested_quantity",
            name="ck_purchase_remaining_quantity",
        ),
        sa.CheckConstraint(
            "status IN ('queued', 'completed')",
            name="ck_purchase_queue_status",
        ),
        sa.ForeignKeyConstraint(
            ["material_id"],
            ["materials.id"],
            ondelete="RESTRICT",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_purchase_queue_status_priority",
        "purchase_queue",
        ["status", "priority"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("ix_purchase_queue_status_priority", table_name="purchase_queue")
    op.drop_table("purchase_queue")
    op.drop_table("warehouse_state")
