const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const pool = require("../../config/database");
const {
  verifyJWT,
  authorizeRoles,
  JWT_SECRET,
  passwordVersion,
} = require("../../middlewares/auth.middleware");

async function ensureUsersActiveColumn() {
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM users");
    const names = new Set(cols.map((c) => String(c.Field).toLowerCase()));
    if (!names.has("is_active")) {
      await pool.query(
        "ALTER TABLE users ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1",
      );
    }
  } catch (err) {
    console.error("Ensure users.is_active:", err.message);
  }
}

async function countActiveAdmins(excludeId = null) {
  await ensureUsersActiveColumn();
  if (excludeId) {
    const [rows] = await pool.query(
      "SELECT COUNT(*) AS cnt FROM users WHERE UPPER(role) = 'ADMIN' AND is_active = 1 AND id != ?",
      [excludeId],
    );
    return Number(rows[0]?.cnt || 0);
  }
  const [rows] = await pool.query(
    "SELECT COUNT(*) AS cnt FROM users WHERE UPPER(role) = 'ADMIN' AND is_active = 1",
  );
  return Number(rows[0]?.cnt || 0);
}

// 1. API Đăng nhập Hệ thống (UC13 / REQ-03)
router.post("/login", async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng nhập tài khoản và mật khẩu!",
    });
  }

  try {
    await ensureUsersActiveColumn();
    const [rows] = await pool.query("SELECT * FROM users WHERE username = ?", [
      username.trim(),
    ]);
    if (rows.length === 0) {
      return res
        .status(401)
        .json({ success: false, message: "Tài khoản không tồn tại!" });
    }

    const user = rows[0];
    if (user.is_active === 0 || user.is_active === false) {
      return res.status(403).json({
        success: false,
        message: "Tài khoản đang bị tạm khóa! Vui lòng liên hệ quản trị viên.",
      });
    }

    const hashVal = user.password_hash || user.password || "";
    const isMatch = Boolean(hashVal) &&
      (await bcrypt.compare(String(password), String(hashVal)).catch(() => false));

    if (!isMatch) {
      return res
        .status(401)
        .json({ success: false, message: "Mật khẩu không chính xác!" });
    }

    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        role: user.role,
        email: user.email,
        pv: passwordVersion(user.password_hash),
      },
      JWT_SECRET,
      { expiresIn: "12h" },
    );

    res.json({
      success: true,
      message: "Đăng nhập thành công!",
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        email: user.email,
        is_active: user.is_active === undefined ? 1 : Number(user.is_active),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. API Lấy thông tin tài khoản hiện tại
router.get("/me", verifyJWT, (req, res) => {
  res.json({ success: true, user: req.user });
});

// 3. API Thống kê Tổng quan Dashboard Admin (REQ-07)
router.get(
  "/dashboard",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const [tableStats] = await pool.query(`
        SELECT
          COUNT(*) AS total_tables,
          SUM(CASE WHEN status = 'OCCUPIED' OR status = 'BILLING' THEN 1 ELSE 0 END) AS occupied_tables,
          SUM(CASE WHEN status = 'EMPTY' THEN 1 ELSE 0 END) AS empty_tables
        FROM tables
      `);

      const [cookingStats] = await pool.query(`
        SELECT
          COUNT(*) AS active_tickets,
          COALESCE(SUM(quantity), 0) AS active_dishes
        FROM orders_order_items
        WHERE status IN ('PENDING', 'COOKING')
      `);

      // "Hôm nay" tính theo giờ Việt Nam, dù database chạy giờ UTC hay giờ VN
      const PAID_TODAY_VN = `DATE(DATE_ADD(COALESCE(paid_at, created_at),
        INTERVAL TIMESTAMPDIFF(MINUTE, NOW(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 HOUR)) MINUTE))
        = DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 HOUR))`;

      const [revenueStats] = await pool.query(`
        SELECT
          COALESCE(SUM(CASE WHEN is_paid = TRUE AND ${PAID_TODAY_VN} THEN final_amount ELSE 0 END), 0) AS today_paid_revenue,
          COALESCE(SUM(CASE WHEN is_paid = FALSE THEN final_amount ELSE 0 END), 0) AS unbilled_revenue,
          COUNT(CASE WHEN is_paid = TRUE AND ${PAID_TODAY_VN} THEN 1 END) AS today_paid_bills
        FROM bills_payments
      `);

      const [topDishes] = await pool.query(`
        SELECT
          m.id,
          m.name,
          c.name AS category_name,
          m.price,
          COALESCE(SUM(o.quantity), 0) AS total_sold,
          COALESCE(SUM(o.quantity * m.price), 0) AS total_revenue
        FROM orders_order_items o
        JOIN menu_items m ON o.menu_item_id = m.id
        LEFT JOIN categories c ON m.category_id = c.id
        GROUP BY m.id, m.name, c.name, m.price
        ORDER BY total_sold DESC
        LIMIT 5
      `);

      res.json({
        success: true,
        summary: {
          total_tables: Number(tableStats[0].total_tables || 0),
          occupied_tables: Number(tableStats[0].occupied_tables || 0),
          empty_tables: Number(tableStats[0].empty_tables || 0),
          active_tickets: Number(cookingStats[0].active_tickets || 0),
          active_dishes: Number(cookingStats[0].active_dishes || 0),
          today_paid_revenue: Number(revenueStats[0].today_paid_revenue || 0),
          unbilled_revenue: Number(revenueStats[0].unbilled_revenue || 0),
          today_paid_bills: Number(revenueStats[0].today_paid_bills || 0),
        },
        top_dishes: topDishes,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// 4. Quản lý Voucher & Khuyến mãi (CRUD) - UC16 / REQ-06
router.get(
  "/vouchers",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const [rows] = await pool.query(
        "SELECT * FROM vouchers ORDER BY id DESC",
      );
      res.json({ success: true, vouchers: rows });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.post(
  "/vouchers",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const {
        code,
        discount_percent,
        max_discount_amount,
        min_bill_amount,
        valid_from,
        valid_to,
        usage_limit,
      } = req.body;

      if (!code || !discount_percent || !valid_from || !valid_to) {
        return res.status(400).json({
          success: false,
          message: "Vui lòng nhập đủ mã, % giảm giá và thời hạn hiệu lực!",
        });
      }

      const cleanCode = String(code).trim().toUpperCase();
      const maxDisc = max_discount_amount ? Number(max_discount_amount) : 0;
      const minBill = min_bill_amount ? Number(min_bill_amount) : 0;
      const limitVal = usage_limit ? Number(usage_limit) : 100;

      const [result] = await pool.query(
        `INSERT INTO vouchers (code, discount_percent, max_discount_amount, min_bill_amount, valid_from, valid_to, usage_limit, used_count, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)`,
        [
          cleanCode,
          Number(discount_percent),
          maxDisc,
          minBill,
          valid_from,
          valid_to,
          limitVal,
        ],
      );

      res.json({
        success: true,
        id: result.insertId,
        message: `Đã tạo mã khuyến mãi ${cleanCode}!`,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.put(
  "/vouchers/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const {
        code,
        discount_percent,
        max_discount_amount,
        min_bill_amount,
        valid_from,
        valid_to,
        usage_limit,
        is_active,
      } = req.body;

      const maxDisc = max_discount_amount ? Number(max_discount_amount) : 0;
      const minBill = min_bill_amount ? Number(min_bill_amount) : 0;
      const limitVal = usage_limit ? Number(usage_limit) : 100;

      await pool.query(
        `UPDATE vouchers
         SET code = ?, discount_percent = ?, max_discount_amount = ?, min_bill_amount = ?, valid_from = ?, valid_to = ?, usage_limit = ?, is_active = ?
         WHERE id = ?`,
        [
          String(code).trim().toUpperCase(),
          Number(discount_percent),
          maxDisc,
          minBill,
          valid_from,
          valid_to,
          limitVal,
          is_active ? 1 : 0,
          id,
        ],
      );

      res.json({ success: true, message: "Đã cập nhật Voucher!" });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.patch(
  "/vouchers/:id/toggle",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const { id } = req.params;
      await pool.query(
        "UPDATE vouchers SET is_active = IF(is_active = 1, 0, 1) WHERE id = ?",
        [id],
      );
      res.json({
        success: true,
        message: "Đã đổi trạng thái khóa/mở Voucher!",
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// 5. Quản lý Tài khoản Nhân sự (/users & /staff) - UC13 / REQ-07
async function listStaffHandler(req, res) {
  try {
    await ensureUsersActiveColumn();
    const [rows] = await pool.query(
      "SELECT id, username, role, email, is_active, created_at FROM users ORDER BY created_at DESC",
    );
    res.json({ success: true, users: rows, staff: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

async function createStaffHandler(req, res) {
  try {
    await ensureUsersActiveColumn();
    const { username, password, role, email, is_active } = req.body;
    if (!username || !password || !role) {
      return res.status(400).json({
        success: false,
        message: "Vui lòng nhập tài khoản, mật khẩu và vai trò!",
      });
    }

    const cleanUser = String(username).trim();
    const cleanEmail =
      email && String(email).trim()
        ? String(email).trim()
        : `${cleanUser}@vres.local`;
    const activeVal =
      is_active === undefined
        ? 1
        : is_active === false || is_active === 0
          ? 0
          : 1;
    const id = crypto.randomUUID();
    const hashed = await bcrypt.hash(String(password), 10);

    await pool.query(
      "INSERT INTO users (id, username, password_hash, role, email, is_active) VALUES (?, ?, ?, ?, ?, ?)",
      [
        id,
        cleanUser,
        hashed,
        String(role).trim().toUpperCase(),
        cleanEmail,
        activeVal,
      ],
    );

    res.json({
      success: true,
      id,
      message: `Đã tạo tài khoản nhân sự ${cleanUser}!`,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

async function updateStaffHandler(req, res) {
  try {
    await ensureUsersActiveColumn();
    const { id } = req.params;
    const { username, role, email, password, is_active } = req.body;

    const [existingRows] = await pool.query(
      "SELECT * FROM users WHERE id = ?",
      [id],
    );
    if (existingRows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy tài khoản!" });
    }
    const current = existingRows[0];

    const nextUsername =
      username && String(username).trim()
        ? String(username).trim()
        : current.username;
    const nextRole =
      role && String(role).trim()
        ? String(role).trim().toUpperCase()
        : current.role;
    const nextEmail =
      email && String(email).trim()
        ? String(email).trim()
        : current.email || `${nextUsername}@vres.local`;
    const nextActive =
      is_active === undefined
        ? current.is_active === undefined
          ? 1
          : Number(current.is_active)
        : is_active === false || is_active === 0
          ? 0
          : 1;

    const isCurrentAdmin = String(current.role || "").toUpperCase() === "ADMIN";
    const willLeaveActiveAdmin = nextRole !== "ADMIN" || nextActive === 0;
    if (isCurrentAdmin && willLeaveActiveAdmin) {
      const remainingAdmins = await countActiveAdmins(id);
      if (remainingAdmins === 0) {
        return res.status(400).json({
          success: false,
          message:
            "Hệ thống phải duy trì ít nhất 1 tài khoản ADMIN đang hoạt động, không thể khóa hoặc hạ quyền ADMIN cuối cùng!",
        });
      }
    }

    if (password && String(password).trim()) {
      const hashed = await bcrypt.hash(String(password).trim(), 10);
      await pool.query(
        "UPDATE users SET username = ?, role = ?, email = ?, is_active = ?, password_hash = ? WHERE id = ?",
        [nextUsername, nextRole, nextEmail, nextActive, hashed, id],
      );
    } else {
      await pool.query(
        "UPDATE users SET username = ?, role = ?, email = ?, is_active = ? WHERE id = ?",
        [nextUsername, nextRole, nextEmail, nextActive, id],
      );
    }

    res.json({
      success: true,
      message: "Đã cập nhật tài khoản nhân sự!",
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

async function deleteStaffHandler(req, res) {
  try {
    const { id } = req.params;
    if (req.user && String(req.user.id) === String(id)) {
      return res.status(400).json({
        success: false,
        message: "Không thể tự xóa tài khoản đang đăng nhập!",
      });
    }

    const [rows] = await pool.query("SELECT id, role FROM users WHERE id = ?", [
      id,
    ]);
    if (
      rows.length > 0 &&
      String(rows[0].role || "").toUpperCase() === "ADMIN"
    ) {
      const remainingAdmins = await countActiveAdmins(id);
      if (remainingAdmins === 0) {
        return res.status(400).json({
          success: false,
          message:
            "Không thể xóa tài khoản ADMIN cuối cùng! Hệ thống cần ít nhất 1 tài khoản ADMIN.",
        });
      }
    }

    await pool.query("DELETE FROM users WHERE id = ?", [id]);
    res.json({ success: true, message: "Đã xóa tài khoản nhân sự!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

router.get("/users", verifyJWT, authorizeRoles("ADMIN"), listStaffHandler);
router.post("/users", verifyJWT, authorizeRoles("ADMIN"), createStaffHandler);
router.put(
  "/users/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  updateStaffHandler,
);
router.delete(
  "/users/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  deleteStaffHandler,
);

router.get("/staff", verifyJWT, authorizeRoles("ADMIN"), listStaffHandler);
router.post("/staff", verifyJWT, authorizeRoles("ADMIN"), createStaffHandler);
router.put(
  "/staff/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  updateStaffHandler,
);
router.post(
  "/staff/:id/reset-password",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      const { id } = req.params;
      const newPass = String(req.body.new_password || "").trim();
      if (!newPass) {
        return res
          .status(400)
          .json({ success: false, message: "Vui lòng nhập mật khẩu mới!" });
      }
      const hashed = await bcrypt.hash(String(newPass), 10);
      await pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [
        hashed,
        id,
      ]);
      res.json({
        success: true,
        message: `Đã cấp lại mật khẩu mới: ${newPass}`,
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);
router.delete(
  "/staff/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  deleteStaffHandler,
);

// 6. Đánh giá đơn hàng & món ăn (/reviews)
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
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM customer_reviews");
    const names = new Set(cols.map((c) => String(c.Field).toLowerCase()));
    if (!names.has("reviewer_name")) {
      await pool.query(
        "ALTER TABLE customer_reviews ADD COLUMN reviewer_name VARCHAR(100) NULL",
      );
    }
    if (!names.has("shop_reply")) {
      await pool.query(
        "ALTER TABLE customer_reviews ADD COLUMN shop_reply TEXT NULL",
      );
    }
    if (!names.has("replied_at")) {
      await pool.query(
        "ALTER TABLE customer_reviews ADD COLUMN replied_at DATETIME NULL",
      );
    }
    const rating = cols.find(
      (c) => String(c.Field).toLowerCase() === "order_rating",
    );
    if (rating && rating.Null === "NO") {
      await pool.query(
        "ALTER TABLE customer_reviews MODIFY order_rating INT NULL",
      );
    }
  } catch (e) {
    console.error("Migrate customer_reviews:", e.message);
  }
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

async function recalculateAllMenuRatings() {
  if (!(await hasMenuRatingColumns())) return;
  try {
    const [allRevs] = await pool.query(
      "SELECT item_reviews_json FROM customer_reviews",
    );
    const stats = new Map();
    for (const row of allRevs) {
      let arr = [];
      try {
        arr = row.item_reviews_json ? JSON.parse(row.item_reviews_json) : [];
      } catch (_) {}
      if (!Array.isArray(arr)) continue;
      for (const ir of arr) {
        const dishId = Number(ir.menu_item_id || 0);
        if (!dishId) continue;
        const star = Math.min(5, Math.max(1, Number(ir.rating) || 5));
        const cur = stats.get(dishId) || { sum: 0, count: 0 };
        cur.sum += star;
        cur.count += 1;
        stats.set(dishId, cur);
      }
    }

    await pool.query("UPDATE menu_items SET avg_rating = 0, rating_count = 0");
    for (const [dishId, st] of stats.entries()) {
      const avg = Number((st.sum / st.count).toFixed(1));
      await pool.query(
        "UPDATE menu_items SET avg_rating = ?, rating_count = ? WHERE id = ?",
        [avg, st.count, dishId],
      );
    }
  } catch (e) {
    console.error("Recalculate menu ratings error:", e.message);
  }
}

// Thay các món được gửi lại bằng bản mới, món khác giữ nguyên
function mergeItemReviews(oldItems, newItems, addMissing) {
  const keyOf = (ir) =>
    Number(ir.menu_item_id || 0) ||
    String(ir.item_name || ir.name || "")
      .trim()
      .toLowerCase();
  const group = (list) => {
    const map = new Map();
    for (const ir of list) {
      const key = keyOf(ir);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(ir);
    }
    return map;
  };
  const merged = group(oldItems);
  for (const [key, items] of group(newItems)) {
    if (addMissing || merged.has(key)) merged.set(key, items);
  }
  return [...merged.values()].flat();
}

// Nếu đơn (HĐ) + bàn + khách đã có đánh giá thì cập nhật, trả về id; chưa có thì trả về null
async function updateExistingReview({
  tableId,
  billId,
  name,
  rating,
  comment,
  items,
}) {
  if (!billId) return null;
  const [rows] = await pool.query(
    `SELECT id, order_rating, order_comment, item_reviews_json FROM customer_reviews
     WHERE bill_id = ? AND table_id <=> ? AND reviewer_name <=> ?
     ORDER BY id ASC`,
    [billId, tableId, name],
  );
  if (!rows.length) return null;

  const parsed = rows.map((row) => {
    try {
      const arr = JSON.parse(row.item_reviews_json || "[]");
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  });
  // Món chưa từng được đánh giá sẽ thêm vào bản ghi đầu tiên
  const known = parsed.flat();
  const added = items.filter(
    (ir) => mergeItemReviews(known, [ir], false).includes(ir) === false,
  );

  for (let i = 0; i < rows.length; i++) {
    let next = mergeItemReviews(parsed[i], items, false);
    if (i === 0) next = mergeItemReviews(next, added, true);
    await pool.query(
      "UPDATE customer_reviews SET order_rating = ?, order_comment = ?, item_reviews_json = ? WHERE id = ?",
      [
        rating ?? rows[i].order_rating,
        comment ?? rows[i].order_comment,
        JSON.stringify(next),
        rows[i].id,
      ],
    );
  }
  return rows[0].id;
}

router.post("/reviews", async (req, res) => {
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

    // Khách sửa đánh giá: cập nhật bản cũ, không tạo dòng mới
    const rawBody = req.body || {};
    const hasVenue = rawBody.order_rating != null;
    const existingId = await updateExistingReview({
      tableId: table_id ? String(table_id) : null,
      billId: bill_id ? Number(bill_id) : null,
      name:
        String(reviewer_name || "")
          .trim()
          .slice(0, 100) || null,
      rating: hasVenue ? cleanOrderRating : null,
      comment:
        hasVenue && rawBody.order_comment != null
          ? String(rawBody.order_comment).trim()
          : null,
      items: safeItems,
    });
    if (existingId) {
      await recalculateAllMenuRatings();
      const io = req.app.get("io");
      if (io) io.emit("review:updated", { action: "updated", id: existingId });
      return res.status(201).json({
        success: true,
        id: existingId,
        message: "Đã cập nhật đánh giá thành công!",
      });
    }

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

router.get("/reviews", async (req, res) => {
  try {
    await ensureReviewsTable();
    const [rows] = await pool.query(
      `SELECT r.*, b.display_number
       FROM customer_reviews r
       LEFT JOIN bills_payments b ON b.id = r.bill_id
       ORDER BY r.id DESC
       LIMIT 200`,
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

router.put(
  "/reviews/:id/reply",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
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
  },
);

router.delete(
  "/reviews/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      await ensureReviewsTable();
      const { id } = req.params;
      await pool.query("DELETE FROM customer_reviews WHERE id = ?", [id]);
      await recalculateAllMenuRatings();
      const io = req.app.get("io");
      if (io) io.emit("review:updated", { action: "deleted", id });
      res.json({ success: true, message: "Đã xóa đánh giá!" });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

module.exports = router;
