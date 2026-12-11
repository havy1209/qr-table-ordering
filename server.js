// Bắt mọi lỗi ngoại lệ để Server KHÔNG BAO GIỜ bị tắt đột ngột
process.on("uncaughtException", (err) => {
  console.error("🔥 Lỗi hệ thống (Uncaught Exception):", err);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("🔥 Lỗi Promise (Unhandled Rejection):", reason);
});

const express = require("express");
const http = require("http");
const cors = require("cors");
const path = require("path");
const dotenv = require("dotenv");
const jwt = require("jsonwebtoken");

dotenv.config();

const app = express();
const server = http.createServer(app);

// Cấu hình Socket.io
const { initSocket, getIO } = require("./src/config/socket");
initSocket(server);
app.set("io", getIO());

app.use(cors());
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Database pool
const pool = require("./src/config/database");
const { JWT_SECRET } = require("./src/middlewares/auth.middleware");

// Middleware kiểm tra quyền Thu ngân / Admin cho các API nghiệp vụ tại quầy thu ngân
function requireCashierOrAdmin(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Chỉ Admin hoặc Thu ngân mới được thực hiện thao tác này!",
    });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const role = String(decoded.role || "")
      .trim()
      .toUpperCase();
    if (!["ADMIN", "CASHIER"].includes(role)) {
      return res.status(403).json({
        success: false,
        message: "Truy cập bị từ chối! Yêu cầu quyền Admin hoặc Thu ngân.",
      });
    }
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(403).json({
      success: false,
      message: "Phiên đăng nhập Thu ngân không hợp lệ hoặc đã hết hạn!",
    });
  }
}

// Routes
const adminRoutes = require("./src/modules/admin/admin.controller");
const tableRoutes = require("./src/modules/table/table.controller");
const menuRoutes = require("./src/modules/menu/menu.controller");
const orderRoutes = require("./src/modules/order/order.controller");
const paymentRoutes = require("./src/modules/payment/payment.controller");
const reportRoutes = require("./src/modules/report/report.controller");

// Khóa quyền Thu ngân / Admin cho các API thanh toán tại quầy & quản lý E-Receipt
app.use(
  [
    "/api/payment/counter-checkout",
    "/api/payment/ereceipt/history",
    "/api/payment/ereceipt/resend",
  ],
  requireCashierOrAdmin,
);

app.use("/api/admin", adminRoutes);
app.use("/api/table", tableRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/order", orderRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/reports", reportRoutes);

// ===== API VOUCHER & NHÂN SỰ CHO ADMIN =====
async function ensureVouchersTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS vouchers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(50) NOT NULL UNIQUE,
      discount_percent INT NOT NULL DEFAULT 10,
      max_discount_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      min_bill_amount DECIMAL(12,2) NOT NULL DEFAULT 0,
      valid_from DATETIME NULL,
      valid_to DATETIME NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1
    )
  `);
}

app.get("/api/admin/vouchers", async (req, res) => {
  try {
    await ensureVouchersTable();
    const [rows] = await pool.query("SELECT * FROM vouchers ORDER BY id DESC");
    res.json({ vouchers: rows });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/api/admin/vouchers", async (req, res) => {
  try {
    await ensureVouchersTable();
    const {
      code,
      discount_percent,
      max_discount_amount,
      min_bill_amount,
      valid_from,
      valid_to,
      is_active,
    } = req.body;
    const [result] = await pool.query(
      `INSERT INTO vouchers (code, discount_percent, max_discount_amount, min_bill_amount, valid_from, valid_to, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        String(code || "").toUpperCase(),
        Number(discount_percent || 10),
        Number(max_discount_amount || 0),
        Number(min_bill_amount || 0),
        valid_from || "2026-01-01 00:00:00",
        valid_to || "2026-12-31 23:59:59",
        is_active === false || is_active === 0 ? 0 : 1,
      ],
    );
    const io = req.app.get("io");
    if (io)
      io.emit("voucher:updated", { action: "created", id: result.insertId });
    res.status(201).json({ id: result.insertId, message: "Đã tạo voucher" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.put("/api/admin/vouchers/:id", async (req, res) => {
  try {
    await ensureVouchersTable();
    const { id } = req.params;
    const {
      code,
      discount_percent,
      max_discount_amount,
      min_bill_amount,
      valid_from,
      valid_to,
      is_active,
    } = req.body;
    await pool.query(
      `UPDATE vouchers
       SET code = ?, discount_percent = ?, max_discount_amount = ?, min_bill_amount = ?, valid_from = ?, valid_to = ?, is_active = ?
       WHERE id = ?`,
      [
        String(code || "").toUpperCase(),
        Number(discount_percent || 10),
        Number(max_discount_amount || 0),
        Number(min_bill_amount || 0),
        valid_from || "2026-01-01 00:00:00",
        valid_to || "2026-12-31 23:59:59",
        is_active === false || is_active === 0 ? 0 : 1,
        id,
      ],
    );
    const io = req.app.get("io");
    if (io) io.emit("voucher:updated", { action: "updated", id });
    res.json({ message: "Đã cập nhật voucher" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.delete("/api/admin/vouchers/:id", async (req, res) => {
  try {
    await ensureVouchersTable();
    await pool.query("DELETE FROM vouchers WHERE id = ?", [req.params.id]);
    const io = req.app.get("io");
    if (io)
      io.emit("voucher:updated", { action: "deleted", id: req.params.id });
    res.json({ message: "Đã xóa voucher" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

async function getUsersTableMeta() {
  const [cols] = await pool.query("SHOW COLUMNS FROM users");
  const colNames = cols.map((c) => c.Field);
  const nameCol = colNames.includes("full_name")
    ? "full_name"
    : colNames.includes("name")
      ? "name"
      : null;
  const passCol = colNames.includes("password")
    ? "password"
    : colNames.includes("password_hash")
      ? "password_hash"
      : null;
  const roleCol = colNames.includes("role") ? "role" : null;
  return { colNames, nameCol, passCol, roleCol };
}

app.get("/api/admin/users", async (req, res) => {
  try {
    const [rows] = await pool.query("SELECT * FROM users ORDER BY id DESC");
    const safeRows = rows.map((r) => {
      const copy = { ...r };
      delete copy.password;
      delete copy.password_hash;
      return copy;
    });
    res.json({ users: safeRows });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post("/api/admin/users", async (req, res) => {
  try {
    const { username, full_name, role, password } = req.body;
    const { nameCol, passCol, roleCol } = await getUsersTableMeta();
    const fields = ["username"];
    const values = [username];

    if (nameCol) {
      fields.push(nameCol);
      values.push(full_name || username);
    }
    if (roleCol) {
      fields.push(roleCol);
      values.push(role || "STAFF");
    }
    if (passCol) {
      fields.push(passCol);
      values.push(password || "123456");
    }

    const placeholders = fields.map(() => "?").join(", ");
    const [result] = await pool.query(
      `INSERT INTO users (${fields.join(", ")}) VALUES (${placeholders})`,
      values,
    );
    const io = req.app.get("io");
    if (io)
      io.emit("staff:updated", { action: "created", id: result.insertId });
    res
      .status(201)
      .json({ id: result.insertId, message: "Đã tạo tài khoản nhân sự" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.put("/api/admin/users/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { username, full_name, role, password } = req.body;
    const { nameCol, passCol, roleCol } = await getUsersTableMeta();
    const sets = ["username = ?"];
    const values = [username];

    if (nameCol) {
      sets.push(`${nameCol} = ?`);
      values.push(full_name || username);
    }
    if (roleCol) {
      sets.push(`${roleCol} = ?`);
      values.push(role || "STAFF");
    }
    if (passCol && password) {
      sets.push(`${passCol} = ?`);
      values.push(password);
    }
    values.push(id);

    await pool.query(
      `UPDATE users SET ${sets.join(", ")} WHERE id = ?`,
      values,
    );
    const io = req.app.get("io");
    if (io) io.emit("staff:updated", { action: "updated", id });
    res.json({ message: "Đã cập nhật tài khoản nhân sự" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.delete("/api/admin/users/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM users WHERE id = ?", [req.params.id]);
    const io = req.app.get("io");
    if (io) io.emit("staff:updated", { action: "deleted", id: req.params.id });
    res.json({ message: "Đã xóa tài khoản nhân sự" });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// ===== API ĐÁNH GIÁ ĐƠN HÀNG & MÓN ĂN =====
async function ensureReviewsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS customer_reviews (
      id INT AUTO_INCREMENT PRIMARY KEY,
      table_id VARCHAR(50) NULL,
      bill_id INT NULL,
      order_rating INT NULL DEFAULT 5,
      order_comment TEXT NULL,
      item_reviews_json LONGTEXT NULL,
      reviewer_name VARCHAR(100) NULL,
      shop_reply TEXT NULL,
      replied_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function hasMenuRatingColumns() {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM menu_items");
    const names = new Set(cols.map((c) => String(c.Field).toLowerCase()));
    return names.has("avg_rating") && names.has("rating_count");
  } catch (err) {
    return false;
  }
}

app.post("/api/admin/reviews", async (req, res) => {
  try {
    await ensureReviewsTable();

    const {
      table_id,
      bill_id,
      order_rating = 5,
      order_comment = "",
      item_reviews = [],
      reviewer_name = "",
    } = req.body || {};

    const cleanOrderRating =
      order_rating === null || order_rating === undefined
        ? null
        : Math.min(5, Math.max(1, Number(order_rating) || 5));
    const safeItems = Array.isArray(item_reviews) ? item_reviews : [];

    const [ins] = await pool.query(
      `INSERT INTO customer_reviews (table_id, bill_id, order_rating, order_comment, item_reviews_json, reviewer_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        table_id ? String(table_id) : null,
        bill_id ? Number(bill_id) : null,
        cleanOrderRating,
        String(order_comment || "").trim(),
        JSON.stringify(safeItems),
        String(reviewer_name || "")
          .trim()
          .slice(0, 100) || null,
      ],
    );

    if (await hasMenuRatingColumns()) {
      for (const r of safeItems) {
        const dishId = Number(r.menu_item_id || 0);
        const star = Math.min(5, Math.max(1, Number(r.rating) || 5));
        if (!dishId) continue;

        const [rows] = await pool.query(
          "SELECT avg_rating, rating_count FROM menu_items WHERE id = ?",
          [dishId],
        );
        if (rows.length > 0) {
          const oldAvg = Number(rows[0].avg_rating || 0);
          const oldCount = Number(rows[0].rating_count || 0);
          const nextCount = oldCount + 1;
          const nextAvg = Number(
            ((oldAvg * oldCount + star) / nextCount).toFixed(1),
          );

          await pool.query(
            "UPDATE menu_items SET avg_rating = ?, rating_count = ? WHERE id = ?",
            [nextAvg, nextCount, dishId],
          );
        }
      }
    }

    const io = req.app.get("io");
    if (io) io.emit("review:updated", { action: "created", id: ins.insertId });

    res.status(201).json({
      success: true,
      id: ins.insertId,
      message: "Đã lưu đánh giá thành công!",
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.get("/api/admin/reviews", async (req, res) => {
  try {
    await ensureReviewsTable();
    const [rows] = await pool.query(
      "SELECT * FROM customer_reviews ORDER BY id DESC LIMIT 200",
    );
    const reviews = rows.map((r) => {
      let items = [];
      try {
        items = r.item_reviews_json ? JSON.parse(r.item_reviews_json) : [];
      } catch (e) {}
      return {
        ...r,
        reviewer_name: r.reviewer_name || "Quý khách",
        item_reviews: Array.isArray(items) ? items : [],
      };
    });
    res.json({ success: true, reviews });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.put("/api/admin/reviews/:id/reply", async (req, res) => {
  try {
    await ensureReviewsTable();
    const { id } = req.params;
    const replyText = String(req.body?.shop_reply || "").trim();
    await pool.query(
      "UPDATE customer_reviews SET shop_reply = ?, replied_at = ? WHERE id = ?",
      [replyText || null, replyText ? new Date() : null, id],
    );
    const io = req.app.get("io");
    if (io) io.emit("review:updated", { action: "replied", id });
    res.json({ success: true, message: "Đã lưu phản hồi đánh giá!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.delete("/api/admin/reviews/:id", async (req, res) => {
  try {
    await ensureReviewsTable();
    const { id } = req.params;
    await pool.query("DELETE FROM customer_reviews WHERE id = ?", [id]);
    const io = req.app.get("io");
    if (io) io.emit("review:updated", { action: "deleted", id });
    res.json({ success: true, message: "Đã xóa đánh giá!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Route /diner.html/vres (và /vres) phục vụ trực tiếp diner.html cho màn chào chưa quét bàn
app.get(["/diner.html/vres", "/vres"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "diner.html"));
});

// Phục vụ trực tiếp diner.html cho link /diner.html/b/:table và /diner.html/b/:table/menu (giữ URL gọn)
app.get(["/diner.html/b/:table", "/diner.html/b/:table/menu"], (req, res) => {
  res.sendFile(path.join(__dirname, "public", "diner.html"));
});

// Chuyển hướng link rút gọn /b/:table (và /b/:table/menu) sang /diner.html/b/:table...
app.get("/b/:table/menu", (req, res) => {
  const rawParam = String(req.params.table || "").trim();
  const shortCode = rawParam.replace(/^BÀN\s*/i, "").toUpperCase();
  res.redirect(
    `/diner.html/b/${encodeURIComponent(shortCode || rawParam)}/menu`,
  );
});

app.get("/b/:table", (req, res) => {
  const rawParam = String(req.params.table || "").trim();
  const shortCode = rawParam.replace(/^BÀN\s*/i, "").toUpperCase();
  res.redirect(`/diner.html/b/${encodeURIComponent(shortCode || rawParam)}`);
});

// Phục vụ trang chủ
app.get("/", (req, res) => {
  res.send(`
        <div style="font-family: Arial; padding: 30px; text-align: center;">
            <h2>QR Table Ordering System - Server Running</h2>
            <p>Trải nghiệm hệ thống:</p>
            <p><a href="/admin.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#8E44AD; color:white; text-decoration:none; border-radius:6px;">QUẢN TRỊ VIÊN — HỆ THỐNG & NHÂN SỰ(DASHBOARD, MENU & QR BÀN)</a></p>
            <p><a href="/diner.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#2980B9; color:white; text-decoration:none; border-radius:6px;">GIAO DIỆN ĐẶT MÓN (KHÁCH HÀNG)</a></p>
            <p><a href="/kds.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#27AE60; color:white; text-decoration:none; border-radius:6px;"> BẾP & BAR — ĐIỀU PHỐI CHẾ BIẾN</a></p>
            <p><a href="/pos.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#EA580C; color:white; text-decoration:none; border-radius:6px;">POS PHỤC VỤ — SƠ ĐỒ BÀN & ĐIỀU PHỐI</a></p>
            <p><a href="/cashier.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#D35400; color:white; text-decoration:none; border-radius:6px;">THU NGÂN — THANH TOÁN & E-RECEIPT</a></p>
            <p><a href="/qr.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#16A085; color:white; text-decoration:none; border-radius:6px;">MÃ QR QUÉT BÀN</a></p>
            <p><a href="/report.html" style="display:inline-block; margin: 10px; padding: 10px 20px; background:#2C3E50; color:white; text-decoration:none; border-radius:6px;">BÁO CÁO — DOANH THU & THỐNG KÊ</a></p>
        </div>
    `);
});

const PORT = process.env.PORT ? process.env.PORT : 3000;
server.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 Server đang khởi chạy tại: http://localhost:${PORT}`);
  console.log(
    `📱 Web Khách hàng (PWA):      http://localhost:${PORT}/diner.html`,
  );
  console.log(
    `🍳 Màn hình Bếp (KDS):         http://localhost:${PORT}/kds.html`,
  );
  console.log(
    `📱 Mã QR Bàn (Zalo):           http://localhost:${PORT}/qr.html`,
  );
  console.log(`=======================================================`);
});
