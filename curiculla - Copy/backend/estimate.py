from __future__ import annotations

from math import ceil

MATERIAL_FACTORS = {
    "PLA Matte": 1.00,
    "PLA Basic": 1.00,
    "PETG Basic": 1.10,
    "ABS Pro": 1.18,
    "Resin Tough": 1.08,
}

PRINTER_FACTORS = {
    "PR-01": 0.82,
    "PR-02": 1.00,
    "PR-03": 0.92,
    "PR-04": 0.88,
}

PRIORITY_QUEUE_FACTORS = {
    "Низкий": 1.04,
    "Обычный": 1.00,
    "Высокий": 0.96,
    "Срочный": 0.92,
}


def calculate_print_time(
    *,
    file_bytes: int,
    quantity: int,
    material: str,
    printer: str,
    layer_height_mm: float,
    infill: int,
    supports: bool,
    priority: str,
) -> dict[str, int]:
    file_mb = max(file_bytes, 0) / (1024 * 1024)
    quantity = max(1, min(quantity, 100))
    infill = max(5, min(infill, 100))
    layer_height_mm = max(0.12, min(layer_height_mm, 0.28))

    # A model without a file uses a conservative 25 MB baseline.
    modeled_size_mb = file_mb if file_mb > 0 else 25
    base_hours = 0.35 + modeled_size_mb * 0.028

    layer_factor = 0.20 / layer_height_mm
    infill_factor = 0.65 + infill / 100
    supports_factor = 1.18 if supports else 1.0
    material_factor = MATERIAL_FACTORS.get(material, 1.0)
    printer_factor = PRINTER_FACTORS.get(printer, 1.0)
    printer_factor *= PRIORITY_QUEUE_FACTORS.get(priority, 1.0)

    total_hours = base_hours * quantity * layer_factor * infill_factor
    total_hours *= supports_factor * material_factor * printer_factor
    total_minutes = max(15, ceil(total_hours * 60))

    return {
        "total_minutes": total_minutes,
        "hours": total_minutes // 60,
        "minutes": total_minutes % 60,
    }
