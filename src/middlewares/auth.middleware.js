const jwt = require("jsonwebtoken");
const pool = require("../config/database");

const JWT_SECRET = process.env.JWT_SECRET || "super_secret_jwt_key_2026";

// 1. Middleware xác thực JWT cho Nhân sự / Quản trị viên (UC13 / REQ-03)
function verifyJWT(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res
      .status(401)
      .json({ success: false, message: "Vui lòng đăng nhập để tiếp tục!" });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded; // { id, username, role, email }
    next();
  } catch (err) {
    return res.status(403).json({
      success: false,
      message: "Phiên đăng nhập hết hạn hoặc Token không hợp lệ!",
    });
  }
}

// 2. Middleware phân quyền theo vai trò RBAC (Admin / Cashier / Kitchen)
function authorizeRoles(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Truy cập bị từ chối! Yêu cầu quyền: ${allowedRoles.join(", ")}`,
      });
    }
    next();
  };
}

// 3. Middleware xác thực Table Token khi khách quét mã QR tại bàn (UC01)
async function verifyTableToken(req, res, next) {
  const rawTableId = req.body.table_id || req.params.id || req.query.table_id;
  const rawToken =
    req.headers["x-table-token"] || req.body.qr_token || req.query.token;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";

  if (!rawTableId) return next();

  try {
    const isNumericId = /^\d+$/.test(String(rawTableId).trim());
    const [rows] = isNumericId
      ? await pool.query(
          "SELECT id, table_number, zone, status, qr_token FROM tables WHERE id = ? LIMIT 1",
          [Number(rawTableId)],
        )
      : await pool.query(
          "SELECT id, table_number, zone, status, qr_token FROM tables WHERE id = ? OR UPPER(table_number) = UPPER(?) LIMIT 1",
          [rawTableId, String(rawTableId).trim()],
        );

    if (rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Bàn không tồn tại trong hệ thống!" });
    }

    // Chuẩn hóa lại table_id về số id thực tế của bảng tables nếu cần
    if (req.body && req.body.table_id !== undefined) {
      req.body.table_id = rows[0].id;
    }

    // Nếu client có gửi kèm token không rỗng thì đối chiếu với DB
    if (
      token &&
      rows[0].qr_token &&
      String(rows[0].qr_token).trim() !== token
    ) {
      return res.status(403).json({
        success: false,
        message: "Mã QR bàn không hợp lệ hoặc đã bị làm mới!",
      });
    }

    req.tableInfo = rows[0];
    next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}

module.exports = {
  verifyJWT,
  authorizeRoles,
  verifyTableToken,
  JWT_SECRET,
};
