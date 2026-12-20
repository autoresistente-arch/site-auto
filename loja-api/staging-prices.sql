INSERT INTO products (name, description, price_cents, stock, image_url, active)
SELECT 'Produto Teste', 'Descrição do produto de exemplo', 100, 10,
  'https://via.placeholder.com/300', 1
WHERE NOT EXISTS (SELECT 1 FROM products WHERE name = 'Produto Teste');

UPDATE products SET price_cents = 100 WHERE active = 1;
