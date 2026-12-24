const express = require("express");
const router = express.Router();
const pool = require("../../config/database");
const { staffOnly } = require("../../middlewares/auth.middleware");

// Giờ Việt Nam (UTC+7), không phụ thuộc múi giờ của máy chủ
const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const SHIFT_START_HOUR = 6;

function getShiftInfo(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  const hour = Number.isNaN(d.getTime())
    ? 0
    : new Date(d.getTime() + VN_OFFSET_MS).getUTCHours();

  if (hour >= 6 && hour < 14) {
    return { code: "MORNING", label: "Ca Sáng (06h - 14h)" };
  }
  if (hour >= 14 && hour < 22) {
    return { code: "AFTERNOON", label: "Ca Chiều (14h - 22h)" };
  }
  return { code: "EVENING", label: "Ca Tối (22h - 06h)" };
}

// Ngày làm việc: từ 06h đến trước 06h hôm sau (ca tối sau 0h tính cho ngày trước)
function formatDateKey(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const shifted = d.getTime() + VN_OFFSET_MS - SHIFT_START_HOUR * 3600000;
  return new Date(shifted).toISOString().slice(0, 10);
}

function formatDisplayTime(dateInput) {
  const d = dateInput ? new Date(dateInput) : new Date();
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
}

router.get("/revenue", staffOnly("ADMIN", "CASHIER"), async (req, res) => {
  try {
    const { from, to, shift, payment_method } = req.query;

    const conditions = ["b.is_paid = 1"];
    const params = [];

    if (from) {
      // Lấy dư 1 ngày, lọc chính xác theo ngày làm việc ở bên dưới
      conditions.push(
        "DATE(COALESCE(b.paid_at, b.created_at)) >= DATE_SUB(?, INTERVAL 1 DAY)",
      );
      params.push(from);
    }
    if (to) {
      conditions.push(
        "DATE(COALESCE(b.paid_at, b.created_at)) <= DATE_ADD(?, INTERVAL 1 DAY)",
      );
      params.push(to);
    }
    if (payment_method && String(payment_method).toUpperCase() !== "ALL") {
      const m = String(payment_method).toUpperCase();
      if (m === "BANK_TRANSFER") {
        conditions.push(
          "UPPER(COALESCE(b.payment_method, '')) IN ('BANK_TRANSFER', 'VIETQR', 'VIETQR_FORCE', 'QR')",
        );
      } else {
        conditions.push("UPPER(COALESCE(b.payment_method, '')) = ?");
        params.push(m);
      }
    }

    const [rows] = await pool.query(
      `SELECT
         b.id,
         b.display_number,
         b.table_id,
         t.table_number,
         b.subtotal,
         b.discount_amount,
         b.final_amount,
         b.payment_method,
         b.paid_at,
         b.created_at,
         v.code AS voucher_code
       FROM bills_payments b
       LEFT JOIN tables t ON b.table_id = t.id
       LEFT JOIN vouchers v ON b.voucher_id = v.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY COALESCE(b.paid_at, b.created_at) DESC, b.id DESC`,
      params,
    );

    const targetShift = shift ? String(shift).toUpperCase() : "ALL";
    const enrichedBills = rows
      .map((r) => {
        const rawTime = r.paid_at || r.created_at;
        const shiftInfo = getShiftInfo(rawTime);
        const subtotal = Number(r.subtotal || r.final_amount || 0);
        const discount = Number(r.discount_amount || 0);
        const finalAmount = Number(r.final_amount || 0);
        return {
          id: r.id,
          display_number: r.display_number,
          table_id: r.table_id,
          table_number: r.table_number || r.table_id,
          created_at: formatDisplayTime(rawTime),
          date_key: formatDateKey(rawTime),
          shift_code: shiftInfo.code,
          shift_name: shiftInfo.label,
          payment_method: r.payment_method || "CASH",
          subtotal,
          discount_amount: discount,
          voucher_code: r.voucher_code || "",
          final_amount: finalAmount,
        };
      })
      .filter((b) => targetShift === "ALL" || b.shift_code === targetShift)
      .filter((b) => !from || b.date_key >= from)
      .filter((b) => !to || b.date_key <= to);

    const summary = enrichedBills.reduce(
      (acc, b) => {
        acc.total_revenue += b.final_amount;
        acc.bill_count += 1;
        acc.total_discount += b.discount_amount;
        return acc;
      },
      { total_revenue: 0, bill_count: 0, total_discount: 0 },
    );

    const dayShiftMap = new Map();
    const methodMap = new Map();

    for (const b of enrichedBills) {
      const dsKey = `${b.date_key}__${b.shift_code}`;
      if (!dayShiftMap.has(dsKey)) {
        dayShiftMap.set(dsKey, {
          date: b.date_key,
          shift: b.shift_name,
          bill_count: 0,
          revenue: 0,
        });
      }
      const dsItem = dayShiftMap.get(dsKey);
      dsItem.bill_count += 1;
      dsItem.revenue += b.final_amount;

      const mKey = (b.payment_method || "CASH").toUpperCase();
      if (!methodMap.has(mKey)) {
        methodMap.set(mKey, {
          payment_method: mKey,
          bill_count: 0,
          revenue: 0,
        });
      }
      const mItem = methodMap.get(mKey);
      mItem.bill_count += 1;
      mItem.revenue += b.final_amount;
    }

    res.json({
      success: true,
      summary,
      by_day_shift: Array.from(dayShiftMap.values()),
      by_payment_method: Array.from(methodMap.values()),
      bills: enrichedBills,
    });
  } catch (err) {
    console.error("Lỗi tạo báo cáo doanh thu:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
