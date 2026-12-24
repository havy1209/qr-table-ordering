// src/modules/table/billRequest.helper.js
// Quản lý "yêu cầu thu tiền mặt" của hóa đơn bằng SNAPSHOT các món lúc khách bấm báo.
//
// Hóa đơn là ĐỎ (is_billing) khi:
//   1) đã báo thu tiền (payment_method = CASH + có snapshot), và
//   2) mọi món hiện tại đều nằm trong snapshot (không có món mới / không tăng số lượng), và
//   3) mọi món đã xong (READY...).
// Có món mới ngoài snapshot -> không còn Đỏ: chưa xong = Vàng, xong hết = Xanh (phải báo lại).
// Tách hóa đơn Đỏ giữ yêu cầu trên phần gốc; tách hóa đơn màu khác xóa yêu cầu cũ
// để phần gốc không tự Đỏ lại sau khi món ngoài snapshot được tách đi.
const pool = require("../../config/database");

const READY_STATUSES = ["READY", "COMPLETED", "DONE", "SERVED"];
let ensurePromise = null;

function ensureSnapshotColumn() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const [rows] = await pool.query(
        `SELECT COUNT(*) AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'bills_payments'
           AND COLUMN_NAME = 'cash_request_snapshot'`,
      );
      if (Number(rows[0] ? rows[0].c : 0) === 0) {
        try {
          await pool.query(
            "ALTER TABLE bills_payments ADD COLUMN cash_request_snapshot TEXT NULL",
          );
        } catch (e) {
          if (e && e.code !== "ER_DUP_FIELDNAME") throw e;
        }
      }
    })().catch((e) => {
      ensurePromise = null;
      console.error(
        "[billRequest] Không thêm được cột cash_request_snapshot:",
        e.message,
      );
      throw e;
    });
  }
  return ensurePromise;
}
// Tự chạy 1 lần khi server khởi động (lỗi không làm sập server)
ensureSnapshotColumn().catch(() => {});

function itemKey(i) {
  return String(i.menu_item_id);
}

// { "menu_item_id": tổng số lượng }
function sumByMenu(items) {
  const m = {};
  (items || []).forEach((i) => {
    const k = itemKey(i);
    m[k] = (m[k] || 0) + Math.max(1, Number(i.quantity || 1));
  });
  return m;
}

function parseSnapshot(raw) {
  if (!raw) return null;
  try {
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    return o && typeof o === "object" ? o : null;
  } catch (e) {
    return null;
  }
}

function isReadyStatus(s) {
  return READY_STATUSES.includes(String(s || "").toUpperCase());
}

function computeBillFlags(bill, items) {
  const list = items || [];
  const snap = parseSnapshot(bill && bill.cash_request_snapshot);
  const isCash =
    String((bill && bill.payment_method) || "").toUpperCase() === "CASH";
  let cash_requested = false;
  if (bill && !bill.is_paid && isCash && snap) {
    const cur = sumByMenu(list);
    cash_requested = Object.keys(cur).every(
      (k) => cur[k] <= Number(snap[k] || 0),
    );
  }
  const allReady =
    list.length > 0 && list.every((i) => isReadyStatus(i.status));
  return { cash_requested, is_billing: cash_requested && allReady };
}

// Gộp snapshot của các HĐ đã báo thu tiền (cộng số lượng theo món). Không HĐ nào báo -> null
function mergeSnapshots(bills) {
  const out = {};
  let any = false;
  (bills || []).forEach((b) => {
    if (String(b.payment_method || "").toUpperCase() !== "CASH") return;
    const s = parseSnapshot(b.cash_request_snapshot);
    if (!s) return;
    any = true;
    Object.keys(s).forEach((k) => {
      out[k] = (out[k] || 0) + Number(s[k] || 0);
    });
  });
  return any ? out : null;
}

// Trạng thái bàn suy ra từ HĐ chưa thanh toán (giống cashier)
function deriveTableStatus(table, billsWithFlags) {
  if (!billsWithFlags || billsWithFlags.length === 0) {
    return ["BILLING", "OCCUPIED"].includes(table.status)
      ? "EMPTY"
      : table.status;
  }
  return billsWithFlags.some((b) => b.is_billing) ? "BILLING" : "OCCUPIED";
}

module.exports = {
  ensureSnapshotColumn,
  sumByMenu,
  parseSnapshot,
  computeBillFlags,
  mergeSnapshots,
  deriveTableStatus,
};
