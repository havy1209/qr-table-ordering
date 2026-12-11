// Middleware kiểm tra validation dữ liệu đầu vào (IEEE 830 Requirement)
const VALID_DINING_TYPES = [
  "DINE_IN",
  "DINEIN",
  "TAI_CHO",
  "TAKEAWAY",
  "TAKE_AWAY",
  "MANG_VE",
];

function validateOrderPayload(req, res, next) {
  const { table_id, items, dining_type } = req.body;

  if (
    table_id === undefined ||
    table_id === null ||
    (typeof table_id !== "string" && typeof table_id !== "number") ||
    String(table_id).trim() === ""
  ) {
    return res.status(400).json({
      success: false,
      message: "Thiếu hoặc sai định dạng mã bàn (table_id)!",
    });
  }

  if (
    dining_type &&
    !VALID_DINING_TYPES.includes(String(dining_type).trim().toUpperCase())
  ) {
    return res.status(400).json({
      success: false,
      message: "Hình thức phục vụ (dining_type) không hợp lệ!",
    });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Giỏ hàng phải có ít nhất 1 món ăn!",
    });
  }

  for (const item of items) {
    const qty = Number(item.quantity);
    if (!item.menu_item_id || !Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({
        success: false,
        message: "Số lượng món phải lớn hơn hoặc bằng 1!",
      });
    }
    if (
      item.dining_type &&
      !VALID_DINING_TYPES.includes(
        String(item.dining_type).trim().toUpperCase(),
      )
    ) {
      return res.status(400).json({
        success: false,
        message: "Hình thức phục vụ của món không hợp lệ!",
      });
    }
  }

  next();
}

module.exports = { validateOrderPayload };
