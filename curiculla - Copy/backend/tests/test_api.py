from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal

from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from backend import estimate_server
from backend.app.api.admin import get_admin_reset_token
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    Material,
    MaterialAllocation,
    OrderMaterial,
    Printer,
    ProductionOrder,
)
from backend.app.services.print_simulation import order_progress

client = TestClient(app)


def test_order_progress_keeps_subsecond_work_visible() -> None:
    order = ProductionOrder(
        order_number="CR-ROUNDING",
        model_name="Rounding test",
        quantity=1,
        estimated_duration_minutes=1,
        elapsed_seconds=Decimal("59.999"),
    )

    progress = order_progress(order)

    assert progress["remaining_seconds"] == 1
    assert progress["progress_percent"] == 99


def test_health_check() -> None:
    response = client.get("/api/health")

    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_database_health_check_with_test_session() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    test_sessions = sessionmaker(bind=engine)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        response = client.get("/api/health/db")
    finally:
        app.dependency_overrides.clear()
        engine.dispose()

    assert response.status_code == 200
    assert response.json()["service"] == "postgresql"


def test_estimate_returns_duration() -> None:
    response = client.post(
        "/api/estimate",
        json={
            "file_bytes": 1024,
            "quantity": 1,
            "material": "PLA Matte",
            "printer": "PR-01",
            "layer_height_mm": 0.2,
            "infill": 20,
            "supports": True,
            "priority": "Обычный",
        },
    )

    assert response.status_code == 200
    assert response.json()["total_minutes"] > 0


def test_estimate_rejects_invalid_quantity() -> None:
    response = client.post(
        "/api/estimate",
        json={"material": "PLA Matte", "quantity": 0},
    )

    assert response.status_code == 422


def test_logs_round_trip_with_isolated_file(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(estimate_server, "LOGS_PATH", tmp_path / "logs.json")
    payload = {
        "kind": "production",
        "title": "Поставка получена",
        "description": "На склад добавлена тестовая партия",
    }

    created = client.post("/api/logs", json=payload)
    retrieved = client.get("/api/logs?kind=production&days=30")

    assert created.status_code == 201
    assert retrieved.status_code == 200
    assert retrieved.json()["logs"][0]["title"] == payload["title"]


def test_log_filter_sorts_mixed_timezones_chronologically(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(estimate_server, "LOGS_PATH", tmp_path / "logs.json")
    now = datetime.now(UTC).replace(second=0, microsecond=0)
    newer = now.astimezone(timezone(timedelta(hours=-5)))
    older = now - timedelta(minutes=10)
    estimate_server.save_logs(
        [
            {"kind": "audit", "timestamp": older.isoformat(), "title": "older"},
            {"kind": "audit", "timestamp": newer.isoformat(), "title": "newer"},
        ]
    )

    response = client.get("/api/logs?kind=audit&days=30")

    assert response.status_code == 200
    assert [log["title"] for log in response.json()["logs"]] == ["newer", "older"]


def test_logs_reject_malformed_entries_with_explicit_error(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(estimate_server, "LOGS_PATH", tmp_path / "logs.json")
    estimate_server.save_logs(["not-a-log-record"])

    response = client.get("/api/logs?days=30")

    assert response.status_code == 500
    assert response.json()["detail"] == "Файл журнала имеет неверный формат"


def test_delivery_creates_batches_movements_and_available_stock() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    test_client = TestClient(app)
    try:
        material = test_client.post(
            "/api/v1/materials",
            json={
                "code": "PLA-TEST",
                "name": "PLA test",
                "material_type": "PLA",
                "unit": "kg",
            },
        )
        supplier = test_client.post(
            "/api/v1/suppliers",
            json={"name": "Test supplier"},
        )
        assert material.status_code == 201
        assert supplier.status_code == 201
        assert test_client.get("/api/v1/suppliers").json()[0]["name"] == "Test supplier"

        delivery = test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-TEST-1",
                "supplier_id": supplier.json()["id"],
                "items": [
                    {
                        "material_id": material.json()["id"],
                        "quantity": "1.0",
                        "unit": "kg",
                        "batch_number": "B-TEST-1",
                        "recommended_use_by": "2026-12-20",
                    },
                    {
                        "material_id": material.json()["id"],
                        "quantity": "0.5",
                        "unit": "kg",
                        "batch_number": "B-TEST-2",
                        "recommended_use_by": "2026-12-25",
                    },
                    {
                        "material_id": material.json()["id"],
                        "quantity": "0.1",
                        "unit": "kg",
                        "batch_number": "B-TEST-EXPIRED",
                        "recommended_use_by": "2026-12-16",
                    },
                ],
            },
        )

        assert delivery.status_code == 201
        assert len(delivery.json()["batches"]) == 3
        alerts = test_client.get("/api/v1/alerts")
        assert {alert["type"] for alert in alerts.json()} == {
            "expired_batch",
            "expiring_batch",
        }
        materials = test_client.get("/api/v1/materials").json()
        assert materials[0]["total_stock"] == "1.600"
        assert materials[0]["available_stock"] == "1.500"
        movements = test_client.get(
            f"/api/v1/stock/movements?material_id={material.json()['id']}"
        )
        assert movements.status_code == 200
        assert len(movements.json()) == 3
        assert sum(
            (Decimal(item["quantity_delta"]) for item in movements.json()),
            Decimal(0),
        ) == Decimal("1.600")

        invalid_delivery = test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-TEST-2",
                "supplier_id": supplier.json()["id"],
                "items": [
                    {
                        "material_id": material.json()["id"],
                        "quantity": "1.0",
                        "unit": "l",
                    }
                ],
            },
        )
        assert invalid_delivery.status_code == 422
        assert len(test_client.get("/api/v1/deliveries").json()) == 1
        alert_id = alerts.json()[0]["id"]
        assert test_client.patch(f"/api/v1/alerts/{alert_id}/read").json()["is_read"]
        assert test_client.patch(
            f"/api/v1/alerts/{alert_id}/resolve"
        ).json()["is_resolved"]
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(engine)
        engine.dispose()


def test_order_uses_fefo_and_insufficient_order_stays_on_stop_list() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    test_client = TestClient(app)
    try:
        material = test_client.post(
            "/api/v1/materials",
            json={
                "code": "PETG-FEFO",
                "name": "PETG FEFO test",
                "material_type": "PETG",
                "unit": "kg",
                "minimum_stock": "0.35",
            },
        )
        supplier = test_client.post(
            "/api/v1/suppliers",
            json={"name": "FEFO test supplier"},
        )
        test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-FEFO-1",
                "supplier_id": supplier.json()["id"],
                "items": [
                    {
                        "material_id": material.json()["id"],
                        "quantity": "0.4",
                        "unit": "kg",
                        "batch_number": "FEFO-EARLIEST",
                        "recommended_use_by": "2026-12-20",
                    },
                    {
                        "material_id": material.json()["id"],
                        "quantity": "0.5",
                        "unit": "kg",
                        "batch_number": "FEFO-LATER",
                        "recommended_use_by": "2026-12-25",
                    },
                ],
            },
        )

        accepted = test_client.post(
            "/api/v1/orders",
            json={
                "model_name": "FEFO test print",
                "materials": [
                    {
                        "material_id": material.json()["id"],
                        "required_quantity": "0.6",
                        "unit": "kg",
                    }
                ],
            },
        )
        assert accepted.status_code == 201
        assert accepted.json()["status"] == "pending"
        assert [item["batch_number"] for item in accepted.json()["allocations"]] == [
            "FEFO-EARLIEST",
            "FEFO-LATER",
        ]
        listed_order = test_client.get("/api/v1/orders").json()[0]
        assert listed_order["order_number"] == accepted.json()["order_number"]
        assert listed_order["materials"][0]["material_name"] == "PETG FEFO test"
        assert listed_order["materials"][0]["required_quantity"] == "0.600"
        assert listed_order["estimated_duration_minutes"] is None
        assert [item["quantity"] for item in accepted.json()["allocations"]] == [
            "0.400",
            "0.200",
        ]
        alerts = test_client.get("/api/v1/alerts").json()
        assert any(alert["type"] == "low_stock" for alert in alerts)

        blocked = test_client.post(
            "/api/v1/orders",
            json={
                "model_name": "Short material print",
                "materials": [
                    {
                        "material_id": material.json()["id"],
                        "required_quantity": "0.5",
                        "unit": "kg",
                    }
                ],
            },
        )
        assert blocked.status_code == 201
        assert blocked.json()["status"] == "blocked"
        assert blocked.json()["allocations"] == []
        stop_list = test_client.get("/api/v1/stop-list")
        assert stop_list.status_code == 200
        assert stop_list.json()[0]["missing_materials"][0]["shortage_quantity"] == "0.200"

        confirmation = test_client.post(
            f"/api/v1/orders/{blocked.json()['id']}/confirm"
        )
        assert confirmation.status_code == 409
        movements = test_client.get(
            f"/api/v1/stock/movements?material_id={material.json()['id']}"
        ).json()
        assert sum(
            1 for movement in movements if movement["movement_type"] == "consumption"
        ) == 0
        stock = test_client.get("/api/v1/materials").json()[0]
        assert stock["total_stock"] == "0.900"
        assert stock["available_stock"] == "0.300"
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(engine)
        engine.dispose()


def test_printer_order_start_pause_resume_stays_synchronized() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    test_client = TestClient(app)
    try:
        material = test_client.post(
            "/api/v1/materials",
            json={
                "code": "PLA-PRINTER",
                "name": "PLA printer test",
                "material_type": "PLA",
                "unit": "kg",
            },
        ).json()
        supplier = test_client.post(
            "/api/v1/suppliers",
            json={"name": "Printer test supplier"},
        ).json()
        test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-PRINTER-1",
                "supplier_id": supplier["id"],
                "items": [
                    {
                        "material_id": material["id"],
                        "quantity": "1.0",
                        "unit": "kg",
                    }
                ],
            },
        )
        order = test_client.post(
            "/api/v1/orders",
            json={
                "model_name": "Printer state test",
                "estimated_duration_minutes": 10,
                "materials": [
                    {
                        "material_id": material["id"],
                        "required_quantity": "0.2",
                        "unit": "kg",
                    }
                ],
            },
        ).json()
        printer = test_client.post(
            "/api/v1/printers",
            json={
                "identifier": "PR-TEST-1",
                "manufacturer": "Test",
                "model": "Printer",
            },
        ).json()
        assert test_client.get("/api/v1/printers").json()[0]["identifier"] == "PR-TEST-1"

        started = test_client.post(
            f"/api/v1/printers/{printer['id']}/orders/{order['id']}/start"
        )
        assert started.status_code == 200
        assert started.json()["printer"]["status"] == "printing"
        assert started.json()["printer"]["order_id"] == order["id"]
        assert test_client.get("/api/v1/orders").json()[0]["status"] == "printing"

        paused = test_client.post(f"/api/v1/printers/{printer['id']}/pause")
        assert paused.status_code == 200
        assert paused.json()["printer"]["status"] == "paused"
        assert test_client.get("/api/v1/orders").json()[0]["status"] == "paused"

        resumed = test_client.post(f"/api/v1/printers/{printer['id']}/resume")
        assert resumed.status_code == 200
        assert resumed.json()["printer"]["status"] == "printing"
        assert test_client.get("/api/v1/orders").json()[0]["status"] == "printing"
        assert test_client.post(f"/api/v1/printers/{printer['id']}/pause").status_code == 200
        assert test_client.post(f"/api/v1/printers/{printer['id']}/pause").status_code == 409
        completed = test_client.post(f"/api/v1/printers/{printer['id']}/complete")
        assert completed.status_code == 200
        assert completed.json()["printer"]["status"] == "available"
        listed_order = test_client.get("/api/v1/orders").json()[0]
        assert listed_order["status"] == "completed"
        assert listed_order["printer_id"] is None
        assert listed_order["completed_at"] is not None
        assert test_client.post(f"/api/v1/printers/{printer['id']}/complete").status_code == 409

        unreserved_order = test_client.post(
            "/api/v1/orders",
            json={
                "model_name": "Missing reservation test",
                "estimated_duration_minutes": 10,
                "materials": [
                    {
                        "material_id": material["id"],
                        "required_quantity": "0.2",
                        "unit": "kg",
                    }
                ],
            },
        ).json()
        with test_sessions() as session:
            order_material_ids = [
                order_material.id
                for order_material in session.query(OrderMaterial)
                .filter(OrderMaterial.order_id == unreserved_order["id"])
                .all()
            ]
            for allocation in session.query(MaterialAllocation).filter(
                MaterialAllocation.order_material_id.in_(order_material_ids)
            ):
                session.delete(allocation)
            session.commit()
        rejected_start = test_client.post(
            f"/api/v1/printers/{printer['id']}/orders/{unreserved_order['id']}/start"
        )
        assert rejected_start.status_code == 409
        assert test_client.get("/api/v1/orders").json()[0]["status"] == "pending"
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(engine)
        engine.dispose()


def test_accelerated_print_consumes_reserved_material_and_finishes_automatically() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    test_client = TestClient(app)
    try:
        material = test_client.post(
            "/api/v1/materials",
            json={
                "code": "PLA-SIMULATION",
                "name": "PLA simulation test",
                "material_type": "PLA",
                "unit": "kg",
            },
        ).json()
        supplier = test_client.post(
            "/api/v1/suppliers",
            json={"name": "Simulation test supplier"},
        ).json()
        test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-SIMULATION-1",
                "supplier_id": supplier["id"],
                "items": [
                    {
                        "material_id": material["id"],
                        "quantity": "1.0",
                        "unit": "kg",
                    }
                ],
            },
        )
        order = test_client.post(
            "/api/v1/orders",
            json={
                "model_name": "Accelerated print test",
                "estimated_duration_minutes": 1,
                "materials": [
                    {
                        "material_id": material["id"],
                        "required_quantity": "0.6",
                        "unit": "kg",
                    }
                ],
            },
        ).json()
        initial_stock = test_client.get("/api/v1/materials").json()[0]
        assert initial_stock["total_stock"] == "1.000"
        assert initial_stock["available_stock"] == "0.400"
        assert Decimal(order["allocations"][0]["quantity"]) == Decimal("0.600")

        printer = test_client.post(
            "/api/v1/printers",
            json={
                "identifier": "PR-SIMULATION",
                "manufacturer": "Test",
                "model": "Printer",
            },
        ).json()
        assert test_client.post(
            f"/api/v1/printers/{printer['id']}/orders/{order['id']}/start"
        ).status_code == 200
        with test_sessions() as session:
            active_order = session.get(ProductionOrder, order["id"])
            assert active_order is not None
            active_order.last_progress_at = datetime.now(UTC) - timedelta(seconds=10)
            session.commit()
        assert test_client.put(
            "/api/v1/simulation/speed",
            json={"speed_multiplier": 2},
        ).json()["speed_multiplier"] == 2
        with test_sessions() as session:
            active_order = session.get(ProductionOrder, order["id"])
            assert active_order is not None
            active_order.last_progress_at = datetime.now(UTC) - timedelta(seconds=5)
            session.commit()

        progressed = test_client.get("/api/v1/simulation/state").json()
        assert progressed["speed_multiplier"] == 2
        assert progressed["orders"][0]["progress_percent"] in {33, 34}
        progressed_consumption = Decimal(
            progressed["orders"][0]["materials"][0]["consumed_quantity"]
        )
        assert Decimal("0.200") <= progressed_consumption <= Decimal("0.203")
        progressed_stock = test_client.get("/api/v1/materials").json()[0]
        assert Decimal(progressed_stock["total_stock"]) < Decimal("1.000")

        assert test_client.put(
            f"/api/v1/printers/{printer['id']}/speed",
            json={"speed_percent": 150},
        ).json()["speed_percent"] == 150
        with test_sessions() as session:
            active_order = session.get(ProductionOrder, order["id"])
            active_printer = session.get(Printer, printer["id"])
            assert active_order is not None
            assert active_printer is not None
            active_order.last_progress_at = datetime.now(UTC) - timedelta(seconds=5)
            active_printer.temperature_updated_at = datetime.now(UTC) - timedelta(
                seconds=300
            )
            session.commit()
        faster_state = test_client.get("/api/v1/simulation/state").json()
        assert faster_state["orders"][0]["progress_percent"] > progressed["orders"][0][
            "progress_percent"
        ]
        hot_printer = faster_state["printers"][0]
        assert hot_printer["speed_percent"] == 150
        assert hot_printer["nozzle_temperature"] > 210
        assert hot_printer["bed_temperature"] > 60

        assert test_client.put(
            f"/api/v1/printers/{printer['id']}/speed",
            json={"speed_percent": 50},
        ).json()["speed_percent"] == 50
        with test_sessions() as session:
            active_order = session.get(ProductionOrder, order["id"])
            active_printer = session.get(Printer, printer["id"])
            assert active_order is not None
            assert active_printer is not None
            active_order.last_progress_at = datetime.now(UTC)
            active_printer.temperature_updated_at = datetime.now(UTC) - timedelta(
                seconds=300
            )
            session.commit()
        slower_state = test_client.get("/api/v1/simulation/state").json()
        cool_printer = slower_state["printers"][0]
        assert cool_printer["speed_percent"] == 50
        assert cool_printer["nozzle_temperature"] < hot_printer["nozzle_temperature"]
        assert cool_printer["bed_temperature"] < hot_printer["bed_temperature"]
        assert test_client.put(
            f"/api/v1/printers/{printer['id']}/speed",
            json={"speed_percent": 53},
        ).status_code == 422
        assert test_client.put(
            f"/api/v1/printers/{printer['id']}/speed",
            json={"speed_percent": 100},
        ).status_code == 200

        assert test_client.post(f"/api/v1/printers/{printer['id']}/pause").status_code == 200
        paused_state = test_client.get("/api/v1/simulation/state").json()
        paused_elapsed = paused_state["orders"][0]["elapsed_seconds"]
        paused_stock = test_client.get("/api/v1/materials").json()[0]["total_stock"]
        assert test_client.get("/api/v1/simulation/state").json()["orders"][0][
            "elapsed_seconds"
        ] == paused_elapsed
        assert test_client.get("/api/v1/materials").json()[0]["total_stock"] == paused_stock

        assert test_client.post(f"/api/v1/printers/{printer['id']}/resume").status_code == 200
        with test_sessions() as session:
            active_order = session.get(ProductionOrder, order["id"])
            assert active_order is not None
            active_order.last_progress_at = datetime.now(UTC) - timedelta(seconds=20)
            session.commit()
        completed_state = test_client.get("/api/v1/simulation/state").json()
        assert completed_state["orders"][0]["id"] == order["id"]
        assert completed_state["orders"][0]["status"] == "completed"
        completed_order = test_client.get("/api/v1/orders").json()[0]
        assert completed_order["status"] == "completed"
        assert completed_order["materials"][0]["consumed_quantity"] == "0.600"
        assert test_client.get("/api/v1/printers").json()[0]["status"] == "available"
        final_stock = test_client.get("/api/v1/materials").json()[0]
        assert final_stock["total_stock"] == "0.400"
        assert final_stock["available_stock"] == "0.400"
        with test_sessions() as session:
            idle_printer = session.get(Printer, printer["id"])
            assert idle_printer is not None
            idle_printer.temperature_updated_at = datetime.now(UTC) - timedelta(
                seconds=300
            )
            session.commit()
        idle_state = test_client.get("/api/v1/simulation/state").json()
        cooled_printer = idle_state["printers"][0]
        assert cooled_printer["status"] == "available"
        assert cooled_printer["nozzle_temperature"] < cool_printer["nozzle_temperature"]
        assert cooled_printer["bed_temperature"] < cool_printer["bed_temperature"]
        assert test_client.put(
            "/api/v1/simulation/speed",
            json={"speed_multiplier": 3},
        ).status_code == 422
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(engine)
        engine.dispose()


def test_store_purchase_splits_by_capacity_and_queue_can_be_reordered() -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    test_client = TestClient(app)
    try:
        initial = test_client.post(
            "/api/v1/purchases",
            json={
                "code": "PLA-PINK",
                "name": "PLA Pink",
                "material_type": "PLA",
                "unit": "kg",
                "brand": "Store",
                "quantity": "150",
            },
        )
        assert initial.status_code == 201
        assert Decimal(initial.json()["purchased_quantity"]) == Decimal(150)
        assert Decimal(initial.json()["queued_quantity"]) == Decimal(0)

        split = test_client.post(
            "/api/v1/purchases",
            json={
                "code": "PLA-PINK",
                "name": "PLA Pink",
                "material_type": "PLA",
                "unit": "kg",
                "brand": "Store",
                "quantity": "20",
            },
        )
        assert split.status_code == 201
        assert Decimal(split.json()["purchased_quantity"]) == Decimal(10)
        assert Decimal(split.json()["queued_quantity"]) == Decimal(10)
        pink_queue_id = split.json()["queue_entry_id"]

        green = test_client.post(
            "/api/v1/purchases",
            json={
                "code": "PLA-GREEN",
                "name": "PLA Green",
                "material_type": "PLA",
                "unit": "kg",
                "brand": "Store",
                "quantity": "5",
            },
        )
        assert green.status_code == 201
        assert Decimal(green.json()["purchased_quantity"]) == Decimal(0)
        green_queue_id = green.json()["queue_entry_id"]

        pink_material = next(
            item
            for item in test_client.get("/api/v1/materials").json()
            if item["name"] == "PLA Pink"
        )
        test_client.put("/api/v1/simulation/speed", json={"speed_multiplier": 200})
        printer = test_client.post(
            "/api/v1/printers",
            json={
                "identifier": "PR-QUEUE-TEST",
                "manufacturer": "Test",
                "model": "Printer",
            },
        ).json()

        for order_number in ("A", "B"):
            order = test_client.post(
                "/api/v1/orders",
                json={
                    "model_name": f"Capacity release {order_number}",
                    "estimated_duration_minutes": 1,
                    "materials": [
                        {
                            "material_id": pink_material["id"],
                            "required_quantity": "5",
                            "unit": "kg",
                        }
                    ],
                },
            )
            assert order.status_code == 201
            queue = test_client.get("/api/v1/purchase-queue").json()
            assert queue["items"][0]["id"] == pink_queue_id
            assert Decimal(queue["items"][0]["ready_quantity"]) == Decimal(0)
            assert Decimal(queue["items"][1]["ready_quantity"]) == Decimal(0)

            started = test_client.post(
                f"/api/v1/printers/{printer['id']}/orders/{order.json()['id']}/start"
            )
            assert started.status_code == 200
            with test_sessions() as session:
                active_order = session.get(ProductionOrder, order.json()["id"])
                assert active_order is not None
                active_order.last_progress_at = datetime.now(UTC) - timedelta(seconds=1)
                session.commit()
            completed = test_client.get("/api/v1/simulation/state").json()
            completed_order = next(
                item for item in completed["orders"] if item["id"] == order.json()["id"]
            )
            assert completed_order["status"] == "completed"

            queue = test_client.get("/api/v1/purchase-queue").json()
            assert Decimal(queue["items"][0]["ready_quantity"]) == Decimal(5)
            if order_number == "A":
                oversized_purchase = test_client.post(
                    f"/api/v1/purchase-queue/{pink_queue_id}/confirm",
                    json={"quantity": "6"},
                )
                assert oversized_purchase.status_code == 409
                assert Decimal(oversized_purchase.json()["detail"]["ready_quantity"]) == Decimal(5)
                purchase = test_client.post(
                    f"/api/v1/purchase-queue/{pink_queue_id}/confirm",
                    json={"quantity": "5"},
                )
                assert purchase.status_code == 200
                assert Decimal(purchase.json()["remaining_quantity"]) == Decimal(5)

        reordered = test_client.put(
            "/api/v1/purchase-queue/order",
            json={"entry_ids": [green_queue_id, pink_queue_id]},
        )
        assert reordered.status_code == 200
        assert reordered.json()["items"][0]["id"] == green_queue_id
        assert Decimal(reordered.json()["items"][0]["ready_quantity"]) == Decimal(5)
        assert Decimal(reordered.json()["items"][1]["ready_quantity"]) == Decimal(0)

        green_purchase = test_client.post(
            f"/api/v1/purchase-queue/{green_queue_id}/confirm",
            json={"quantity": "5"},
        )
        assert green_purchase.status_code == 200
        assert Decimal(green_purchase.json()["remaining_quantity"]) == Decimal(0)
        remaining_queue = test_client.get("/api/v1/purchase-queue").json()["items"]
        assert len(remaining_queue) == 1
        assert remaining_queue[0]["id"] == pink_queue_id
        assert Decimal(remaining_queue[0]["remaining_quantity"]) == Decimal(5)

        supplier = test_client.post(
            "/api/v1/suppliers",
            json={"name": "Capacity test supplier"},
        ).json()
        over_capacity_delivery = test_client.post(
            "/api/v1/deliveries",
            json={
                "delivery_number": "IN-OVER-CAPACITY",
                "supplier_id": supplier["id"],
                "items": [
                    {
                        "material_id": pink_material["id"],
                        "quantity": "0.001",
                        "unit": "kg",
                    }
                ],
            },
        )
        assert over_capacity_delivery.status_code == 409
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def test_admin_reset_requires_pin_and_clears_or_restores_workshop(
    tmp_path, monkeypatch
) -> None:
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    test_sessions = sessionmaker(bind=engine, expire_on_commit=False)
    reset_token: list[SecretStr | None] = [None]
    monkeypatch.setattr(estimate_server, "LOGS_PATH", tmp_path / "logs.json")

    def override_get_db():
        with test_sessions() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    app.dependency_overrides[get_admin_reset_token] = lambda: reset_token[0]
    test_client = TestClient(app)
    try:
        with test_sessions() as session:
            session.add(
                Material(
                    code="OLD-MATERIAL",
                    name="Old material",
                    material_type="PLA",
                    unit="kg",
                )
            )
            session.commit()
        estimate_server.save_logs(
            [{"id": "old-log", "timestamp": datetime.now(UTC).isoformat()}]
        )

        assert test_client.get("/api/v1/admin/reset-status").json() == {
            "enabled": False
        }
        disabled = test_client.post(
            "/api/v1/admin/workshop-data/reset",
            json={"mode": "clear", "pin": "unused-reset-pin"},
        )
        assert disabled.status_code == 503

        reset_token[0] = SecretStr("valid-reset-pin-123")
        unauthorized = test_client.post(
            "/api/v1/admin/workshop-data/reset",
            json={"mode": "clear", "pin": "wrong-reset-pin"},
        )
        assert unauthorized.status_code == 403
        assert len(test_client.get("/api/v1/materials").json()) == 1
        assert estimate_server.load_logs()[0]["id"] == "old-log"

        demo_log = {
            "timestamp": datetime.now(UTC).isoformat(),
            "kind": "production",
            "category": "analytics-demo",
            "title": "Демо-график",
            "description": "Событие, связанное с графиками.",
        }
        default = test_client.post(
            "/api/v1/admin/workshop-data/reset",
            json={
                "mode": "default",
                "pin": "valid-reset-pin-123",
                "demo_logs": [demo_log],
            },
        )
        assert default.status_code == 200
        assert default.json()["material_count"] == 3
        assert default.json()["printer_count"] == 1
        assert default.json()["order_count"] == 1
        assert 65 <= default.json()["fill_percent"] <= 85
        assert default.json()["log_count"] == len(estimate_server.load_logs())
        assert len(test_client.get("/api/v1/materials").json()) == 3
        printers_response = test_client.get("/api/v1/printers").json()
        orders_response = test_client.get("/api/v1/orders").json()
        assert len(printers_response) == 1
        assert len(orders_response) == 1
        assert orders_response[0]["status"] == "pending"
        warehouse = test_client.get("/api/v1/purchase-queue").json()["warehouse"]
        actual_fill = Decimal(warehouse["occupied_kg"]) / Decimal(
            warehouse["capacity_kg"]
        ) * 100
        assert Decimal(65) <= actual_fill <= Decimal(85)
        assert len(test_client.get("/api/v1/purchase-queue").json()["items"]) == 0

        started = test_client.post(
            f"/api/v1/printers/{printers_response[0]['id']}/orders/{orders_response[0]['id']}/start"
        )
        assert started.status_code == 200
        queued_purchase = test_client.post(
            "/api/v1/purchases",
            json={
                "code": "PLA-DEMO",
                "name": "PLA Matte",
                "material_type": "PLA",
                "unit": "kg",
                "brand": "Bambu Lab",
                "quantity": "200",
            },
        )
        assert queued_purchase.status_code == 201
        assert test_client.get("/api/v1/purchase-queue").json()["items"]

        cleared = test_client.post(
            "/api/v1/admin/workshop-data/reset",
            json={"mode": "clear", "pin": "valid-reset-pin-123"},
        )
        assert cleared.status_code == 200
        assert cleared.json()["log_count"] == 0
        assert test_client.get("/api/v1/materials").json() == []
        assert test_client.get("/api/v1/orders").json() == []
        assert test_client.get("/api/v1/printers").json() == []
        assert test_client.get("/api/v1/purchase-queue").json()["items"] == []
        assert test_client.get("/api/logs?days=30").json()["logs"] == []
        assert test_client.get("/api/v1/purchase-queue").json()["warehouse"][
            "capacity_kg"
        ] == "160.000"
    finally:
        app.dependency_overrides.clear()
        Base.metadata.drop_all(engine)
        engine.dispose()
