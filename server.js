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
const { ensureBillNumberSchema } = require("./src/modules/billNumber.helper");
const {
  verifySession,
  staffOnly,
} = require("./src/middlewares/auth.middleware");

// Middleware kiểm tra quyền Thu ngân / Admin cho các API nghiệp vụ tại quầy thu ngân
async function requireCashierOrAdmin(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];
  if (!token) {
    return res.status(401).json({
      success: false,
      message: "Chỉ Admin hoặc Thu ngân mới được thực hiện thao tác này!",
    });
  }
  try {
    const decoded = await verifySession(token);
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
    return res.status(401).json({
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

// Xác nhận đã nhận tiền: chỉ Thu ngân/Admin. DEMO_MODE=true mở nút giả lập cho khách
app.use("/api/payment/force-confirm", requireCashierOrAdmin);
app.use(
  ["/api/payment/confirm", "/api/payment/mock-webhook"],
  (req, res, next) =>
    process.env.DEMO_MODE === "true"
      ? next()
      : requireCashierOrAdmin(req, res, next),
);

app.use("/api/admin", adminRoutes);
app.use("/api/table", tableRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/order", orderRoutes);
app.use("/api/payment", paymentRoutes);
app.use("/api/reports", reportRoutes);

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch (err) {
    res.status(503).json({ ok: false, message: err.message });
  }
});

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

app.delete("/api/admin/vouchers/:id", staffOnly("ADMIN"), async (req, res) => {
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
      values.push(password);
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

// Phục vụ trang chủ (Cổng điều hướng hệ thống VRes QR Table Ordering)
app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>VRes — Hệ thống gọi món QR</title>
  <style>
    :root {
      --bg: #f4f6f9;
      --surface: #ffffff;
      --text: #1e293b;
      --muted: #64748b;
      --border: #e2e8f0;
      --shadow: 0 4px 14px rgba(15, 23, 42, 0.06);
      --shadow-hover: 0 10px 24px rgba(15, 23, 42, 0.12);
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: linear-gradient(180deg, #f8fafc 0%, #eef2f7 100%);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 40px 20px;
    }

    .container {
      width: 100%;
      max-width: 1040px;
    }

    .header {
      text-align: center;
      margin-bottom: 36px;
    }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #dcfce7;
      color: #166534;
      font-size: 13px;
      font-weight: 600;
      padding: 6px 14px;
      border-radius: 999px;
      margin-bottom: 14px;
      border: 1px solid #bbf7d0;
      transition: background 0.25s ease, color 0.25s ease, border-color 0.25s ease;
    }

    .status-badge.is-offline {
      background: #fee2e2;
      color: #991b1b;
      border-color: #fca5a5;
    }

    .status-dot {
      position: relative;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #16a34a;
      box-shadow: 0 0 0 0 rgba(22, 163, 74, 0.65);
      animation: pulse-green 1.8s infinite;
    }

    .status-badge.is-offline .status-dot {
      background: #ef4444;
      box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65);
      animation: pulse-red 1.8s infinite;
    }

    @keyframes pulse-green {
      0% {
        box-shadow: 0 0 0 0 rgba(22, 163, 74, 0.65);
      }
      70% {
        box-shadow: 0 0 0 8px rgba(22, 163, 74, 0);
      }
      100% {
        box-shadow: 0 0 0 0 rgba(22, 163, 74, 0);
      }
    }

    @keyframes pulse-red {
      0% {
        box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65);
      }
      70% {
        box-shadow: 0 0 0 8px rgba(239, 68, 68, 0);
      }
      100% {
        box-shadow: 0 0 0 0 rgba(239, 68, 68, 0);
      }
    }

    .header h1 {
      font-size: 28px;
      font-weight: 800;
      letter-spacing: -0.02em;
      color: #0f172a;
      margin-bottom: 8px;
    }

    .header p {
      font-size: 15px;
      color: var(--muted);
    }

    .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 18px;
    }

    .card {
      display: flex;
      align-items: flex-start;
      gap: 14px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px;
      text-decoration: none;
      color: inherit;
      box-shadow: var(--shadow);
      transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
    }

    .card:hover {
      transform: translateY(-3px);
      box-shadow: var(--shadow-hover);
      border-color: var(--accent);
    }

    .icon-box {
      width: 46px;
      height: 46px;
      border-radius: 12px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 22px;
      flex-shrink: 0;
      background: var(--accent-soft);
      color: var(--accent);
    }

    .card-body {
      flex: 1;
      min-width: 0;
    }

    .card-title {
      font-size: 15px;
      font-weight: 700;
      color: #0f172a;
      margin-bottom: 4px;
      line-height: 1.35;
    }

    .card-desc {
      font-size: 13px;
      color: var(--muted);
      line-height: 1.45;
      margin-bottom: 10px;
    }

    .card-link {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
      font-weight: 600;
      color: var(--accent);
    }

    .footer {
      text-align: center;
      margin-top: 36px;
      font-size: 13px;
      color: #94a3b8;
    }

    /* Color themes for each module */
    .theme-admin   { --accent: #7e22ce; --accent-soft: #f3e8ff; }
    .theme-diner   { --accent: #0284c7; --accent-soft: #e0f2fe; }
    .theme-kds     { --accent: #15803d; --accent-soft: #dcfce7; }
    .theme-pos     { --accent: #ea580c; --accent-soft: #ffedd5; }
    .theme-cashier { --accent: #b45309; --accent-soft: #fef3c7; }
    .theme-qr      { --accent: #0f766e; --accent-soft: #ccfbf1; }

    @media (max-width: 900px) {
      .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    @media (max-width: 600px) {
      body { padding: 24px 14px; }
      .header h1 { font-size: 22px; }
      .grid { grid-template-columns: 1fr; }
      .card { padding: 16px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header class="header">
      <div class="status-badge" id="serverStatusBadge">
        <span class="status-dot"></span>
        <span id="serverStatusText">Server đang hoạt động</span>
      </div>
      <h1>QR Table Ordering System</h1>
      <p>Chọn phân hệ làm việc để bắt đầu trải nghiệm hệ thống VRes</p>
    </header>

    <main class="grid">
      <a href="/admin.html" class="card theme-admin">
        <div class="icon-box">⚙️</div>
        <div class="card-body">
          <div class="card-title">Quản trị viên</div>
          <div class="card-desc">Dashboard, thực đơn, nhân sự, voucher và đánh giá khách hàng.</div>
          <span class="card-link">Mở /admin.html →</span>
        </div>
      </a>

      <a href="/diner.html/vres" class="card theme-diner">
        <div class="icon-box">🍽️</div>
        <div class="card-body">
          <div class="card-title">Giao diện đặt món</div>
          <div class="card-desc">Dành cho khách hàng xem thực đơn, gọi món và theo dõi hóa đơn.</div>
          <span class="card-link">Mở /diner.html →</span>
        </div>
      </a>

      <a href="/kds.html" class="card theme-kds">
        <div class="icon-box">👨‍🍳</div>
        <div class="card-body">
          <div class="card-title">Bếp &amp; Bar (KDS)</div>
          <div class="card-desc">Điều phối chế biến, cập nhật trạng thái món theo thời gian thực.</div>
          <span class="card-link">Mở /kds.html →</span>
        </div>
      </a>

      <a href="/pos.html" class="card theme-pos">
        <div class="icon-box">📋</div>
        <div class="card-body">
          <div class="card-title">POS Phục vụ</div>
          <div class="card-desc">Sơ đồ bàn trực quan, hỗ trợ đặt món và điều phối tại bàn.</div>
          <span class="card-link">Mở /pos.html →</span>
        </div>
      </a>

      <a href="/cashier.html" class="card theme-cashier">
        <div class="icon-box">🖥️</div>
        <div class="card-body">
          <div class="card-title">Thu ngân</div>
          <div class="card-desc">Thanh toán tại quầy, áp mã giảm giá và quản lý E-Receipt.</div>
          <span class="card-link">Mở /cashier.html →</span>
        </div>
      </a>

      <a href="/qr.html" class="card theme-qr">
        <div class="icon-box">📱</div>
        <div class="card-body">
          <div class="card-title">Mã QR quét bàn</div>
          <div class="card-desc">Tạo, xem và in mã QR định danh cho từng bàn ăn.</div>
          <span class="card-link">Mở /qr.html →</span>
        </div>
      </a>
    </main>

    <footer class="footer">
      VRes • QR Table Ordering System
    </footer>
  </div>

  <script>
    const statusBadge = document.getElementById("serverStatusBadge");
    const statusText = document.getElementById("serverStatusText");

    function setServerStatus(isOnline) {
      if (isOnline) {
        statusBadge.classList.remove("is-offline");
        statusText.textContent = "Server đang hoạt động";
      } else {
        statusBadge.classList.add("is-offline");
        statusText.textContent = "Server ngưng hoạt động";
      }
    }

    async function checkServerHealth() {
      if (!navigator.onLine) {
        setServerStatus(false);
        return;
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch("/api/health", {
          cache: "no-store",
          signal: controller.signal,
        });
        setServerStatus(res.ok);
      } catch (err) {
        setServerStatus(false);
      } finally {
        clearTimeout(timeoutId);
      }
    }

    window.addEventListener("online", checkServerHealth);
    window.addEventListener("offline", () => setServerStatus(false));

    checkServerHealth();
    setInterval(checkServerHealth, 5000);
  </script>
</body>
</html>`);
});

const PORT = process.env.PORT ? process.env.PORT : 3000;
// Trang 404: đặt sau tất cả các route. API sai đường dẫn thì trả JSON
app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ success: false, message: "Không tìm thấy API!" });
  }
  res.status(404).sendFile(path.join(__dirname, "public", "404.html"));
});

ensureBillNumberSchema()
  .then(() => {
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
  })
  .catch((error) => {
    console.error("Không khởi tạo được bộ đếm hóa đơn:", error);
    pool.end().finally(() => {
      process.exitCode = 1;
    });
  });
