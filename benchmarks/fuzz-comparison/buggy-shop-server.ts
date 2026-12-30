import { createServer, type Server } from "node:http";

const SHOP_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Buggy Shop Benchmark</title>
    <style>
      body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
      .row { display: flex; gap: 0.75rem; flex-wrap: wrap; margin: 1rem 0; align-items: center; }
      button { padding: 0.5rem 0.9rem; cursor: pointer; }
      input { padding: 0.45rem 0.65rem; min-width: 14rem; }
      .card { border: 1px solid #d4d4d8; border-radius: 8px; padding: 1rem; margin-top: 1rem; }
    </style>
  </head>
  <body>
    <h1>Buggy Shop</h1>
    <div class="row">
      <label for="search">Filter items</label>
      <input id="search" data-testid="search" placeholder="Search catalog..." />
      <button type="button" data-testid="details">Toggle Details</button>
    </div>

    <div class="card">
      <div>Items: <strong data-testid="qty">1</strong></div>
      <div>Coupon: <strong data-testid="coupon-state">none</strong></div>
      <div>Total: $<strong data-testid="total">100</strong></div>
      <div>Status: <strong data-testid="status">idle</strong></div>
      <div class="row">
        <button type="button" data-testid="add">Add Item</button>
        <button type="button" data-testid="decrement">Decrement</button>
        <button type="button" data-testid="coupon">Apply Coupon</button>
        <button type="button" data-testid="checkout">Checkout</button>
        <button type="button" data-testid="reset">Reset</button>
      </div>
    </div>

    <div id="drawer" class="card" hidden>
      <h2>Order details</h2>
      <p data-testid="drawer-text">Standard shipping included.</p>
    </div>

    <ul id="results" data-testid="results"></ul>

    <script>
      const items = ["Widget", "Gadget", "Gizmo", "Sprocket"];
      let qty = 1;
      let couponApplied = false;
      let checkoutClicks = 0;
      let status = "idle";
      let drawerOpen = false;
      let settleTimer = null;

      const byId = (id) => document.querySelector('[data-testid="' + id + '"]');
      const computeTotal = () => qty * 100 - (couponApplied ? 150 : 0);

      function render() {
        byId("qty").textContent = String(qty);
        byId("coupon-state").textContent = couponApplied ? "SAVE150" : "none";
        byId("total").textContent = String(computeTotal());
        byId("status").textContent = status;
        document.getElementById("drawer").hidden = !drawerOpen;
      }

      byId("add").addEventListener("click", () => {
        qty += 1;
        render();
      });

      // Bug 1: applying coupon and decrementing allows total to drop below $0.
      byId("decrement").addEventListener("click", () => {
        if (qty > 0) qty -= 1;
        render();
      });

      byId("coupon").addEventListener("click", () => {
        couponApplied = true;
        render();
      });

      byId("details").addEventListener("click", () => {
        drawerOpen = !drawerOpen;
        render();
      });

      // Bug 2: double-clicking Checkout clears the settlement timer and stays stuck submitting.
      byId("checkout").addEventListener("click", () => {
        checkoutClicks += 1;
        status = "submitting";
        render();
        if (checkoutClicks === 1) {
          settleTimer = setTimeout(() => {
            status = "idle";
            checkoutClicks = 0;
            render();
          }, 200);
        } else if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
      });

      // Bug 3: opening details and filtering with special characters throws an uncaught TypeError.
      byId("search").addEventListener("input", (event) => {
        const raw = String(event.target.value || "");
        const list = byId("results");
        list.innerHTML = "";
        if (drawerOpen && /[<>"'&🚀]/.test(raw)) {
          throw new TypeError("Unsafe filter input while details drawer is open: " + raw);
        }
        const filtered = items.filter((item) => item.toLowerCase().includes(raw.trim().toLowerCase()));
        for (const item of filtered) {
          const li = document.createElement("li");
          li.textContent = item;
          list.appendChild(li);
        }
      });

      byId("reset").addEventListener("click", () => {
        qty = 1;
        couponApplied = false;
        checkoutClicks = 0;
        status = "idle";
        drawerOpen = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        render();
      });

      render();
    </script>
  </body>
</html>`;

export interface StartedShopServer {
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

/** Start the self-contained Buggy Shop benchmark app on loopback. */
export async function startBuggyShopServer(): Promise<StartedShopServer> {
  const server = createServer((req, res) => {
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(SHOP_HTML);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for buggy shop server");
  }
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

if (import.meta.main) {
  const shop = await startBuggyShopServer();
  console.log(shop.url);
}
