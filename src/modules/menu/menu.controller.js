const express = require("express");
const router = express.Router();
const pool = require("../../config/database");
const cloudinary = require("../../config/cloudinary");
const { getIO } = require("../../config/socket");
const {
  verifyJWT,
  authorizeRoles,
} = require("../../middlewares/auth.middleware");

const ALLOWED_TAGS = ["NONE", "NEW", "SUGGEST", "VEGAN"];

// ===== Kiểm tra ảnh upload (TC-VAL-02): chỉ JPG/PNG/WEBP, tối đa 10MB =====
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
];
const ALLOWED_IMAGE_EXTS = ["jpg", "jpeg", "png", "webp"];

// Nhận diện ảnh thật bằng vài byte đầu (chặn file .exe đổi đuôi thành .jpg/.png)
function isRealImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp =
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP";
  return isJpg || isPng || isWebp;
}

function normalizeTag(rawTag) {
  const val = String(rawTag || "NONE")
    .trim()
    .toUpperCase();
  return ALLOWED_TAGS.includes(val) ? val : "NONE";
}

// Tự động đảm bảo bảng menu_items có cột options_config & menu_tag
async function ensureMenuSchema() {
  try {
    const [optCols] = await pool.query(
      "SHOW COLUMNS FROM menu_items LIKE 'options_config'",
    );
    if (optCols.length === 0) {
      await pool.query(
        "ALTER TABLE menu_items ADD COLUMN options_config TEXT NULL",
      );
    }

    const [tagCols] = await pool.query(
      "SHOW COLUMNS FROM menu_items LIKE 'menu_tag'",
    );
    if (tagCols.length === 0) {
      await pool.query(
        "ALTER TABLE menu_items ADD COLUMN menu_tag VARCHAR(20) NOT NULL DEFAULT 'NONE'",
      );
    }

    // Cột lưu thứ tự danh mục
    const [sortCols] = await pool.query(
      "SHOW COLUMNS FROM categories LIKE 'sort_order'",
    );
    if (sortCols.length === 0) {
      await pool.query(
        "ALTER TABLE categories ADD COLUMN sort_order INT NOT NULL DEFAULT 0",
      );
    }

    // Cột lưu trữ (soft delete): món đã có khách đặt thì không xóa cứng, chỉ chuyển vào Lưu trữ
    const [archCols] = await pool.query(
      "SHOW COLUMNS FROM menu_items LIKE 'is_archived'",
    );
    if (archCols.length === 0) {
      await pool.query(
        "ALTER TABLE menu_items ADD COLUMN is_archived TINYINT(1) NOT NULL DEFAULT 0",
      );
    }
    archiveColumnReady = true;
  } catch (err) {
    console.warn("Kiểm tra schema menu_items:", err.message);
  }
}
// true khi cột is_archived đã có (tránh làm hỏng truy vấn nếu ALTER chưa chạy xong / không đủ quyền)
let archiveColumnReady = false;
const menuSchemaReady = ensureMenuSchema();

// 0. API Upload ảnh món ăn trực tiếp lên Cloudinary (không mất ảnh khi Render restart)
router.post(
  "/upload-image",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    const { imageBase64, fileName } = req.body;
    const formatMsg =
      "File không đúng định dạng ảnh! Chỉ chấp nhận ảnh JPG, PNG hoặc WEBP.";

    const match =
      typeof imageBase64 === "string"
        ? /^data:(image\/[a-zA-Z0-9.+-]+);base64,/.exec(imageBase64)
        : null;
    if (!match || !ALLOWED_IMAGE_MIMES.includes(match[1].toLowerCase())) {
      return res.status(400).json({ success: false, message: formatMsg });
    }

    const nameExt = String(fileName || "").includes(".")
      ? String(fileName).split(".").pop().toLowerCase()
      : "";
    if (nameExt && !ALLOWED_IMAGE_EXTS.includes(nameExt)) {
      return res.status(400).json({ success: false, message: formatMsg });
    }

    const base64Body = imageBase64.slice(match[0].length);
    const padding = base64Body.endsWith("==")
      ? 2
      : base64Body.endsWith("=")
        ? 1
        : 0;
    const sizeBytes = Math.floor((base64Body.length * 3) / 4) - padding;
    if (sizeBytes <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "File ảnh bị rỗng (0KB)!" });
    }
    if (sizeBytes > MAX_IMAGE_BYTES) {
      return res.status(413).json({
        success: false,
        message: `Ảnh nặng ${(sizeBytes / (1024 * 1024)).toFixed(1)}MB, vượt quá giới hạn 10MB! Vui lòng chọn ảnh nhỏ hơn.`,
      });
    }
    if (!isRealImageBuffer(Buffer.from(base64Body.slice(0, 32), "base64"))) {
      return res.status(400).json({
        success: false,
        message: "Nội dung file không phải ảnh hợp lệ (JPG, PNG hoặc WEBP)!",
      });
    }

    try {
      const safeBase = (fileName || "mon-an")
        .replace(/\.[^/.]+$/, "")
        .replace(/[^a-zA-Z0-9-_]/g, "_")
        .slice(0, 30);

      const uploadResult = await cloudinary.uploader.upload(imageBase64, {
        folder: "vres/menu",
        public_id: `${Date.now()}_${safeBase}`,
        resource_type: "image",
      });

      res.json({
        success: true,
        image_url: uploadResult.secure_url,
      });
    } catch (err) {
      console.error("Lỗi upload Cloudinary:", err.message);
      res
        .status(500)
        .json({ success: false, message: "Lỗi lưu ảnh: " + err.message });
    }
  },
);

// 1. Lấy danh sách danh mục & món ăn (kèm số lượng đã bán, sao đánh giá & nhãn)
router.get("/", async (req, res) => {
  const { category_id, search, tag } = req.query;
  try {
    const [categories] = await pool.query(
      "SELECT * FROM categories ORDER BY sort_order ASC, id ASC",
    );

    const [soldRows] = await pool
      .query(
        `SELECT o.menu_item_id, COALESCE(SUM(o.quantity), 0) AS sold_count
         FROM orders_order_items o
         INNER JOIN bills_payments b ON o.bill_id = b.id
         WHERE o.status != 'CANCELLED' AND b.is_paid = TRUE
         GROUP BY o.menu_item_id`,
      )
      .catch(() => [[]]);

    const soldMap = new Map();
    (soldRows || []).forEach((r) => {
      soldMap.set(Number(r.menu_item_id), Number(r.sold_count || 0));
    });

    const [ratingRows] = await pool
      .query(
        `SELECT menu_item_id, ROUND(AVG(rating), 1) AS avg_rating, COUNT(*) AS rating_count
         FROM item_reviews
         GROUP BY menu_item_id`,
      )
      .catch(() => [[]]);

    const ratingMap = new Map();
    (ratingRows || []).forEach((r) => {
      ratingMap.set(Number(r.menu_item_id), {
        avg_rating: Number(r.avg_rating || 0),
        rating_count: Number(r.rating_count || 0),
      });
    });

    await menuSchemaReady;
    let sql = `
      SELECT m.*, c.name AS category_name
      FROM menu_items m
      LEFT JOIN categories c ON m.category_id = c.id
      WHERE 1=1
    `;
    // Món trong "Lưu trữ" biến mất hoàn toàn khỏi diner / POS / bếp
    if (archiveColumnReady) sql += " AND m.is_archived = 0";
    const params = [];

    if (category_id && category_id !== "all") {
      sql += " AND m.category_id = ?";
      params.push(category_id);
    }
    if (search && search.trim()) {
      sql += " AND m.name LIKE ?";
      params.push(`%${search.trim()}%`);
    }
    sql += " ORDER BY m.id DESC";

    const [menu] = await pool.query(sql, params);

    const [options] = await pool
      .query("SELECT * FROM menu_item_options ORDER BY id ASC")
      .catch(() => [[]]);

    let enrichedMenu = menu.map((item) => {
      const rInfo = ratingMap.get(Number(item.id)) || {
        avg_rating: 0,
        rating_count: 0,
      };
      return {
        ...item,
        menu_tag: normalizeTag(item.menu_tag),
        sold_count: soldMap.get(Number(item.id)) || 0,
        avg_rating: rInfo.avg_rating,
        rating_count: rInfo.rating_count,
        options: options.filter((opt) => opt.menu_item_id === item.id),
      };
    });

    const rankedBySold = [...enrichedMenu].sort(
      (a, b) => b.sold_count - a.sold_count,
    );
    const topIds = new Set(
      rankedBySold
        .filter((x) => x.sold_count > 0)
        .slice(0, 6)
        .map((x) => Number(x.id)),
    );

    enrichedMenu = enrichedMenu.map((item) => ({
      ...item,
      is_bestseller: topIds.has(Number(item.id)),
    }));

    if (tag && tag !== "all") {
      if (tag === "bestseller") {
        enrichedMenu = enrichedMenu.filter((x) => x.is_bestseller);
      } else {
        const cleanTag = normalizeTag(tag);
        enrichedMenu = enrichedMenu.filter((x) => x.menu_tag === cleanTag);
      }
    }

    res.json({
      success: true,
      categories: categories || [],
      menu: enrichedMenu || [],
    });
  } catch (error) {
    console.error("Lỗi truy vấn menu:", error.message);
    res.status(500).json({ success: false, message: error.message, menu: [] });
  }
});

// 1b. Danh sách món đã Lưu trữ (chỉ ADMIN) - dùng cho tab "Lưu trữ" ở admin.html#menu
router.get(
  "/archived",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      await menuSchemaReady;
      if (!archiveColumnReady) {
        return res.json({ success: true, menu: [] });
      }
      const [menu] = await pool.query(
        `SELECT m.*, c.name AS category_name
         FROM menu_items m
         LEFT JOIN categories c ON m.category_id = c.id
         WHERE m.is_archived = 1
         ORDER BY m.name ASC`,
      );
      res.json({ success: true, menu: menu || [] });
    } catch (err) {
      console.error("Lỗi lấy món lưu trữ:", err.message);
      res.status(500).json({ success: false, message: err.message, menu: [] });
    }
  },
);

// ================= QUẢN LÝ DANH MỤC (CRUD - UC14) =================

router.post(
  "/categories",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Tên danh mục không được để trống!" });
    }
    try {
      const [result] = await pool.query(
        "INSERT INTO categories (name, sort_order) SELECT ?, COALESCE(MAX(sort_order), 0) + 1 FROM categories",
        [name.trim()],
      );
      res.json({
        success: true,
        message: "Đã thêm danh mục mới!",
        category: { id: result.insertId, name: name.trim() },
      });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// Đổi vị trí danh mục (phải đặt trước /categories/:id)
router.put(
  "/categories/reorder",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number) : [];
    if (ids.length === 0 || ids.some((id) => !Number.isInteger(id))) {
      return res
        .status(400)
        .json({ success: false, message: "Danh sách danh mục không hợp lệ!" });
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const [index, id] of ids.entries()) {
        await conn.query("UPDATE categories SET sort_order = ? WHERE id = ?", [
          index + 1,
          id,
        ]);
      }
      await conn.commit();
      getIO().emit("menu:updated", { action: "REORDER_CATEGORIES" });
      res.json({ success: true, message: "Đã lưu thứ tự danh mục!" });
    } catch (err) {
      await conn.rollback();
      res.status(500).json({ success: false, message: err.message });
    } finally {
      conn.release();
    }
  },
);

router.put(
  "/categories/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    const { name } = req.body;
    if (!name || !name.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Tên danh mục không được để trống!" });
    }
    try {
      await pool.query("UPDATE categories SET name = ? WHERE id = ?", [
        name.trim(),
        req.params.id,
      ]);
      res.json({ success: true, message: "Đã cập nhật danh mục!" });
    } catch (err) {
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

router.delete(
  "/categories/:id",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    try {
      await pool.query("DELETE FROM categories WHERE id = ?", [req.params.id]);
      res.json({ success: true, message: "Đã xóa danh mục!" });
    } catch (err) {
      res.status(400).json({
        success: false,
        message:
          "Không thể xóa danh mục đang có món ăn! Hãy xóa hoặc chuyển món trước.",
      });
    }
  },
);

// ================= QUẢN LÝ MÓN ĂN & SIZE/TOPPING (CRUD - UC14) =================

router.post("/", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  const {
    category_id,
    name,
    price,
    image_url,
    description,
    menu_tag = "NONE",
    is_available = true,
    options = [],
  } = req.body;

  if (!category_id || !name || price === undefined || Number(price) < 0) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng nhập đầy đủ danh mục, tên món và giá hợp lệ!",
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [result] = await conn.query(
      `INSERT INTO menu_items (category_id, name, price, image_url, description, menu_tag, options_config, is_available)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        Number(category_id),
        name.trim(),
        Number(price),
        image_url ? image_url.trim() : "",
        description ? description.trim() : "",
        normalizeTag(menu_tag),
        JSON.stringify(options),
        is_available ? 1 : 0,
      ],
    );
    const menuItemId = result.insertId;

    if (Array.isArray(options) && options.length > 0) {
      for (const opt of options) {
        if (opt.option_name && opt.option_type) {
          await conn.query(
            "INSERT INTO menu_item_options (menu_item_id, option_type, option_name, extra_price) VALUES (?, ?, ?, ?)",
            [
              menuItemId,
              opt.option_type,
              opt.option_name.trim(),
              Number(opt.extra_price || 0),
            ],
          );
        }
      }
    }

    await conn.commit();
    getIO().emit("menu:updated", { action: "CREATE", id: menuItemId });
    res.json({
      success: true,
      message: "Đã thêm món ăn mới thành công!",
      id: menuItemId,
    });
  } catch (err) {
    await conn.rollback();
    console.error("Lỗi thêm món:", err.message);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

router.put("/:id", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  const { id } = req.params;
  const {
    category_id,
    name,
    price,
    image_url,
    description,
    menu_tag = "NONE",
    is_available,
    options = [],
  } = req.body;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    await conn.query(
      `UPDATE menu_items
       SET category_id = ?, name = ?, price = ?, image_url = ?, description = ?, menu_tag = ?, options_config = ?, is_available = ?
       WHERE id = ?`,
      [
        Number(category_id),
        name.trim(),
        Number(price),
        image_url ? image_url.trim() : "",
        description ? description.trim() : "",
        normalizeTag(menu_tag),
        JSON.stringify(options),
        is_available ? 1 : 0,
        id,
      ],
    );

    await conn.query("DELETE FROM menu_item_options WHERE menu_item_id = ?", [
      id,
    ]);
    if (Array.isArray(options) && options.length > 0) {
      for (const opt of options) {
        if (opt.option_name && opt.option_type) {
          await conn.query(
            "INSERT INTO menu_item_options (menu_item_id, option_type, option_name, extra_price) VALUES (?, ?, ?, ?)",
            [
              id,
              opt.option_type,
              opt.option_name.trim(),
              Number(opt.extra_price || 0),
            ],
          );
        }
      }
    }

    await conn.commit();
    getIO().emit("menu:updated", { action: "UPDATE", id });
    res.json({ success: true, message: "Đã cập nhật món ăn thành công!" });
  } catch (err) {
    await conn.rollback();
    console.error("Lỗi cập nhật món:", err.message);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

// Xóa món:
//  - Chưa từng được đặt (không có trong orders_order_items) -> xóa thật (DELETE).
//  - Đã có khách đặt -> KHÔNG xóa cứng: chuyển vào "Lưu trữ" (is_archived = 1, is_available = 0)
//    để giữ nguyên hóa đơn / doanh thu cũ. Ảnh trên Cloudinary được giữ nguyên.
router.delete("/:id", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res
      .status(400)
      .json({ success: false, message: "Mã món ăn không hợp lệ!" });
  }
  try {
    await menuSchemaReady;
    const [rows] = await pool.query(
      archiveColumnReady
        ? "SELECT id, name, is_archived FROM menu_items WHERE id = ?"
        : "SELECT id, name, 0 AS is_archived FROM menu_items WHERE id = ?",
      [id],
    );
    if (rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Món ăn không tồn tại!" });
    }
    const item = rows[0];
    if (Number(item.is_archived) === 1) {
      return res.status(400).json({
        success: false,
        message: `Món "${item.name}" đã nằm trong mục Lưu trữ.`,
      });
    }

    const [[usage]] = await pool.query(
      "SELECT COUNT(*) AS total FROM orders_order_items WHERE menu_item_id = ?",
      [id],
    );

    if (Number(usage.total) > 0) {
      if (!archiveColumnReady) {
        return res.status(500).json({
          success: false,
          message:
            "Món đã có trong lịch sử hóa đơn nhưng DB chưa có cột is_archived. Hãy chạy: ALTER TABLE menu_items ADD COLUMN is_archived TINYINT(1) NOT NULL DEFAULT 0;",
        });
      }
      await pool.query(
        "UPDATE menu_items SET is_archived = 1, is_available = 0 WHERE id = ?",
        [id],
      );
      getIO().emit("menu:updated", { action: "ARCHIVE", id });
      return res.json({
        success: true,
        archived: true,
        message: `Món "${item.name}" đã có khách đặt nên được chuyển vào mục Lưu trữ (không xóa lịch sử hóa đơn, doanh thu). Bạn có thể khôi phục lại trong tab "Lưu trữ".`,
      });
    }

    // Chưa có khách đặt -> xóa thật (kèm tùy chọn size/topping của món)
    await pool
      .query("DELETE FROM menu_item_options WHERE menu_item_id = ?", [id])
      .catch(() => {});
    await pool.query("DELETE FROM menu_items WHERE id = ?", [id]);
    getIO().emit("menu:updated", { action: "DELETE", id });
    res.json({
      success: true,
      archived: false,
      message: `Đã xóa món "${item.name}"!`,
    });
  } catch (err) {
    console.error("Lỗi xóa món:", err.message);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Khôi phục món từ "Lưu trữ" về danh sách chính (trạng thái "Tạm hết hàng" để admin chủ động mở bán lại)
router.patch(
  "/:id/restore",
  verifyJWT,
  authorizeRoles("ADMIN"),
  async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Mã món ăn không hợp lệ!" });
    }
    try {
      await menuSchemaReady;
      if (!archiveColumnReady) {
        return res.status(500).json({
          success: false,
          message: "DB chưa có cột is_archived nên chưa thể khôi phục.",
        });
      }
      const [rows] = await pool.query(
        "SELECT id, name, is_archived FROM menu_items WHERE id = ?",
        [id],
      );
      if (rows.length === 0) {
        return res
          .status(404)
          .json({ success: false, message: "Món ăn không tồn tại!" });
      }
      const item = rows[0];
      if (Number(item.is_archived) !== 1) {
        return res.status(400).json({
          success: false,
          message: `Món "${item.name}" không nằm trong mục Lưu trữ.`,
        });
      }
      const [dups] = await pool.query(
        "SELECT id FROM menu_items WHERE is_archived = 0 AND LOWER(TRIM(name)) = LOWER(TRIM(?)) AND id <> ? LIMIT 1",
        [item.name, id],
      );
      if (dups.length > 0) {
        return res.status(409).json({
          success: false,
          message: `Đã có món "${item.name}" đang hoạt động trong thực đơn. Hãy đổi tên hoặc xóa món đó trước khi khôi phục.`,
        });
      }
      await pool.query(
        "UPDATE menu_items SET is_archived = 0, is_available = 0 WHERE id = ?",
        [id],
      );
      getIO().emit("menu:updated", { action: "RESTORE", id });
      res.json({
        success: true,
        message: `Đã khôi phục món "${item.name}" (trạng thái: Tạm hết hàng). Hãy mở bán lại bằng nút Sửa khi sẵn sàng.`,
      });
    } catch (err) {
      console.error("Lỗi khôi phục món:", err.message);
      res.status(500).json({ success: false, message: err.message });
    }
  },
);

// Bếp báo hết hàng / mở bán lại tức thì (UC08 / REQ-04)
router.patch("/:id/availability", async (req, res) => {
  const { id } = req.params;
  const { is_available } = req.body;
  try {
    await menuSchemaReady;
    await pool.query(
      `UPDATE menu_items SET is_available = ? WHERE id = ?${archiveColumnReady ? " AND is_archived = 0" : ""}`,
      [is_available, id],
    );
    const [rows] = await pool.query(
      "SELECT id, name, is_available FROM menu_items WHERE id = ?",
      [id],
    );

    if (rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Món ăn không tồn tại!" });
    }

    getIO().emit("menu:availability_changed", rows[0]);
    res.json({ success: true, item: rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
