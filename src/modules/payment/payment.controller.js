const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const pool = require("../../config/database");
const { getIO } = require("../../config/socket");
const {
  ensureSnapshotColumn,
  sumByMenu,
  computeBillFlags,
} = require("../table/billRequest.helper");

const COMPLETED_ITEM_STATUSES = ["READY", "COMPLETED", "DONE", "SERVED"];

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST ? process.env.SMTP_HOST : "smtp.gmail.com",
  port: Number(process.env.SMTP_PORT ? process.env.SMTP_PORT : 587),
  secure: false,
  auth: {
    user: process.env.SMTP_USER ? process.env.SMTP_USER : "",
    pass: process.env.SMTP_PASS ? process.env.SMTP_PASS : "",
  },
});

async function sendEReceiptEmail(toEmail, bill, items) {
  if (!toEmail) return { sent: false, reason: "Chưa có email khách hàng" };

  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.log(
      `[SMTP Worker Mock] Đã xếp hàng gửi E-Receipt Bill #${bill.display_number ?? bill.id} tới ${toEmail}`,
    );
    return { sent: true, mocked: true };
  }

  const safeItems = Array.isArray(items) ? items : [];
  const rowsHtml = safeItems
    .map(
      (item) => `
      <tr>
        <td style="padding:8px;border-bottom:1px solid #e2e8f0;">${item.name}</td>
        <td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:center;">${item.quantity}</td>
        <td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right;">${Number(item.price).toLocaleString("vi-VN")}đ</td>
        <td style="padding:8px;border-bottom:1px solid #e2e8f0;text-align:right;">${(Number(item.price) * Number(item.quantity)).toLocaleString("vi-VN")}đ</td>
      </tr>`,
    )
    .join("");

  const tableLabel = bill.table_number ? bill.table_number : bill.table_id;
  const methodLabel =
    bill.payment_method === "CASH" ? "TIỀN MẶT" : "CHUYỂN KHOẢN VIETQR";
  const subtotalVal = Number(bill.subtotal ? bill.subtotal : bill.final_amount);
  const voucherLabel = bill.voucher_code ? bill.voucher_code : "Không";
  const discountVal = Number(bill.discount_amount ? bill.discount_amount : 0);

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;padding:20px;">
      <h2 style="color:#ea580c;margin:0 0 6px;">VRes — Hóa Đơn Điện Tử (E-Receipt)</h2>
      <p style="color:#64748b;font-size:13px;margin:0 0 16px;">Mã hóa đơn: <b>#${bill.display_number ?? bill.id}</b> • Bàn: <b>${tableLabel}</b> • Phương thức: <b>${methodLabel}</b></p>
      <table style="width:100%;border-collapse:collapse;font-size:13px;">
        <thead>
          <tr style="background:#f8fafc;">
            <th style="padding:8px;text-align:left;">Món</th>
            <th style="padding:8px;text-align:center;">SL</th>
            <th style="padding:8px;text-align:right;">Đơn giá</th>
            <th style="padding:8px;text-align:right;">Thành tiền</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      <div style="margin-top:16px;text-align:right;font-size:14px;">
        <div>Tạm tính: <b>${subtotalVal.toLocaleString("vi-VN")}đ</b></div>
        <div>Giảm giá (${voucherLabel}): <b>-${discountVal.toLocaleString("vi-VN")}đ</b></div>
        <div style="font-size:17px;color:#ea580c;margin-top:6px;">Tổng thanh toán: <b>${Number(bill.final_amount).toLocaleString("vi-VN")}đ</b></div>
      </div>
    </div>
  `;

  await transporter.sendMail({
    from: `"VRes Restaurant" <${process.env.SMTP_USER}>`,
    to: toEmail,
    subject: `[VRes] Biên lai thanh toán Hóa đơn #${bill.display_number ?? bill.id}`,
    html,
  });

  return { sent: true, mocked: false };
}

async function resolveBillId(billId, tableId) {
  if (billId !== null && billId !== undefined && String(billId).trim() !== "") {
    return Number(billId);
  }
  if (!tableId) return null;
  const [rows] = await pool.query(
    "SELECT id FROM bills_payments WHERE table_id = ? AND is_paid = FALSE ORDER BY id ASC LIMIT 1",
    [tableId],
  );
  return rows[0] ? rows[0].id : null;
}

async function hasUnfinishedItems(billId) {
  const [unreadyRows] = await pool.query(
    `SELECT COUNT(*) AS unready_count
     FROM orders_order_items
     WHERE bill_id = ?
       AND UPPER(COALESCE(status, '')) NOT IN ('READY', 'COMPLETED', 'DONE', 'SERVED')`,
    [billId],
  );
  return Number(unreadyRows[0] ? unreadyRows[0].unready_count : 0) > 0;
}

async function isBillReadyForCashCheckout(billId) {
  // Chỉ thu tiền mặt khi HĐ đang ĐỎ (khách đã báo + chưa có món mới + mọi món xong),
  // cùng luật tính màu với GET /api/table (computeBillFlags).
  const [rows] = await pool.query(
    "SELECT * FROM bills_payments WHERE id = ? LIMIT 1",
    [billId],
  );
  const row = rows[0];
  if (!row || row.is_paid) return false;
  const [items] = await pool.query(
    "SELECT menu_item_id, quantity, status FROM orders_order_items WHERE bill_id = ?",
    [billId],
  );
  return computeBillFlags(row, items).is_billing;
}

async function settleBillAndNotify(
  billId,
  paymentMethod,
  customerEmail,
  customMessage,
) {
  const [bills] = await pool.query(
    "SELECT * FROM bills_payments WHERE id = ?",
    [billId],
  );
  const bill = bills[0];
  if (!bill) throw new Error("Hóa đơn không tồn tại!");

  if (!bill.is_paid) {
    await pool.query(
      `UPDATE bills_payments
       SET is_paid = TRUE,
           payment_method = ?,
           customer_email = COALESCE(?, customer_email),
           paid_at = NOW()
       WHERE id = ?`,
      [paymentMethod, customerEmail ? customerEmail : null, billId],
    );

    if (bill.voucher_id) {
      await pool.query(
        "UPDATE vouchers SET used_count = used_count + 1 WHERE id = ?",
        [bill.voucher_id],
      );
    }
  }

  const [remainingBills] = await pool.query(
    `SELECT
       COUNT(*) AS unpaid_count,
       SUM(CASE WHEN UPPER(COALESCE(payment_method, '')) = 'CASH' THEN 1 ELSE 0 END) AS pending_cash_count
     FROM bills_payments
     WHERE table_id = ? AND is_paid = FALSE`,
    [bill.table_id],
  );

  const unpaidCount = Number(
    remainingBills[0] ? remainingBills[0].unpaid_count : 0,
  );
  const pendingCashCount = Number(
    remainingBills[0] ? remainingBills[0].pending_cash_count : 0,
  );
  // Trả hết bill: giữ bàn "đang phục vụ" đến khi khách reset hoặc rời trang
  let paidHold = false;
  if (unpaidCount <= 0) {
    if (!bill.is_paid) {
      await pool.query("UPDATE tables SET paid_hold_at = NOW() WHERE id = ?", [
        bill.table_id,
      ]);
    }
    const [holdRows] = await pool.query(
      "SELECT paid_hold_at FROM tables WHERE id = ?",
      [bill.table_id],
    );
    paidHold = Boolean(holdRows[0]?.paid_hold_at);
  }
  const newTableStatus =
    unpaidCount <= 0
      ? paidHold
        ? "OCCUPIED"
        : "EMPTY"
      : pendingCashCount > 0
        ? "BILLING"
        : "OCCUPIED";
  await pool.query("UPDATE tables SET status = ? WHERE id = ?", [
    newTableStatus,
    bill.table_id,
  ]);
  const [items] = await pool.query(
    `SELECT oi.id, oi.quantity, m.name, m.price
     FROM orders_order_items oi
     JOIN menu_items m ON oi.menu_item_id = m.id
     WHERE oi.bill_id = ?`,
    [billId],
  );

  const [tableRows] = await pool.query(
    "SELECT table_number FROM tables WHERE id = ?",
    [bill.table_id],
  );

  let voucherCode = null;
  if (bill.voucher_id) {
    const [vRows] = await pool.query("SELECT code FROM vouchers WHERE id = ?", [
      bill.voucher_id,
    ]);
    voucherCode = vRows[0] ? vRows[0].code : null;
  }

  const resolvedEmail = customerEmail ? customerEmail : bill.customer_email;
  const resolvedTable = tableRows[0]
    ? tableRows[0].table_number
    : bill.table_id;

  const enrichedBill = {
    ...bill,
    is_paid: 1,
    voucher_code: voucherCode,
    payment_method: paymentMethod,
    customer_email: resolvedEmail,
    table_number: resolvedTable,
  };

  try {
    const io = getIO();
    io.to(`table_${bill.table_id}`)
      .to("pos_cashier")
      .emit("payment:success", {
        bill_id: Number(billId),
        bill_display_number: bill.display_number,
        table_id: bill.table_id,
        status: newTableStatus,
        paid_hold: paidHold,
        message: customMessage
          ? customMessage
          : "Thanh toán thành công! Cảm ơn quý khách.",
      });
    io.to("pos_cashier").to("admin_room").emit("table:updated", {
      table_id: bill.table_id,
      status: newTableStatus,
    });
    // Thanh toán xong -> cập nhật số lượng "Bán chạy" / "Đã bán" ở diner & admin
    io.emit("menu:updated", { action: "SOLD", bill_id: Number(billId) });
  } catch (e) {
    console.error("Socket emit warning:", e.message);
  }

  if (resolvedEmail) {
    setImmediate(() => {
      sendEReceiptEmail(resolvedEmail, enrichedBill, items).catch((err) =>
        console.error("Lỗi gửi E-Receipt tự động:", err.message),
      );
    });
  }

  return { bill: enrichedBill, items, newTableStatus };
}

router.post("/apply-voucher", async (req, res) => {
  const { bill_id, table_id, voucher_code } = req.body;
  try {
    let query = "SELECT * FROM bills_payments WHERE is_paid = FALSE AND ";
    const params = [];

    if (bill_id) {
      query += "id = ? LIMIT 1";
      params.push(bill_id);
    } else {
      query += "table_id = ? ORDER BY id ASC LIMIT 1";
      params.push(table_id);
    }

    const [bills] = await pool.query(query, params);
    if (bills.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Chưa có hóa đơn đang mở để áp mã giảm giá!",
      });
    }

    const bill = bills[0];
    const subtotal = Number(bill.subtotal ? bill.subtotal : bill.final_amount);

    if (!voucher_code || !String(voucher_code).trim()) {
      await pool.query(
        "UPDATE bills_payments SET voucher_id = NULL, discount_amount = 0, final_amount = ? WHERE id = ?",
        [subtotal, bill.id],
      );
      return res.json({
        success: true,
        bill_id: bill.id,
        bill_display_number: bill.display_number,
        subtotal,
        discount_amount: 0,
        final_amount: subtotal,
        message: "Đã gỡ mã giảm giá",
      });
    }

    const cleanCode = String(voucher_code).trim().toUpperCase();
    const [vRows] = await pool.query(
      `SELECT * FROM vouchers
       WHERE code = ? AND is_active = 1
         AND DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 HOUR) BETWEEN valid_from AND valid_to
         AND used_count < usage_limit`,
      [cleanCode],
    );

    if (vRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Mã Voucher không hợp lệ, hết lượt hoặc đã hết hạn!",
      });
    }

    const v = vRows[0];
    if (subtotal < Number(v.min_bill_amount)) {
      return res.status(400).json({
        success: false,
        message: `Đơn tối thiểu ${Number(v.min_bill_amount).toLocaleString("vi-VN")}đ để dùng mã ${cleanCode}!`,
      });
    }

    let discount = Math.round((subtotal * Number(v.discount_percent)) / 100);
    if (
      Number(v.max_discount_amount) > 0 &&
      discount > Number(v.max_discount_amount)
    ) {
      discount = Number(v.max_discount_amount);
    }
    const finalAmount = Math.max(0, subtotal - discount);

    await pool.query(
      "UPDATE bills_payments SET voucher_id = ?, discount_amount = ?, final_amount = ? WHERE id = ?",
      [v.id, discount, finalAmount, bill.id],
    );

    try {
      const io = getIO();
      io.to("pos_cashier").emit("table:updated", {
        table_id: bill.table_id,
      });
    } catch (e) {}

    res.json({
      success: true,
      bill_id: bill.id,
      bill_display_number: bill.display_number,
      voucher_code: cleanCode,
      subtotal,
      discount_amount: discount,
      final_amount: finalAmount,
      message: `Áp dụng mã ${cleanCode} giảm ${discount.toLocaleString("vi-VN")}đ!`,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post("/request-cash", async (req, res) => {
  const { table_id, bill_id } = req.body;
  try {
    let query =
      "SELECT b.*, t.table_number FROM bills_payments b JOIN tables t ON b.table_id = t.id WHERE b.is_paid = FALSE AND ";
    const params = [];

    if (bill_id) {
      query += "b.id = ? LIMIT 1";
      params.push(bill_id);
    } else {
      query += "b.table_id = ? ORDER BY b.id ASC LIMIT 1";
      params.push(table_id);
    }

    const [bills] = await pool.query(query, params);
    const bill = bills[0];

    if (!bill || Number(bill.final_amount) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Bàn chưa có món ăn cần thanh toán!",
      });
    }

    if (await hasUnfinishedItems(bill.id)) {
      return res.status(400).json({
        success: false,
        message: "Bếp chưa nấu xong hết món nên chưa thể thanh toán!",
      });
    }

    // Lưu SNAPSHOT các món lúc khách báo thu tiền (để biết sau này có món mới hay không)
    try {
      await ensureSnapshotColumn();
      const [snapItems] = await pool.query(
        "SELECT menu_item_id, quantity FROM orders_order_items WHERE bill_id = ?",
        [bill.id],
      );
      await pool.query(
        "UPDATE bills_payments SET payment_method = 'CASH', cash_request_snapshot = ? WHERE id = ?",
        [JSON.stringify(sumByMenu(snapItems)), bill.id],
      );
    } catch (snapErr) {
      await pool.query(
        "UPDATE bills_payments SET payment_method = 'CASH' WHERE id = ?",
        [bill.id],
      );
    }
    await pool.query("UPDATE tables SET status = 'BILLING' WHERE id = ?", [
      bill.table_id,
    ]);

    try {
      const io = getIO();
      io.to("pos_cashier")
        .to("admin_room")
        .emit("payment:cash_requested", {
          bill_id: bill.id,
          bill_display_number: bill.display_number,
          table_id: bill.table_id,
          table_number: bill.table_number,
          final_amount: Number(bill.final_amount),
          message: `Khách ${bill.table_number} yêu cầu thanh toán TIỀN MẶT (${Number(bill.final_amount).toLocaleString("vi-VN")}đ)!`,
        });
      io.to("pos_cashier").to("admin_room").emit("table:updated", {
        table_id: bill.table_id,
        status: "BILLING",
      });
    } catch (e) {}

    res.json({
      success: true,
      bill_id: bill.id,
      bill_display_number: bill.display_number,
      final_amount: Number(bill.final_amount),
      message:
        "Đã báo nhân viên ra bàn thu tiền mặt! Vui lòng đợi trong giây lát.",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

async function handleCounterCheckout(req, res) {
  const { bill_id, table_id, customer_email, payment_method } = req.body;
  try {
    const resolvedBillId = await resolveBillId(bill_id, table_id);
    if (!resolvedBillId) {
      return res
        .status(400)
        .json({ success: false, message: "Thiếu mã hóa đơn cần thanh toán!" });
    }

    const method =
      String(payment_method ? payment_method : "CASH").toUpperCase() ===
      "VIETQR"
        ? "VIETQR"
        : "CASH";

    if (
      method === "CASH" &&
      !(await isBillReadyForCashCheckout(resolvedBillId))
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Chỉ có thể thu tiền mặt khi bàn/hóa đơn đang ở trạng thái Chờ tính tiền!",
      });
    }

    const result = await settleBillAndNotify(
      resolvedBillId,
      method,
      customer_email,
      method === "CASH"
        ? "Thu ngân đã xác nhận thu tiền mặt! Cảm ơn quý khách."
        : "Thu ngân đã xác nhận thanh toán! Cảm ơn quý khách.",
    );
    res.json({
      success: true,
      message: `Đã thu tiền mặt bàn ${result.bill.table_number}!`,
      receipt_k80: { bill: result.bill, items: result.items },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
}

router.post("/counter-checkout", handleCounterCheckout);
router.post("/confirm", handleCounterCheckout);

router.post("/vietqr", async (req, res) => {
  const { table_id, bill_id } = req.body;

  try {
    let query = "SELECT * FROM bills_payments WHERE is_paid = FALSE AND ";
    const params = [];

    if (bill_id) {
      query += "id = ? LIMIT 1";
      params.push(bill_id);
    } else {
      query += "table_id = ? ORDER BY id ASC LIMIT 1";
      params.push(table_id);
    }

    const [bills] = await pool.query(query, params);
    const bill = bills[0];

    if (!bill || Number(bill.final_amount) <= 0) {
      return res.status(400).json({
        success: false,
        message: "Bàn chưa có món ăn cần thanh toán!",
      });
    }

    if (await hasUnfinishedItems(bill.id)) {
      return res.status(400).json({
        success: false,
        message: "Bếp chưa nấu xong hết món nên chưa thể thanh toán!",
      });
    }

    const finalAmount = Math.round(Number(bill.final_amount));
    const BANK_ID = String(process.env.VIETQR_BANK_ID || "").trim();
    const ACCOUNT_NO = String(process.env.VIETQR_ACCOUNT_NO || "").trim();
    const ACCOUNT_NAME = String(process.env.VIETQR_ACCOUNT_NAME || "").trim();
    if (!BANK_ID || !ACCOUNT_NO) {
      return res.status(503).json({
        success: false,
        message: "Chưa cấu hình ngân hàng nhận tiền cho VietQR.",
      });
    }
    const TEMPLATE = "compact2";
    const DESCRIPTION = `BILL_${bill.id}_${String(bill.table_id).toUpperCase()}`;
    const qrParams = new URLSearchParams({
      amount: String(finalAmount),
      addInfo: DESCRIPTION,
    });
    if (ACCOUNT_NAME) qrParams.set("accountName", ACCOUNT_NAME);

    const qrUrl = `https://img.vietqr.io/image/${BANK_ID}-${ACCOUNT_NO}-${TEMPLATE}.png?${qrParams.toString()}`;

    res.json({
      success: true,
      bill_id: bill.id,
      bill_display_number: bill.display_number,
      table_id: bill.table_id,
      subtotal: Number(bill.subtotal),
      discount_amount: Number(bill.discount_amount),
      final_amount: finalAmount,
      qrUrl,
    });
  } catch (error) {
    console.error("Lỗi tạo mã VietQR:", error.message);
    res
      .status(500)
      .json({ success: false, message: "Lỗi truy vấn hóa đơn từ CSDL!" });
  }
});

router.post("/mock-webhook", async (req, res) => {
  const { bill_id, customer_email } = req.body;
  try {
    await settleBillAndNotify(
      bill_id,
      "VIETQR",
      customer_email,
      "Thanh toán chuyển khoản VietQR thành công! Cảm ơn quý khách.",
    );
    res.json({
      success: true,
      message: "Đã nhận Webhook thanh toán & giải phóng bàn!",
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post("/vietqr-webhook", async (req, res) => {
  try {
    const secret = process.env.VIETQR_WEBHOOK_SECRET;
    if (!secret) {
      return res
        .status(503)
        .json({ success: false, message: "Chưa cấu hình VIETQR_WEBHOOK_SECRET!" });
    }
    const signature = req.headers["x-webhook-signature"];

    {
      const expected = crypto
        .createHmac("sha256", secret)
        .update(JSON.stringify(req.body))
        .digest("hex");
      if (signature !== expected) {
        return res.status(401).json({
          success: false,
          message: "Chữ ký HMAC Webhook không hợp lệ!",
        });
      }
    }

    let billId = req.body.bill_id;
    if (!billId && req.body.description) {
      const m = String(req.body.description).match(/BILL[_\s]*(\d+)/i);
      if (m) billId = Number(m[1]);
    }
    if (!billId) {
      return res.status(400).json({
        success: false,
        message: "Không nhận diện được mã hóa đơn từ Webhook!",
      });
    }

    const [due] = await pool.query(
      "SELECT final_amount FROM bills_payments WHERE id = ?",
      [billId],
    );
    if (!due[0] || !(Number(req.body.amount) >= Number(due[0].final_amount))) {
      return res
        .status(400)
        .json({ success: false, message: "Số tiền không khớp hóa đơn!" });
    }

    await settleBillAndNotify(
      billId,
      "VIETQR",
      req.body.customer_email,
      "Thanh toán chuyển khoản VietQR tự động thành công!",
    );

    res.json({
      success: true,
      message: "Đã đối soát chữ ký HMAC Webhook & đóng bàn!",
      bill_id: billId,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post("/force-confirm", async (req, res) => {
  const { bill_id, customer_email } = req.body;
  try {
    const result = await settleBillAndNotify(
      bill_id,
      "VIETQR",
      customer_email,
      "Thu ngân đã xác nhận chuyển khoản VietQR!",
    );
    res.json({
      success: true,
      message: `Đã xác nhận chuyển khoản bàn ${result.bill.table_number}!`,
      receipt_k80: { bill: result.bill, items: result.items },
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get("/ereceipt/history", async (req, res) => {
  try {
    const requestedLimit = Number(req.query.limit);
    const safeLimit =
      Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 1000)
        : 500;
    const [rows] = await pool.query(
      `SELECT b.*, t.table_number, v.code AS voucher_code,
              UNIX_TIMESTAMP(COALESCE(b.paid_at, b.created_at)) AS paid_ts
       FROM bills_payments b
       LEFT JOIN tables t ON b.table_id = t.id
       LEFT JOIN vouchers v ON b.voucher_id = v.id
       WHERE b.is_paid = TRUE
       ORDER BY COALESCE(b.paid_at, b.created_at) DESC, b.id DESC
       LIMIT ?`,
      [safeLimit],
    );
    res.json({ success: true, bills: rows });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.get("/ereceipt/:billId", async (req, res) => {
  const rawId = String(req.params.billId || "").trim();
  const billId = Number(rawId);
  if (!rawId || !Number.isInteger(billId) || billId <= 0) {
    return res.status(400).json({
      success: false,
      message: "Mã hóa đơn không hợp lệ!",
    });
  }

  try {
    const [bills] = await pool.query(
      `SELECT b.*, t.table_number, v.code AS voucher_code,
              UNIX_TIMESTAMP(COALESCE(b.paid_at, b.created_at)) AS paid_ts
       FROM bills_payments b
       LEFT JOIN tables t ON b.table_id = t.id
       LEFT JOIN vouchers v ON b.voucher_id = v.id
       WHERE b.id = ?
       LIMIT 1`,
      [billId],
    );
    if (bills.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy hóa đơn!",
      });
    }

    const [items] = await pool.query(
      `SELECT oi.id, oi.quantity, oi.custom_notes, m.name, m.price
       FROM orders_order_items oi
       JOIN menu_items m ON oi.menu_item_id = m.id
       WHERE oi.bill_id = ?
       ORDER BY oi.id ASC`,
      [billId],
    );

    res.json({
      success: true,
      bill: bills[0],
      items,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

router.post("/ereceipt/resend", async (req, res) => {
  const { bill_id, email } = req.body;
  if (!bill_id || !email) {
    return res
      .status(400)
      .json({ success: false, message: "Vui lòng nhập mã hóa đơn và email!" });
  }

  try {
    const billNumber = Number(bill_id);
    if (!Number.isSafeInteger(billNumber) || billNumber < 1) {
      return res
        .status(400)
        .json({ success: false, message: "Mã hóa đơn không hợp lệ!" });
    }

    const [bills] = await pool.query(
      `SELECT b.*, t.table_number, v.code AS voucher_code,
              UNIX_TIMESTAMP(COALESCE(b.paid_at, b.created_at)) AS paid_ts
       FROM bills_payments b
       LEFT JOIN tables t ON b.table_id = t.id
       LEFT JOIN vouchers v ON b.voucher_id = v.id
       WHERE b.display_number = ? OR b.id = ?
       ORDER BY CASE WHEN b.display_number = ? THEN 0 ELSE 1 END
       LIMIT 1`,
      [billNumber, billNumber, billNumber],
    );
    if (bills.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy hóa đơn!" });
    }
    const bill = bills[0];

    const [items] = await pool.query(
      `SELECT oi.id, oi.quantity, m.name, m.price
       FROM orders_order_items oi
       JOIN menu_items m ON oi.menu_item_id = m.id
       WHERE oi.bill_id = ?`,
      [bill.id],
    );

    const cleanEmail = email.trim();
    await pool.query(
      "UPDATE bills_payments SET customer_email = ? WHERE id = ?",
      [cleanEmail, bill.id],
    );

    await sendEReceiptEmail(cleanEmail, bill, items);
    res.json({
      success: true,
      message: `Đã gửi Bill #${bill.display_number ?? bill.id} đến ${cleanEmail}`,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// Khách chỉ được gửi E-Receipt cho hóa đơn đã thanh toán thuộc đúng bàn QR.
router.post("/ereceipt/customer-resend", async (req, res) => {
  const billId = Number(req.body?.bill_id);
  const tableId = String(req.body?.table_id || "").trim();
  const qrToken = String(req.body?.qr_token || "").trim();
  const email = String(req.body?.email || "").trim();
  if (
    !Number.isSafeInteger(billId) ||
    billId < 1 ||
    !tableId ||
    !qrToken ||
    email.length > 254 ||
    !/^[\x21-\x7E]+$/.test(email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return res.status(400).json({
      success: false,
      message:
        "Vui lòng kiểm tra mã hóa đơn, mã QR bàn và email không dấu.",
    });
  }

  try {
    const [bills] = await pool.query(
      `SELECT b.*, t.table_number, v.code AS voucher_code
       FROM bills_payments b
       JOIN tables t ON t.id = b.table_id
       LEFT JOIN vouchers v ON v.id = b.voucher_id
       WHERE b.id = ? AND b.table_id = ? AND t.qr_token = ?
         AND b.is_paid = TRUE
       LIMIT 1`,
      [billId, tableId, qrToken],
    );
    if (bills.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy hóa đơn đã thanh toán của bàn này.",
      });
    }

    const bill = bills[0];
    const [items] = await pool.query(
      `SELECT oi.id, oi.quantity, m.name, m.price
       FROM orders_order_items oi
       JOIN menu_items m ON m.id = oi.menu_item_id
       WHERE oi.bill_id = ?`,
      [bill.id],
    );
    await pool.query(
      "UPDATE bills_payments SET customer_email = ? WHERE id = ?",
      [email, bill.id],
    );

    try {
      getIO()
        .to("pos_cashier")
        .to("admin_room")
        .emit("bill:updated", {
          bill_id: bill.id,
          table_id: bill.table_id,
          action: "CUSTOMER_EMAIL_UPDATED",
        });
    } catch (err) {
      console.error("Không phát được cập nhật email hóa đơn:", err.message);
    }

    let delivery;
    try {
      delivery = await sendEReceiptEmail(email, bill, items);
    } catch (err) {
      console.error("Lỗi gửi E-Receipt khách hàng:", err.message);
      return res.status(502).json({
        success: false,
        email_saved: true,
        message: "Email đã lưu cho hóa đơn nhưng gửi E-Receipt thất bại.",
      });
    }

    const displayNumber = bill.display_number ?? bill.id;
    const message = delivery.mocked
      ? `Đã lưu email cho hóa đơn #${displayNumber}, nhưng hiện chưa gửi được thư.`
      : `Đã gửi hóa đơn #${displayNumber} đến email ${email}.`;
    res.json({
      success: true,
      email,
      mocked: Boolean(delivery.mocked),
      message,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
