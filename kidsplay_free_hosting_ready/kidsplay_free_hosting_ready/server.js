const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const path = require("path");

const app = express();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.set("trust proxy", 1);

app.use(session({
  store: new PgSession({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "development-only-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY, label TEXT UNIQUE NOT NULL, price NUMERIC(10,2) NOT NULL DEFAULT 0,
      stock INTEGER NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE
    );
    CREATE TABLE IF NOT EXISTS orders (
      id BIGSERIAL PRIMARY KEY, customer_name TEXT NOT NULL, contact TEXT NOT NULL,
      package_label TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1,
      total NUMERIC(10,2) NOT NULL, note TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'Pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  const defaults = [["1 Pack",49,100],["2 Pack",89,100],["5 Pack",199,100],["10 Pack",349,100],["20 Pack",649,100],["30 Pack",899,100],["Custom",0,100]];
  for (const [label, price, stock] of defaults) {
    await pool.query(
      "INSERT INTO products(label,price,stock) VALUES($1,$2,$3) ON CONFLICT(label) DO NOTHING",
      [label, price, stock]
    );
  }
}
const adminOnly = (req,res,next) => req.session && req.session.isAdmin ? next() : res.status(401).json({error:"Admin login required"});
app.get("/api/health", (req,res) => res.json({ok:true, service:"POWER RANGER PREMIUM STORE"}));
app.get("/api/products", async (req,res) => {
  try { const r = await pool.query("SELECT id,label,price,stock FROM products WHERE active=true ORDER BY id"); res.json(r.rows); }
  catch(e) { console.error(e); res.status(500).json({error:"Could not load products"}); }
});
app.post("/api/orders", async (req,res) => {
  const {customer_name,contact,package_label,quantity=1,note=""} = req.body || {};
  const qty = Math.max(1, Math.min(100, parseInt(quantity,10) || 1));
  if (!customer_name || !contact || !package_label) return res.status(400).json({error:"Please fill all required fields"});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const p = await client.query("SELECT * FROM products WHERE label=$1 AND active=true FOR UPDATE",[package_label]);
    if (!p.rowCount) throw new Error("Selected package is unavailable");
    const product = p.rows[0];
    if (Number(product.stock) < qty) throw new Error("Not enough stock available");
    const total = Number(product.price) * qty;
    const o = await client.query(
      "INSERT INTO orders(customer_name,contact,package_label,quantity,total,note) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
      [customer_name.trim(),contact.trim(),package_label,qty,total,String(note).slice(0,500)]
    );
    await client.query("UPDATE products SET stock=stock-$1 WHERE id=$2",[qty,product.id]);
    await client.query("COMMIT");
    res.json({ok:true,order_id:o.rows[0].id,total});
  } catch(e) { await client.query("ROLLBACK"); res.status(400).json({error:e.message || "Order failed"}); }
  finally { client.release(); }
});
app.post("/api/admin/login", (req,res) => {
  const email = process.env.ADMIN_EMAIL, password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return res.status(503).json({error:"Admin credentials are not configured on the host"});
  if (req.body.email !== email || req.body.password !== password) return res.status(401).json({error:"Incorrect email or password"});
  req.session.isAdmin = true; res.json({ok:true});
});
app.post("/api/admin/logout", adminOnly, (req,res) => req.session.destroy(() => res.json({ok:true})));
app.get("/api/admin/me", (req,res) => res.json({isAdmin:!!(req.session && req.session.isAdmin)}));
app.get("/api/admin/products", adminOnly, async (req,res) => {
  const r = await pool.query("SELECT * FROM products ORDER BY id"); res.json(r.rows);
});
app.put("/api/admin/products/:id", adminOnly, async (req,res) => {
  const price = Number(req.body.price), stock = parseInt(req.body.stock,10);
  if (!Number.isFinite(price) || price < 0 || !Number.isInteger(stock) || stock < 0) return res.status(400).json({error:"Invalid price or stock"});
  await pool.query("UPDATE products SET price=$1,stock=$2,active=$3 WHERE id=$4",[price,stock,req.body.active !== false,req.params.id]);
  res.json({ok:true});
});
app.get("/api/admin/orders", adminOnly, async (req,res) => {
  const r = await pool.query("SELECT * FROM orders ORDER BY created_at DESC"); res.json(r.rows);
});
app.patch("/api/admin/orders/:id", adminOnly, async (req,res) => {
  const allowed = ["Pending","Confirmed","Completed","Cancelled"];
  if (!allowed.includes(req.body.status)) return res.status(400).json({error:"Invalid status"});
  await pool.query("UPDATE orders SET status=$1 WHERE id=$2",[req.body.status,req.params.id]); res.json({ok:true});
});
app.delete("/api/admin/orders/:id", adminOnly, async (req,res) => {
  await pool.query("DELETE FROM orders WHERE id=$1",[req.params.id]); res.json({ok:true});
});
app.get("/api/admin/export.csv", adminOnly, async (req,res) => {
  const r = await pool.query("SELECT id,customer_name,contact,package_label,quantity,total,note,status,created_at FROM orders ORDER BY created_at DESC");
  const keys = ["id","customer_name","contact","package_label","quantity","total","note","status","created_at"];
  const esc = v => `"${String(v ?? "").replace(/"/g,'""')}"`;
  const csv = [keys.join(","), ...r.rows.map(row => keys.map(k=>esc(row[k])).join(","))].join("\r\n");
  res.setHeader("Content-Type","text/csv; charset=utf-8"); res.setHeader("Content-Disposition",'attachment; filename="kidsplay-orders.csv"'); res.send("\uFEFF"+csv);
});
app.use(express.static(path.join(__dirname,"public")));
app.get("*", (req,res) => res.sendFile(path.join(__dirname,"public/index.html")));
initDb().then(() => app.listen(PORT,"0.0.0.0",()=>console.log(`Store running on ${PORT}`)))
  .catch(e => { console.error("Database initialization failed:",e); process.exit(1); });
