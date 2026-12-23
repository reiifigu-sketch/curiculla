"""Persist per-printer speed and simulated temperatures.

Revision ID: 8c41d7a2f610
Revises: 71d3c09ab482
Create Date: 2026-12-18 03:30:00.000000
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "8c41d7a2f610"
down_revision: str | Sequence[str] | None = "71d3c09ab482"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "printers",
        sa.Column("speed_percent", sa.Integer(), server_default="100", nullable=False),
    )
    op.add_column(
        "printers",
        sa.Column(
            "nozzle_temperature", sa.Numeric(5, 1), server_default="23", nullable=False
        ),
    )
    op.add_column(
        "printers",
        sa.Column(
            "bed_temperature", sa.Numeric(5, 1), server_default="23", nullable=False
        ),
    )
    op.add_column(
        "printers",
        sa.Column(
            "temperature_updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
    )
    op.create_check_constraint(
        "ck_printer_speed_percent",
        "printers",
        "speed_percent BETWEEN 50 AND 150 AND speed_percent % 5 = 0",
    )


def downgrade() -> None:
    op.drop_constraint("ck_printer_speed_percent", "printers", type_="check")
    op.drop_column("printers", "temperature_updated_at")
    op.drop_column("printers", "bed_temperature")
    op.drop_column("printers", "nozzle_temperature")
    op.drop_column("printers", "speed_percent")
