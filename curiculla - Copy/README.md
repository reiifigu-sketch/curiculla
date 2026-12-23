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

4. Start the API and frontend in separate terminals:

   ```powershell
   pnpm backend
   pnpm dev
   ```

The API listens on `http://127.0.0.1:8765`. OpenAPI documentation is available at `/docs`.

The current page is remembered in the browser tab and restored after a reload (`Ctrl+R`). Printer details and built-in catalog model details are restored with their selected item when possible.

## Inventory and order workflow

When the database connection is healthy, the frontend loads materials, production orders, and printers from the API. In the Materials page, create a material card, receive a delivery with supplier, batch number, and recommended-use date, then create an order. Confirmed orders reserve eligible batches using FEFO; orders with insufficient stock are saved to the stop list without partial reservation. Start a waiting order to begin its simulated print timer. Material is consumed in proportion to print progress, pausing stops both the timer and consumption, and reaching the estimated duration completes the order and frees the printer automatically. Change the production-time multiplier in Settings (1× to 200×), or adjust a printer's job speed (50–150%) in its control panel; both settings are saved in PostgreSQL and affect active print progress. Nozzle and bed temperatures follow material-specific target temperatures, rise more quickly for higher job speeds, and cool toward room temperature when printing stops. These are software simulations, not telemetry from connected physical printers.

If the database is unavailable, the interface clearly indicates demo mode and retains the sample data. Physical printer telemetry, maintenance state, printer editing/deletion, order editing/deletion, and the legacy JSON-backed log are not yet database-backed.

Run backend tests with:

```powershell
backend\.venv\Scripts\python.exe -m pytest backend\tests -q
```
