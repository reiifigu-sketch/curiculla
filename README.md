# curiculla
# CURICULLA

React application with a FastAPI backend and PostgreSQL database.

## Local development

Requirements: Node.js, pnpm, Python 3.13+, and PostgreSQL.

1. Create a PostgreSQL role and database named `curriculla`.
2. Copy `.env.example` to `.env` and set `CURICULLA_DATABASE_URL` with the local database credentials. Do not commit `.env`.
3. Install backend dependencies and apply database migrations:

   ```powershell
   python -m venv backend\.venv
   backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
   backend\.venv\Scripts\alembic.exe upgrade head
   ```

   If you need to preserve an existing local `backend\logs.json`, import it after migration:

   ```powershell
   backend\.venv\Scripts\python.exe backend\import_legacy_logs.py
   ```

   The importer is idempotent for records with IDs. Keep private log data out of source control.

4. Start the API and frontend in separate terminals:

   ```powershell
   pnpm backend
   pnpm dev
   ```

The API listens on `http://127.0.0.1:8765`. OpenAPI documentation is available at `/docs`.

The current page is remembered in the browser tab and restored after a reload (`Ctrl+R`). Printer details and built-in catalog model details are restored with their selected item when possible.

## Inventory and order workflow

When the database connection is healthy, the frontend loads materials, production orders, and printers from the API. Filament is stored and exchanged through the API in grams, resin in milliliters; the interface displays these quantities as kilograms and liters. The migration to canonical units converts existing stock, reservations, movements, and purchase queue quantities; back up an existing database before applying migrations.

In the Materials page, create a material card, receive a delivery with supplier, batch number, and recommended-use date, then create an order. The stock table exposes movement history and manual adjustments; reductions are limited to unreserved, unexpired stock, and additions are checked against warehouse capacity. Confirmed orders reserve eligible batches using FEFO; orders with insufficient stock are saved to the stop list without partial reservation. Start a waiting order to begin its simulated print timer. Material is consumed in proportion to print progress, pausing stops both the timer and consumption, and reaching the estimated duration completes the order and frees the printer automatically. Change the production-time multiplier in Settings (1× to 200×), or adjust a printer's job speed (50–150%) in its control panel; both settings are saved in PostgreSQL and affect active print progress. Nozzle and bed temperatures follow material-specific target temperatures, rise more quickly for higher job speeds, and cool toward room temperature when printing stops. These are software simulations, not telemetry from connected physical printers.

If the database is unavailable, the interface clearly indicates demo mode and retains the sample data. The application event log is stored in PostgreSQL. The protected default workshop reset replaces existing workshop records with a demo dataset containing 90 days of explicitly marked synthetic history: 36 completed/failed print jobs, stock receipts and consumption, printer events, and three maintenance intervals. These records are for demonstrating reports and logs, not real workshop activity.

Printer status, event history, and maintenance records are database-backed. A maintenance record captures the work, notes, performer, start/completion, and next due date; completion returns the printer to service. A running or paused print can be marked failed with a reason, and stock consumption is retained only up to the recorded print progress. Rejected parts are a separate quality metric and are not yet tracked. Printer telemetry remains simulated; printer editing/deletion and order editing/deletion are not yet database-backed.

Run backend tests with:

```powershell
backend\.venv\Scripts\python.exe -m pytest backend\tests -q
```

The PostgreSQL FEFO concurrency and printer-workflow integration test is opt-in. Create a separate, empty local database whose name contains `test`, configure `CURICULLA_DATABASE_URL` to that database, and run migrations. Then set `CURICULLA_TEST_DATABASE_URL` to the same test database and run:

```powershell
backend\.venv\Scripts\python.exe -m pytest backend\tests\test_postgres_integration.py -q
```

Do not point these commands at a database containing application data. The integration test refuses non-local hosts and database names without `test`.
