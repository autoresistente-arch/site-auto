CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  image_url TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  total_cents INTEGER NOT NULL CHECK (total_cents > 0),
  payment_provider TEXT NOT NULL,
  payment_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0)
);

CREATE TABLE IF NOT EXISTS order_inventory (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id),
  deducted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS order_shipping (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id),
  customer_phone TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  state TEXT NOT NULL,
  street TEXT NOT NULL,
  street_number TEXT NOT NULL,
  complement TEXT NOT NULL DEFAULT '',
  neighborhood TEXT NOT NULL,
  city TEXT NOT NULL
);

INSERT INTO products (name, description, price_cents, stock, image_url, active)
SELECT 'Piteira de vidro 7 cm', 'Piteira de vidro de 7 cm', 500, 20,
  'assets/img/piteira_de_vidro_7cm_02-78f4b616-025gwxtz67.webp', 1
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Piteira de vidro 7 cm');

INSERT INTO products (name, description, price_cents, stock, image_url, active)
SELECT 'Tabest Virginia Gold 25 g', 'Tabaco Tabest Virginia Gold, embalagem de 25 g', 1600, 20,
  'assets/img/tabest.jpeg', 1
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Tabest Virginia Gold 25 g');

INSERT INTO products (name, description, price_cents, stock, image_url, active)
SELECT 'Lúpulo Smoke Hops', 'Lúpulo Smoke Hops para blend', 1500, 20,
  'assets/img/lupulo.jpg', 1
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Lúpulo Smoke Hops');
