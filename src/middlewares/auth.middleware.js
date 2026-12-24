const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("../config/database");

if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  throw new Error("Thiếu JWT_SECRET trong môi trường production!");
}
const JWT_SECRET = process.env.JWT_SECRET || "super_secret_jwt_key_2026";

const staffOnly = (...roles) => [verifyJWT, authorizeRoles(...roles)];

// 1. Middleware xác thực JWT cho Nhân sự / Quản trị viên (UC13 / REQ-03)
// Dấu vân tay mật khẩu: đổi mật khẩu thì token cũ hết hiệu lực
function passwordVersion(hash) {
  return crypto.createHash("sha256").update(String(hash || "")).digest("hex").slice(0, 16);
}

// Kiểm tra chữ ký token, rồi đối chiếu tài khoản hiện tại trong DB
async function verifySession(token) {
  const decoded = jwt.verify(String(token || ""), JWT_SECRET);
  const [rows] = await pool.query("SELECT * FROM users WHERE id = ?", [decoded.id]);
  const user = rows[0];
  if (!user || user.is_active === 0 || decoded.username !== user.username || decoded.pv !== passwordVersion(user.password_hash)) {
    const err = new Error("Phiên đã bị thu hồi");
    err.name = "JsonWebTokenError";
    throw err;
  }
  return { ...decoded, role: user.role };
}

async function verifyJWT(req, res, next) {
  const authHeader = req.headers["authorization"];
  const token = authHeader && authHeader.split(" ")[1];

  if (!token) {
    return res
      .status(401)
      .json({ success: false, message: "Vui lòng đăng nhập để tiếp tục!" });
  }

  try {
    req.user = await verifySession(token);
  } catch (err) {
    const badToken = ["JsonWebTokenError", "TokenExpiredError"].includes(err.name);
    return res.status(badToken ? 401 : 500).json({
      success: false,
      message: badToken
        ? "Phiên đăng nhập hết hạn hoặc mật khẩu đã thay đổi, vui lòng đăng nhập lại!"
        : err.message,
    });
  }
  next();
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
  verifySession,
  passwordVersion,
  authorizeRoles,
  staffOnly,
  verifyTableToken,
  JWT_SECRET,
};
