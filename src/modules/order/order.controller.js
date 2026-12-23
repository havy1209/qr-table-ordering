const express = require("express");
const router = express.Router();
const pool = require("../../config/database");
const { getIO } = require("../../config/socket");
const {
  validateOrderPayload,
} = require("../../middlewares/validate.middleware");
const {
  verifyTableToken,
  verifyJWT,
  authorizeRoles,
} = require("../../middlewares/auth.middleware");

function normalizeDiningType(rawType, rawNote = "") {
  const upper = String(rawType || "")
    .trim()
    .toUpperCase();
  if (upper === "TAKEAWAY" || upper === "TAKE_AWAY" || upper === "MANG_VE") {
    return "TAKEAWAY";
  }
  if (upper === "DINE_IN" || upper === "DINEIN" || upper === "TAI_CHO") {
    return "DINE_IN";
  }
  if (/^\[\s*mang\s*v[eề]\s*\]/i.test(String(rawNote || "").trim())) {
    return "TAKEAWAY";
  }
  return "DINE_IN";
}

function formatNoteWithDiningType(rawNote, diningType) {
  const normalized = normalizeDiningType(diningType, rawNote);
  const prefix = normalized === "TAKEAWAY" ? "[Mang về]" : "[Tại chỗ]";
  const stripped = String(rawNote || "")
    .replace(/^\[\s*(mang\s*v[eề]|t[aạ]i\s*ch[oỗ])\s*\]\s*/i, "")
    .trim();
  return stripped ? `${prefix} ${stripped}` : prefix;
}

router.get("/active", async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT o.id, o.table_id, t.table_number, o.bill_id, o.menu_item_id,
             m.name, o.quantity, o.custom_notes, o.status,
             DATE_FORMAT(o.created_at, '%H:%i:%s') AS created_at
      FROM orders_order_items o
      JOIN menu_items m ON o.menu_item_id = m.id
      LEFT JOIN tables t ON o.table_id = t.id
      WHERE o.status IN ('PENDING', 'COOKING')
      ORDER BY o.created_at ASC
    `);

    const items = rows.map((row) => ({
      ...row,
      quantity: Number(row.quantity),
      dining_type: normalizeDiningType(null, row.custom_notes),
    }));

    res.json({ success: true, items });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
      message: error.message,
      items: [],
    });
  }
});

async function createOrderHandler(req, res) {
  const { table_id, items, dining_type } = req.body;

  try {
    // Kiểm tra toàn bộ giỏ trước, để không lưu dở đơn khi có món bị chặn
    for (const item of items) {
      const [rows] = await pool.query(
        "SELECT name, is_available, is_archived FROM menu_items WHERE id = ?",
        [item.menu_item_id],
      );
      const found = rows[0];
      let status = 0;
      let msg = "";
      if (!found) {
        status = 404;
        msg = `Món ID ${item.menu_item_id} không tồn tại!`;
      } else if (found.is_archived) {
        status = 400;
        msg = `Món "${found.name}" đã ngưng bán, vui lòng bỏ khỏi giỏ!`;
      } else if (!found.is_available) {
        status = 400;
        msg = `Món "${found.name}" vừa hết hàng, vui lòng chọn món khác!`;
      }
      if (status) {
        return res
          .status(status)
          .json({ success: false, error: msg, message: msg });
      }
    }

    // Khách chọn hóa đơn nào thì ghi đúng hóa đơn đó; không chọn thì như cũ
    const chosenBillId = Number(req.body.bill_id) || null;
    const [existingBills] = chosenBillId
      ? await pool.query(
          "SELECT id FROM bills_payments WHERE id = ? AND table_id = ? AND is_paid = FALSE",
          [chosenBillId, table_id],
        )
      : await pool.query(
          "SELECT id FROM bills_payments WHERE table_id = ? AND is_paid = FALSE ORDER BY merge_rank ASC, id ASC LIMIT 1",
          [table_id],
        );

    if (chosenBillId && existingBills.length === 0) {
      const msg = `Hóa đơn #${chosenBillId} không còn mở, vui lòng gửi lại và chọn hóa đơn khác!`;
      return res.status(409).json({ success: false, error: msg, message: msg });
    }

    let billId;
    if (existingBills.length > 0) {
      billId = existingBills[0].id;
    } else {
      const [billResult] = await pool.query(
        "INSERT INTO bills_payments (table_id, subtotal, discount_amount, final_amount, is_paid, payment_method) VALUES (?, 0, 0, 0, FALSE, NULL)",
        [table_id],
      );
      billId = billResult.insertId;
    }

    const createdItems = [];
    let addedSubtotal = 0;

    for (const item of items) {
      const qty = Number(item.quantity);
      const [menuRows] = await pool.query(
        "SELECT name, price, is_available FROM menu_items WHERE id = ?",
        [item.menu_item_id],
      );
      const menuItem = menuRows[0];

      if (!menuItem) {
        const msg = `Món ID ${item.menu_item_id} không tồn tại!`;
        return res.status(404).json({
          success: false,
          error: msg,
          message: msg,
        });
      }
      if (!menuItem.is_available) {
        const msg = `Món "${menuItem.name}" vừa hết hàng, vui lòng chọn món khác!`;
        return res.status(400).json({
          success: false,
          error: msg,
          message: msg,
        });
      }

      const itemDiningType = normalizeDiningType(
        item.dining_type || dining_type,
        item.custom_notes,
      );

      const finalNote = formatNoteWithDiningType(
        item.custom_notes,
        itemDiningType,
      );

      const [orderResult] = await pool.query(
        `INSERT INTO orders_order_items (table_id, bill_id, menu_item_id, quantity, custom_notes, status)
         VALUES (?, ?, ?, ?, ?, 'PENDING')`,
        [table_id, billId, item.menu_item_id, qty, finalNote],
      );

      addedSubtotal += Number(menuItem.price) * qty;

      createdItems.push({
        id: orderResult.insertId,
        table_id,
        bill_id: billId,
        menu_item_id: item.menu_item_id,
        name: menuItem.name,
        quantity: qty,
        custom_notes: finalNote,
        dining_type: itemDiningType,
        status: "PENDING",
        created_at: new Date().toLocaleTimeString("vi-VN"),
      });
    }

    await pool.query(
      "UPDATE bills_payments SET subtotal = subtotal + ?, final_amount = final_amount + ? WHERE id = ?",
      [addedSubtotal, addedSubtotal, billId],
    );

    await pool.query("UPDATE tables SET status = 'OCCUPIED' WHERE id = ?", [
      table_id,
    ]);

    const [tableRows] = await pool.query(
      "SELECT table_number FROM tables WHERE id = ? LIMIT 1",
      [table_id],
    );
    const tableNumber =
      tableRows.length > 0 ? tableRows[0].table_number : table_id;

    const batchDiningType =
      createdItems.length === 1
        ? createdItems[0].dining_type
        : normalizeDiningType(dining_type, "");

    const io = getIO();
    io.to("kitchen_room").emit("kds:new_order", {
      table_id,
      table_number: tableNumber,
      bill_id: billId,
      dining_type: batchDiningType,
      items: createdItems,
    });

    io.to("pos_cashier").emit("table:updated", {
      table_id,
      status: "OCCUPIED",
    });

    io.to("admin_room").emit("table:updated", {
      table_id,
      status: "OCCUPIED",
    });

    io.to(`table_${table_id}`).emit("table:order_synced", {
      table_id,
      bill_id: billId,
      dining_type: batchDiningType,
    });

    res.json({
      success: true,
      message: "Đã lưu đơn vào MySQL thành công!",
      bill_id: billId,
      dining_type: batchDiningType,
      items: createdItems,
    });
  } catch (error) {
    console.error("Lỗi lưu CSDL:", error);
    const msg =
      error.sqlMessage || error.message || "Lỗi ghi dữ liệu vào CSDL!";
    res.status(500).json({
      success: false,
      error: msg,
      message: msg,
    });
  }
}

router.post("/", verifyTableToken, validateOrderPayload, createOrderHandler);
router.post(
  "/submit",
  verifyTableToken,
  validateOrderPayload,
  createOrderHandler,
);

// ===================================================================
// HỦY / XÓA MÓN (chỉ khi món còn ở trạng thái PENDING)
//  - Khách: "Chờ bếp nhận" -> hủy 1 phần hoặc toàn bộ số lượng
//  - Bếp:   "Chờ nấu"      -> xóa cả vé (POST /kitchen-cancel, cần đăng nhập Bếp)
// Món đã COOKING / READY thì KHÔNG được hủy/xóa nữa.
// ===================================================================
function cancelError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// requested = { cancel: số lượng cần hủy | null, remaining: số lượng còn lại | null }
// guard     = { actor: "CUSTOMER" | "KITCHEN", token, tableId }
async function cancelPendingItem(conn, orderId, requested, guard) {
  const [itemRows] = await conn.query(
    "SELECT id, table_id, bill_id, menu_item_id, quantity, status FROM orders_order_items WHERE id = ? FOR UPDATE",
    [orderId],
  );
  const item = itemRows[0];
  if (!item) throw cancelError(404, "Không tìm thấy món cần hủy!");

  const [tableRows] = await conn.query(
    "SELECT id, table_number, qr_token, status FROM tables WHERE id = ? LIMIT 1",
    [item.table_id],
  );
  const table = tableRows[0] || {};

  if (guard.actor === "CUSTOMER") {
    const tok = String(guard.token || "").trim();
    const qr = String(table.qr_token || "").trim();
    const claimed =
      guard.tableId === undefined || guard.tableId === null
        ? ""
        : String(guard.tableId).trim();
    const sameTable =
      claimed !== "" &&
      (claimed === String(item.table_id) ||
        claimed.toUpperCase() ===
          String(table.table_number || "").toUpperCase());
    if (tok && qr && tok !== qr) {
      throw cancelError(403, "Mã QR bàn không hợp lệ hoặc đã bị làm mới!");
    }
    if (!sameTable && !(tok && qr && tok === qr)) {
      throw cancelError(403, "Món này không thuộc bàn của bạn!");
    }
  }

  if (String(item.status || "").toUpperCase() !== "PENDING") {
    throw cancelError(
      409,
      "Món đã được bếp nhận nấu hoặc không còn ở trạng thái chờ nên không thể hủy!",
    );
  }

  const [menuRows] = await conn.query(
    "SELECT name, price FROM menu_items WHERE id = ? LIMIT 1",
    [item.menu_item_id],
  );
  const menu = menuRows[0] || { name: "Món ăn", price: 0 };

  const qty = Number(item.quantity);
  let cancelQty = qty;
  if (requested.cancel !== null) {
    cancelQty = requested.cancel;
  } else if (requested.remaining !== null) {
    cancelQty = requested.remaining <= 0 ? qty : qty - requested.remaining;
  }
  if (!Number.isFinite(cancelQty) || cancelQty < 1 || cancelQty > qty) {
    throw cancelError(400, `Số lượng hủy không hợp lệ (tối đa ${qty})!`);
  }

  let billId = item.bill_id;
  if (billId) {
    const [billRows] = await conn.query(
      "SELECT id, is_paid FROM bills_payments WHERE id = ? FOR UPDATE",
      [billId],
    );
    if (billRows[0] && billRows[0].is_paid) {
      throw cancelError(409, "Hóa đơn đã thanh toán, không thể hủy món!");
    }
  }

  if (cancelQty >= qty) {
    await conn.query("DELETE FROM orders_order_items WHERE id = ?", [item.id]);
  } else {
    await conn.query(
      "UPDATE orders_order_items SET quantity = quantity - ? WHERE id = ?",
      [cancelQty, item.id],
    );
  }

  // Tính lại tiền hóa đơn theo các món còn lại
  let billDeleted = false;
  if (billId) {
    const [sumRows] = await conn.query(
      `SELECT COALESCE(SUM(o.quantity * m.price), 0) AS subtotal, COUNT(*) AS cnt
       FROM orders_order_items o
       JOIN menu_items m ON o.menu_item_id = m.id
       WHERE o.bill_id = ?`,
      [billId],
    );
    const subtotal = Number(sumRows[0].subtotal);
    if (Number(sumRows[0].cnt) === 0) {
      // Hóa đơn không còn món nào -> xóa luôn hóa đơn rỗng
      await conn.query("DELETE FROM bills_payments WHERE id = ?", [billId]);
      billDeleted = true;
    } else {
      await conn.query(
        "UPDATE bills_payments SET subtotal = ?, final_amount = GREATEST(0, ? - discount_amount) WHERE id = ?",
        [subtotal, subtotal, billId],
      );
    }
  }

  let tableStatus = table.status;
  if (billDeleted) {
    const [leftRows] = await conn.query(
      "SELECT COUNT(*) AS c FROM bills_payments WHERE table_id = ? AND is_paid = FALSE",
      [item.table_id],
    );
    if (Number(leftRows[0].c) === 0) {
      await conn.query("UPDATE tables SET status = 'EMPTY' WHERE id = ?", [
        item.table_id,
      ]);
      tableStatus = "EMPTY";
    }
  }

  return {
    order_id: item.id,
    table_id: item.table_id,
    bill_id: billId,
    name: menu.name,
    cancelled: cancelQty,
    remaining_quantity: qty - cancelQty,
    bill_deleted: billDeleted,
    table_status: tableStatus,
  };
}

function notifyItemCancelled(result, by) {
  try {
    const io = getIO();
    io.to(`table_${result.table_id}`).emit("order:item_cancelled", {
      order_id: result.order_id,
      table_id: result.table_id,
      name: result.name,
      cancelled: result.cancelled,
      remaining_quantity: result.remaining_quantity,
      by,
    });
    io.to(`table_${result.table_id}`).emit("table:order_synced", {
      table_id: result.table_id,
      bill_id: result.bill_id,
    });
    io.to("kitchen_room").emit("kds:table_changed", {
      table_id: result.table_id,
    });
    io.to("pos_cashier").to("admin_room").emit("table:updated", {
      table_id: result.table_id,
      status: result.table_status,
    });
  } catch (e) {
    console.error("Socket emit warning (hủy món):", e.message);
  }
}

// Khách hủy món (nhận nhiều kiểu request để khớp với diner.html:
// DELETE/PATCH/PUT /item/:id, POST /item/:id/cancel, POST /cancel-item ...)
async function customerCancelItemHandler(req, res) {
  const body = req.body || {};
  const orderId = Number(req.params.id || body.order_id || body.id);
  if (!orderId) {
    return res
      .status(400)
      .json({ success: false, message: "Thiếu mã món cần hủy!" });
  }

  const cancelRaw = Number(body.cancel_quantity ?? body.cancelQuantity);
  const hasRemaining =
    body.quantity !== undefined &&
    body.quantity !== null &&
    body.quantity !== "" &&
    Number.isFinite(Number(body.quantity));
  const requested = {
    cancel:
      Number.isFinite(cancelRaw) && cancelRaw > 0
        ? Math.floor(cancelRaw)
        : null,
    remaining: hasRemaining ? Math.floor(Number(body.quantity)) : null,
  };

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await cancelPendingItem(conn, orderId, requested, {
      actor: "CUSTOMER",
      token:
        req.headers["x-table-token"] || body.qr_token || req.query.token || "",
      tableId: body.table_id ?? req.query.table_id,
    });
    await conn.commit();
    notifyItemCancelled(result, "CUSTOMER");
    res.json({
      success: true,
      message: `Đã hủy ${result.cancelled} ${result.name}!`,
      ...result,
    });
  } catch (err) {
    await conn.rollback();
    res
      .status(err.status || 500)
      .json({ success: false, error: err.message, message: err.message });
  } finally {
    conn.release();
  }
}

router.delete("/item/:id", customerCancelItemHandler);
router.patch("/item/:id", customerCancelItemHandler);
router.put("/item/:id", customerCancelItemHandler);
router.post("/item/:id/quantity", customerCancelItemHandler);
router.post("/item/:id/cancel", customerCancelItemHandler);
router.post("/cancel-item", customerCancelItemHandler);
router.delete("/:id", customerCancelItemHandler);

// Bếp xóa món ở trạng thái "Chờ nấu" (xóa toàn bộ các dòng của vé)
router.post(
  "/kitchen-cancel",
  verifyJWT,
  authorizeRoles("KITCHEN", "ADMIN", "STAFF"),
  async (req, res) => {
    const ids = (Array.isArray(req.body.order_ids) ? req.body.order_ids : [])
      .map(Number)
      .filter(Boolean);
    if (ids.length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "Thiếu danh sách món cần xóa!" });
    }

    const cancelled = [];
    const skipped = [];
    for (const id of ids) {
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        const result = await cancelPendingItem(
          conn,
          id,
          { cancel: null, remaining: null },
          { actor: "KITCHEN" },
        );
        await conn.commit();
        notifyItemCancelled(result, "KITCHEN");
        cancelled.push(result);
      } catch (err) {
        await conn.rollback();
        skipped.push({ order_id: id, message: err.message });
      } finally {
        conn.release();
      }
    }

    if (cancelled.length === 0) {
      return res.status(409).json({
        success: false,
        message: skipped[0] ? skipped[0].message : "Không thể xóa món này!",
        skipped,
      });
    }
    res.json({
      success: true,
      message:
        skipped.length > 0
          ? `Đã xóa ${cancelled.length} dòng, ${skipped.length} dòng đã chuyển sang nấu nên không xóa được.`
          : `Đã xóa ${cancelled[0].name}!`,
      cancelled,
      skipped,
    });
  },
);

module.exports = router;
