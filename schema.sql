-- ====================================================================
-- HỆ THỐNG QUẢN LÝ BÀN & ĐẶT MÓN TẠI BÀN (QR TABLE ORDERING SYSTEM)
-- DATABASE SCHEMA CHUẨN HÓA 100% THEO TÀI LIỆU SRS (IEEE 830)
-- ====================================================================

-- 1. Bảng Quản trị người dùng & Phân quyền RBAC (users)
CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(36) PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'CASHIER', 'KITCHEN')),
    email VARCHAR(100) UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 2. Bảng Danh mục món ăn (categories)
CREATE TABLE IF NOT EXISTS categories (
    id INT PRIMARY KEY AUTO_INCREMENT,
    name VARCHAR(100) NOT NULL
);

-- 3. Bảng Món ăn trong thực đơn (menu_items)
CREATE TABLE IF NOT EXISTS menu_items (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    category_id INT NOT NULL,
    name VARCHAR(150) NOT NULL,
    price DECIMAL(12,2) NOT NULL CHECK (price >= 0),
    is_available BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_menu_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
);

-- 4. Bảng Sơ đồ bàn & Mã QR Token (tables)
CREATE TABLE IF NOT EXISTS tables (
    id VARCHAR(36) PRIMARY KEY,
    table_number VARCHAR(20) UNIQUE NOT NULL,
    zone VARCHAR(50) NOT NULL,
    status VARCHAR(20) DEFAULT 'EMPTY' CHECK (status IN ('EMPTY', 'OCCUPIED', 'BILLING')),
    qr_token VARCHAR(255) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 5. Bảng Mã giảm giá & Khuyến mãi (vouchers)
CREATE TABLE IF NOT EXISTS vouchers (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    code VARCHAR(30) UNIQUE NOT NULL,
    discount_percent INT DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
    max_discount_amount DECIMAL(12,2) DEFAULT 0,
    min_bill_amount DECIMAL(12,2) DEFAULT 0,
    valid_from DATETIME NOT NULL,
    valid_to DATETIME NOT NULL,
    usage_limit INT DEFAULT 100,
    used_count INT DEFAULT 0,
    is_active BOOLEAN DEFAULT TRUE
);

-- 6. Bảng Hóa đơn & Thanh toán (bills & payments)
CREATE TABLE IF NOT EXISTS bills_payments (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    table_id VARCHAR(36) NOT NULL,
    voucher_id BIGINT NULL,
    subtotal DECIMAL(12,2) DEFAULT 0.00,
    discount_amount DECIMAL(12,2) DEFAULT 0.00,
    final_amount DECIMAL(12,2) DEFAULT 0.00,
    payment_method VARCHAR(20) DEFAULT 'CASH' CHECK (payment_method IN ('CASH', 'VIETQR', 'CARD')),
    is_paid BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_bill_table FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE CASCADE,
    CONSTRAINT fk_bill_voucher FOREIGN KEY (voucher_id) REFERENCES vouchers(id) ON DELETE SET NULL
);

-- 7. Bảng Chi tiết đặt món theo lượt (orders & order_items)
CREATE TABLE IF NOT EXISTS orders_order_items (
    id BIGINT PRIMARY KEY AUTO_INCREMENT,
    table_id VARCHAR(36) NOT NULL,
    bill_id BIGINT NOT NULL,
    menu_item_id BIGINT NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    custom_notes TEXT NULL,
    status VARCHAR(20) DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COOKING', 'READY', 'SERVED')),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_order_table FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE CASCADE,
    CONSTRAINT fk_order_bill FOREIGN KEY (bill_id) REFERENCES bills_payments(id) ON DELETE CASCADE,
    CONSTRAINT fk_order_item FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE RESTRICT
);

-- SEED DATA MẪU
INSERT INTO tables (id, table_number, zone, status, qr_token) VALUES 
('tb-01', 'Bàn 01', 'Tầng 1', 'EMPTY', 'TOKEN_SECURE_TB01_2026'),
('tb-02', 'Bàn 02', 'Tầng 1', 'EMPTY', 'TOKEN_SECURE_TB02_2026')
ON DUPLICATE KEY UPDATE id=id;

INSERT INTO categories (id, name) VALUES 
(1, 'Cà Phê'), 
(2, 'Trà & Trà Sữa'),
(3, 'Món Điểm Tâm')
ON DUPLICATE KEY UPDATE id=id;

INSERT INTO menu_items (id, category_id, name, price, is_available) VALUES 
(1, 1, 'Cà phê Muối Đặc Biệt', 35000, TRUE),
(2, 1, 'Bạc Xỉu Sữa Tươi Nóng', 32000, TRUE),
(3, 2, 'Trà Đào Cam Sả Tươi', 39000, TRUE),
(4, 3, 'Bánh Mì Chảo Thập Cẩm', 45000, TRUE)
ON DUPLICATE KEY UPDATE id=id;

INSERT INTO vouchers (id, code, discount_percent, max_discount_amount, min_bill_amount, valid_from, valid_to, is_active) VALUES 
(1, 'GIAM10', 10, 20000, 50000, '2026-01-01', '2026-12-31', TRUE)
ON DUPLICATE KEY UPDATE id=id;
