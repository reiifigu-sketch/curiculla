from __future__ import annotations

import csv
import io
import json
import threading
import uuid
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

if __package__:
    from backend.estimate import calculate_print_time
else:
    from estimate import calculate_print_time

LOGS_PATH = Path(__file__).with_name("logs.json")
LOG_KINDS = {"production", "audit"}
LOG_LOCK = threading.Lock()


def load_logs() -> list[dict]:
    if not LOGS_PATH.exists():
        return []
    try:
        payload = json.loads(LOGS_PATH.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError) as error:
        raise RuntimeError(f"Не удалось прочитать журнал: {error}") from error
    if not isinstance(payload, list):
        raise TypeError("Файл журнала имеет неверный формат")
    if any(not isinstance(entry, dict) for entry in payload):
        raise TypeError("Файл журнала имеет неверный формат")
    return payload


def save_logs(logs: list[dict]) -> None:
    temporary_path = LOGS_PATH.with_suffix(".tmp")
    temporary_path.write_text(
        json.dumps(logs, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    temporary_path.replace(LOGS_PATH)


def replace_logs(logs: list[dict]) -> list[dict]:
    with LOG_LOCK:
        previous_logs = load_logs()
        save_logs(logs)
        return previous_logs


def create_log(payload: dict) -> dict:
    kind = str(payload.get("kind", ""))
    title = str(payload.get("title", "")).strip()
    description = str(payload.get("description", "")).strip()
    if kind not in LOG_KINDS:
        raise ValueError("Тип журнала должен быть production или audit")
    if not title or not description:
        raise ValueError("Заголовок и описание обязательны")

    log = {
        "id": str(uuid.uuid4()),
        "timestamp": datetime.now(UTC).isoformat(),
        "kind": kind,
        "category": str(payload.get("category", "system")).strip() or "system",
        "title": title,
        "description": description,
        "actor": str(payload.get("actor", "Система")).strip() or "Система",
        "target": str(payload.get("target", "")).strip(),
        "severity": str(payload.get("severity", "info")).strip() or "info",
    }
    with LOG_LOCK:
        logs = load_logs()
        logs.append(log)
        save_logs(logs)
    return log


def filter_logs(query: dict[str, list[str]]) -> list[dict]:
    kind = (query.get("kind", ["all"])[0] or "all").lower()
    try:
        days = int(query.get("days", ["30"])[0])
    except ValueError as error:
        raise ValueError("Период должен быть числом") from error
    if kind not in {"all", *LOG_KINDS}:
        raise ValueError("Некорректный тип журнала")
    if days not in {7, 30, 90}:
        raise ValueError("Допустимые периоды: 7, 30 или 90 дней")

    threshold = datetime.now(UTC) - timedelta(days=days)
    logs = load_logs()
    filtered: list[tuple[datetime, dict]] = []
    for log in logs:
        if kind != "all" and log.get("kind") != kind:
            continue
        try:
            timestamp = datetime.fromisoformat(str(log.get("timestamp", "")))
        except ValueError:
            continue
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=UTC)
        else:
            timestamp = timestamp.astimezone(UTC)
        if timestamp >= threshold:
            filtered.append((timestamp, log))
    return [log for _, log in sorted(filtered, key=lambda item: item[0], reverse=True)]


def build_csv(logs: list[dict]) -> str:
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Дата и время", "Тип", "Категория", "Заголовок", "Описание", "Исполнитель", "Объект", "Серьёзность"])
    for log in logs:
        writer.writerow([
            log.get("timestamp", ""),
            "Производство" if log.get("kind") == "production" else "Действия",
            log.get("category", ""),
            log.get("title", ""),
            log.get("description", ""),
            log.get("actor", ""),
            log.get("target", ""),
            log.get("severity", ""),
        ])
    return output.getvalue()


def build_txt(logs: list[dict]) -> str:
    lines = [
        "ЖУРНАЛ СОБЫТИЙ CURRICULLA",
        "",
    ]
    for log in logs:
        kind = "Производство" if log.get("kind") == "production" else "Действия пользователей"
        lines.extend([
            f"{log.get('timestamp', '')} | {kind} | {log.get('category', '')}",
            f"Заголовок: {log.get('title', '')}",
            f"Описание: {log.get('description', '')}",
            f"Исполнитель: {log.get('actor', '')}",
            f"Объект: {log.get('target', '') or '—'}",
            f"Серьёзность: {log.get('severity', 'info')}",
            "",
        ])
    return "\n".join(lines)


class EstimateHandler(BaseHTTPRequestHandler):
    def send_body(self, status: int, body: bytes, content_type: str, disposition: str | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        if disposition:
            self.send_header("Content-Disposition", disposition)
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_body(status, body, "application/json; charset=utf-8")

    def do_OPTIONS(self) -> None:
        self.send_json(200, {})

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        try:
            if parsed.path == "/api/logs":
                self.send_json(200, {"logs": filter_logs(query)})
                return
            if parsed.path == "/api/logs/export":
                export_format = (query.get("format", ["csv"])[0] or "csv").lower()
                logs = filter_logs(query)
                if export_format == "txt":
                    export_body = build_txt(logs).encode("utf-8")
                    content_type = "text/plain; charset=utf-8"
                    filename = "curricula-logs.txt"
                elif export_format == "csv":
                    export_body = build_csv(logs).encode("utf-8-sig")
                    content_type = "text/csv; charset=utf-8"
                    filename = "curricula-logs.csv"
                else:
                    self.send_json(400, {"error": "Формат экспорта должен быть csv или txt"})
                    return
                self.send_body(
                    200,
                    export_body,
                    content_type,
                    f'attachment; filename="{filename}"',
                )
                return
        except (RuntimeError, ValueError) as error:
            self.send_json(500 if isinstance(error, RuntimeError) else 400, {"error": str(error)})
            return
        self.send_json(404, {"error": "Endpoint not found"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/logs":
            try:
                content_length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(content_length).decode("utf-8"))
                self.send_json(201, {"log": create_log(payload)})
            except (KeyError, ValueError, json.JSONDecodeError, TypeError, RuntimeError) as error:
                status = 500 if isinstance(error, RuntimeError) else 400
                self.send_json(status, {"error": str(error)})
            return

        if parsed.path != "/api/estimate":
            self.send_json(404, {"error": "Endpoint not found"})
            return

        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(content_length).decode("utf-8"))
            result = calculate_print_time(
                file_bytes=int(payload.get("file_bytes", 0)),
                quantity=int(payload.get("quantity", 1)),
                material=str(payload.get("material", "")),
                printer=str(payload.get("printer", "")),
                layer_height_mm=float(payload.get("layer_height_mm", 0.20)),
                infill=int(payload.get("infill", 20)),
                supports=bool(payload.get("supports", True)),
                priority=str(payload.get("priority", "Обычный")),
            )
            self.send_json(200, result)
        except (KeyError, ValueError, json.JSONDecodeError, TypeError) as error:
            self.send_json(400, {"error": str(error)})

    def log_message(self, format: str, *args: object) -> None:
        print(f"{self.address_string()} - {format % args}")


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 8765), EstimateHandler)
    print("Print-time backend listening on http://127.0.0.1:8765")
    server.serve_forever()
