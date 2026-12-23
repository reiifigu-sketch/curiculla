"""Persist print progress, material consumption, and simulation speed.

Revision ID: 71d3c09ab482
Revises: 4f2c9a1d6b30
Create Date: 2026-12-18 03:00:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "71d3c09ab482"
down_revision: str | Sequence[str] | None = "4f2c9a1d6b30"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "production_orders",
        sa.Column(
            "elapsed_seconds",
            sa.Numeric(14, 3),
            server_default="0",
            nullable=False,
        ),
    )
    op.add_column(
        "production_orders",
        sa.Column("last_progress_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.add_column(
        "material_allocations",
        sa.Column(
            "consumed_quantity",
            sa.Numeric(14, 3),
            server_default="0",
            nullable=False,
        ),
    )
    op.execute(
        sa.text(
            "UPDATE material_allocations "
            "SET consumed_quantity = quantity"
        )
    )
    op.create_check_constraint(
        "ck_allocation_consumed_quantity",
        "material_allocations",
        "consumed_quantity >= 0 AND consumed_quantity <= quantity",
    )
    op.create_table(
        "print_simulation_settings",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column(
            "speed_multiplier",
            sa.Integer(),
            server_default="1",
            nullable=False,
        ),
        sa.CheckConstraint(
            "speed_multiplier IN (1, 2, 5, 10, 25, 50, 60, 100, 120, 150, 180, 200)",
            name="ck_print_simulation_speed",
        ),
        sa.PrimaryKeyConstraint("id"),
    )
    op.bulk_insert(
        sa.table(
            "print_simulation_settings",
            sa.column("id", sa.Integer()),
            sa.column("speed_multiplier", sa.Integer()),
        ),
        [{"id": 1, "speed_multiplier": 1}],
    )


def downgrade() -> None:
    op.drop_table("print_simulation_settings")
    op.drop_constraint(
        "ck_allocation_consumed_quantity",
        "material_allocations",
        type_="check",
    )
    op.drop_column("material_allocations", "consumed_quantity")
    op.drop_column("production_orders", "last_progress_at")
    op.drop_column("production_orders", "elapsed_seconds")
