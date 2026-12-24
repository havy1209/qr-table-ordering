-- Các cột/bảng code cần nhưng schema.sql chưa có. Chạy 1 lần, sau schema.sql
ALTER TABLE menu_items
  ADD COLUMN image_url VARCHAR(500) NULL,
  ADD COLUMN description TEXT NULL;

CREATE TABLE IF NOT EXISTS menu_item_options (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  menu_item_id BIGINT NOT NULL,
  option_type VARCHAR(30) NOT NULL,
  option_name VARCHAR(100) NOT NULL,
  extra_price DECIMAL(12,2) NOT NULL DEFAULT 0,
  FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
);

ALTER TABLE bills_payments
  ADD COLUMN paid_at DATETIME NULL,
  ADD COLUMN customer_email VARCHAR(100) NULL,
  ADD COLUMN merge_rank INT NOT NULL DEFAULT 0;

-- Tài khoản ban đầu (mật khẩu 123456)
INSERT INTO users (id, username, password_hash, role, email) VALUES
  (UUID(), 'admin',     '$2b$10$NAvtJ.jsoEY4ySWSuXR4y.SHvDMIC3.ggw0RT06jMvk/1v5hS5Us6', 'ADMIN',   'admin@vres.local'),
  (UUID(), 'thungan01', '$2b$10$NAvtJ.jsoEY4ySWSuXR4y.SHvDMIC3.ggw0RT06jMvk/1v5hS5Us6', 'CASHIER', 'thungan01@vres.local'),
  (UUID(), 'bep01',     '$2b$10$NAvtJ.jsoEY4ySWSuXR4y.SHvDMIC3.ggw0RT06jMvk/1v5hS5Us6', 'KITCHEN', 'bep01@vres.local');
