const express = require("express");
const router = express.Router();
const pool = require("../../config/database");
const {
  getIO,
  leaveDiner,
  isChatActive,
  resetPaidTable,
} = require("../../config/socket");
const crypto = require("crypto");
const {
  insertBillWithDisplayNumber,
} = require("../billNumber.helper");
const {
  ensureSnapshotColumn,
  computeBillFlags,
  mergeSnapshots,
  deriveTableStatus,
} = require("./billRequest.helper");
const {
  verifyJWT,
  authorizeRoles,
  staffOnly,
} = require("../../middlewares/auth.middleware");

function inferDiningType(rawNote = "", rawType = "") {
  const noteStr = String(rawNote || "").trim();
  if (/^\[\s*mang\s*v[eề]\s*\]/i.test(noteStr)) {
    return "TAKEAWAY";
  }
  if (/^\[\s*t[aạ]i\s*ch[oỗ]\s*\]/i.test(noteStr)) {
    return "DINE_IN";
  }
  const upper = String(rawType || "")
    .trim()
    .toUpperCase();
  if (upper === "TAKEAWAY" || upper === "TAKE_AWAY" || upper === "MANG_VE") {
    return "TAKEAWAY";
  }
  return "DINE_IN";
}

// 1. Lấy danh sách toàn bộ sơ đồ bàn & hóa đơn chưa thanh toán (UC09)
router.get("/", async (req, res) => {
  try {
    await ensureSnapshotColumn().catch(() => {});
    const [tables] = await pool.query(
      "SELECT * FROM tables ORDER BY zone ASC, table_number ASC",
    );
    const [bills] = await pool.query(
      "SELECT * FROM bills_payments WHERE is_paid = FALSE ORDER BY merge_rank ASC, id ASC",
    );
    const [items] = await pool.query(`
      SELECT o.*, m.name, m.price
      FROM orders_order_items o
      JOIN menu_items m ON o.menu_item_id = m.id
      JOIN bills_payments b ON o.bill_id = b.id
      WHERE b.is_paid = FALSE
      ORDER BY o.id ASC
    `);

    const normalizedItems = items.map((i) => ({
      ...i,
      price: Number(i.price || 0),
      quantity: Number(i.quantity || 1),
      dining_type: inferDiningType(i.custom_notes, i.dining_type),
    }));

    const data = tables.map((t) => {
      const tableBills = bills
        .filter((b) => b.table_id === t.id)
        .map((b) => {
          const billItems = normalizedItems.filter((i) => i.bill_id === b.id);
          return { ...b, items: billItems, ...computeBillFlags(b, billItems) };
        });
      const totalAmount = tableBills.reduce(
        (sum, b) => sum + Number(b.final_amount),
        0,
      );
      // Trạng thái bàn suy ra từ hóa đơn (Đỏ -> BILLING), không dùng cột tables.status cũ
      const displayStatus = deriveTableStatus(t, tableBills);
      const chatActive = isChatActive(t.id, tableBills.length > 0);
      return {
        ...t,
        status:
          chatActive || (t.paid_hold_at && tableBills.length === 0)
            ? "OCCUPIED"
            : displayStatus,
        paid_hold: Boolean(t.paid_hold_at) && tableBills.length === 0,
        chat_active: chatActive,
        bills: tableBills,
        totalAmount,
      };
    });

    res.json({ success: true, tables: data });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Diner báo khách thoát / F5 (navigator.sendBeacon)
router.post("/chat-leave", async (req, res) => {
  try {
    await leaveDiner(String(req.query.sid || ""), true);
    res.status(204).end();
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Khách xác nhận làm mới bàn sau khi đã thanh toán hết
router.post("/:id/reset-session", async (req, res) => {
  try {
    const [rows] = await pool.query(
      "SELECT id, qr_token FROM tables WHERE id = ? LIMIT 1",
      [req.params.id],
    );
    const table = rows[0];
    if (!table) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy bàn!" });
    }
    const token = req.headers["x-table-token"] || req.body?.qr_token || "";
    if (table.qr_token && token !== table.qr_token) {
      return res
        .status(403)
        .json({ success: false, message: "Mã QR không hợp lệ!" });
    }
    if (!(await resetPaidTable(table.id))) {
      return res.status(409).json({
        success: false,
        message: "Bàn còn hóa đơn chưa thanh toán hoặc đã được làm mới!",
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Lấy phiên bàn hiện tại (hóa đơn chưa thanh toán + danh sách món) cho diner.html
router.get("/:id/session", async (req, res) => {
  const { id } = req.params;
  try {
    await ensureSnapshotColumn().catch(() => {});
    const [tableRows] = await pool.query(
      "SELECT * FROM tables WHERE id = ? OR UPPER(table_number) = UPPER(?) LIMIT 1",
      [id, id],
    );
    const table = tableRows[0];
    if (!table) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy bàn!" });
    }

    const [bills] = await pool.query(
      "SELECT * FROM bills_payments WHERE table_id = ? AND is_paid = FALSE ORDER BY merge_rank ASC, id ASC",
      [table.id],
    );

    const [orderRows] = await pool.query(
      `
      SELECT o.id, o.table_id, o.bill_id, o.menu_item_id,
             o.quantity, o.custom_notes, o.status,
             DATE_FORMAT(o.created_at, '%H:%i:%s') AS created_at,
             m.name, m.price
      FROM orders_order_items o
      JOIN menu_items m ON o.menu_item_id = m.id
      LEFT JOIN bills_payments b ON o.bill_id = b.id
      WHERE o.table_id = ?
        AND (b.id IS NULL OR b.is_paid = FALSE)
      ORDER BY o.id ASC
      `,
      [table.id],
    );

    const orders = orderRows.map((o) => ({
      ...o,
      price: Number(o.price || 0),
      quantity: Number(o.quantity || 1),
      dining_type: inferDiningType(o.custom_notes, o.dining_type),
    }));

    const enrichedBills = bills.map((b) => {
      const billOrders = orders.filter(
        (o) => Number(o.bill_id) === Number(b.id),
      );
      const calcSubtotal = billOrders.reduce(
        (sum, o) => sum + Number(o.price || 0) * Number(o.quantity || 1),
        0,
      );
      const subtotal =
        billOrders.length > 0 ? calcSubtotal : Number(b.subtotal || 0);
      const discount = Math.min(subtotal, Number(b.discount_amount || 0));
      const finalAmount = Math.max(0, subtotal - discount);
      return {
        ...b,
        subtotal,
        discount_amount: discount,
        final_amount: finalAmount,
        ...computeBillFlags(b, billOrders),
      };
    });

    res.json({
      success: true,
      table,
      bills: enrichedBills,
      orders,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Lấy chi tiết 1 bàn & kiểm tra token QR ngay khi mở trang (khôi phục diner.html khi F5)
router.get("/:id", async (req, res) => {
  const { id } = req.params;
  const token = req.query.token || req.headers["x-table-token"];

  try {
    await ensureSnapshotColumn().catch(() => {});
    const [tables] = await pool.query("SELECT * FROM tables WHERE id = ?", [
      id,
    ]);
    if (tables.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy bàn!" });
    }

    if (token && tables[0].qr_token !== token) {
      return res.status(403).json({
        success: false,
        invalid_token: true,
        message: "Mã QR bàn không hợp lệ hoặc đã bị làm mới!",
      });
    }

    const [bills] = await pool.query(
      "SELECT * FROM bills_payments WHERE table_id = ? AND is_paid = FALSE ORDER BY merge_rank ASC, id ASC",
      [id],
    );

    const [rawItems] = await pool.query(
      `
      SELECT o.id, o.bill_id, o.menu_item_id, o.quantity, o.custom_notes, o.status, m.name, m.price
      FROM orders_order_items o
      JOIN menu_items m ON o.menu_item_id = m.id
      JOIN bills_payments b ON o.bill_id = b.id
      WHERE b.table_id = ? AND b.is_paid = FALSE
      ORDER BY o.id ASC
      `,
      [id],
    );

    const items = rawItems.map((i) => ({
      ...i,
      price: Number(i.price || 0),
      quantity: Number(i.quantity || 1),
      dining_type: inferDiningType(i.custom_notes, i.dining_type),
    }));

    const billsWithFlags = bills.map((b) => ({
      ...b,
      ...computeBillFlags(
        b,
        items.filter((i) => Number(i.bill_id) === Number(b.id)),
      ),
    }));

    res.json({
      success: true,
      table: tables[0],
      bills: billsWithFlags,
      items,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 2. Xác thực mã QR bàn (UC01) - Chỉ xác nhận token hợp lệ, giữ bàn trống cho tới khi khách gọi món
router.post("/verify", async (req, res) => {
  const { table_id, qr_token } = req.body;
  try {
    const [rows] = await pool.query("SELECT * FROM tables WHERE id = ?", [
      table_id,
    ]);
    const table = rows[0];
    if (!table) {
      return res
        .status(404)
        .json({ success: false, message: "Bàn ăn không tồn tại!" });
    }
    if (table.qr_token !== qr_token) {
      return res.status(403).json({
        success: false,
        message: "Mã QR không hợp lệ hoặc đã hết hạn!",
      });
    }

    res.json({ success: true, data: table });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

function normalizeComparableNote(rawNote = "") {
  return String(rawNote || "")
    .replace(/^\[\s*(mang\s*v[eề]|t[aạ]i\s*ch[oỗ])\s*\]\s*/i, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function buildMergeItemKey(item, fallbackName = "") {
  const diningType = inferDiningType(item.custom_notes, item.dining_type);
  const normNote = normalizeComparableNote(item.custom_notes);
  const unitPrice = Number(item.price || 0);
  const itemKey =
    item.menu_item_id !== undefined &&
    item.menu_item_id !== null &&
    String(item.menu_item_id).trim() !== ""
      ? `menu:${Number(item.menu_item_id)}`
      : `name:${String(item.name || fallbackName || "")
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim()}`;
  return `${itemKey}||${diningType}||${normNote}||${unitPrice}`;
}

async function mergeDuplicateItemsInBill(conn, billId) {
  const [rows] = await conn.query(
    `
    SELECT o.*, m.name, m.price
    FROM orders_order_items o
    JOIN menu_items m ON o.menu_item_id = m.id
    WHERE o.bill_id = ?
    ORDER BY o.id ASC
    `,
    [billId],
  );

  const keptByKey = new Map();
  for (const row of rows) {
    const qty = Number(row.quantity || 1);
    const key = buildMergeItemKey(row);
    const existing = keptByKey.get(key);
    if (!existing) {
      keptByKey.set(key, { ...row, quantity: qty });
    } else {
      const nextQty = Number(existing.quantity || 0) + qty;
      existing.quantity = nextQty;
      await conn.query(
        "UPDATE orders_order_items SET quantity = ? WHERE id = ?",
        [nextQty, existing.id],
      );
      await conn.query("DELETE FROM orders_order_items WHERE id = ?", [row.id]);
    }
  }
}

async function recalculateBillTotals(conn, billId) {
  const [rows] = await conn.query(
    `
    SELECT o.quantity, m.price
    FROM orders_order_items o
    JOIN menu_items m ON o.menu_item_id = m.id
    WHERE o.bill_id = ?
    `,
    [billId],
  );
  const subtotal = rows.reduce(
    (sum, r) => sum + Number(r.price || 0) * Number(r.quantity || 1),
    0,
  );
  const [billRows] = await conn.query(
    "SELECT discount_amount FROM bills_payments WHERE id = ? LIMIT 1",
    [billId],
  );
  const discount = Math.min(
    subtotal,
    Number(billRows[0]?.discount_amount || 0),
  );
  const finalAmount = Math.max(0, subtotal - discount);

  await conn.query(
    "UPDATE bills_payments SET subtotal = ?, discount_amount = ?, final_amount = ? WHERE id = ?",
    [subtotal, discount, finalAmount, billId],
  );
  return { subtotal, discount_amount: discount, final_amount: finalAmount };
}

// 3. Gộp bàn: Chuyển toàn bộ món từ bàn nguồn sang bàn đích (UC10)
router.post("/merge", staffOnly("ADMIN", "CASHIER", "STAFF"), async (req, res) => {
  const { source_table_id, target_table_id, merge_mode = "COMBINE" } = req.body;
  if (
    !source_table_id ||
    !target_table_id ||
    String(source_table_id) === String(target_table_id)
  ) {
    return res
      .status(400)
      .json({ success: false, message: "Vui lòng chọn 2 bàn khác nhau!" });
  }

  const normalizedMode =
    String(merge_mode || "COMBINE").toUpperCase() === "SEPARATE"
      ? "SEPARATE"
      : "COMBINE";

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [srcBills] = await conn.query(
      "SELECT * FROM bills_payments WHERE table_id = ? AND (is_paid = FALSE OR is_paid = 0) ORDER BY merge_rank ASC, id ASC",
      [source_table_id],
    );
    if (srcBills.length === 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Bàn hiện tại chưa có hóa đơn để gộp!",
      });
    }

    if (normalizedMode === "SEPARATE") {
      const srcBillIds = srcBills.map((b) => b.id);

      // Bàn đích đã có hóa đơn: hd chuyển đến xếp sau, hd gốc bàn đích vẫn là gốc
      const [[tgtRank]] = await conn.query(
        "SELECT MAX(merge_rank) AS max_rank FROM bills_payments WHERE table_id = ? AND (is_paid = FALSE OR is_paid = 0)",
        [target_table_id],
      );
      if (tgtRank.max_rank !== null) {
        await conn.query(
          "UPDATE bills_payments SET merge_rank = merge_rank + ? WHERE id IN (?)",
          [Number(tgtRank.max_rank) + 1, srcBillIds],
        );
      }
      await conn.query(
        "UPDATE bills_payments SET table_id = ? WHERE id IN (?)",
        [target_table_id, srcBillIds],
      );
      await conn.query(
        "UPDATE orders_order_items SET table_id = ? WHERE bill_id IN (?)",
        [target_table_id, srcBillIds],
      );

      const [allTargetBills] = await conn.query(
        "SELECT id FROM bills_payments WHERE table_id = ? AND (is_paid = FALSE OR is_paid = 0) ORDER BY merge_rank ASC, id ASC",
        [target_table_id],
      );
      for (const b of allTargetBills) {
        await mergeDuplicateItemsInBill(conn, b.id);
        await recalculateBillTotals(conn, b.id);
      }
    } else {
      let [tgtBills] = await conn.query(
        "SELECT * FROM bills_payments WHERE table_id = ? AND (is_paid = FALSE OR is_paid = 0) ORDER BY merge_rank ASC, id ASC LIMIT 1",
        [target_table_id],
      );
      let tgtBillId;
      if (tgtBills.length > 0) {
        tgtBillId = tgtBills[0].id;
      } else {
        const createdBill = await insertBillWithDisplayNumber(conn, {
          tableId: target_table_id,
        });
        tgtBillId = createdBill.billId;
      }

      // Gộp: cộng snapshot của các HĐ đã báo thu tiền. Món của HĐ chưa báo nằm ngoài
      // snapshot nên HĐ sau gộp không tự Đỏ (Vàng/Xanh); gộp toàn HĐ Đỏ thì vẫn Đỏ.
      const mergedSnap = mergeSnapshots([
        ...srcBills,
        ...(tgtBills.length > 0 ? [tgtBills[0]] : []),
      ]);
      if (mergedSnap) {
        await conn.query(
          "UPDATE bills_payments SET payment_method = 'CASH', cash_request_snapshot = ? WHERE id = ?",
          [JSON.stringify(mergedSnap), tgtBillId],
        );
      }

      for (const srcBill of srcBills) {
        await conn.query(
          "UPDATE orders_order_items SET table_id = ?, bill_id = ? WHERE bill_id = ?",
          [target_table_id, tgtBillId, srcBill.id],
        );
        await conn.query("DELETE FROM bills_payments WHERE id = ?", [
          srcBill.id,
        ]);
      }

      await mergeDuplicateItemsInBill(conn, tgtBillId);
      await recalculateBillTotals(conn, tgtBillId);
    }

    await conn.query("UPDATE tables SET status = 'EMPTY' WHERE id = ?", [
      source_table_id,
    ]);
    await conn.query("UPDATE tables SET status = 'OCCUPIED' WHERE id = ?", [
      target_table_id,
    ]);

    await conn.commit();

    const io = getIO();
    io.to("pos_cashier").emit("table:updated", {
      action: "MERGE",
      source_table_id,
      target_table_id,
    });
    for (const table_id of [source_table_id, target_table_id]) {
      io.to(`table_${table_id}`).emit("table:updated", {
        action: "MERGE",
        table_id,
        source_table_id,
        target_table_id,
      });
    }
    io.to("kitchen_room").emit("kds:table_changed", {
      source_table_id,
      target_table_id,
    });

    res.json({ success: true, message: "Đã gộp bàn thành công!" });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

// 4. Tách món ra hóa đơn mới (Hỗ trợ tách theo từng ly/số lượng - UC10)
router.post("/split-bill", staffOnly("ADMIN", "CASHIER", "STAFF"), async (req, res) => {
  const { table_id, bill_id, split_items, order_item_ids } = req.body;

  let itemsToSplit = [];
  if (Array.isArray(split_items) && split_items.length > 0) {
    itemsToSplit = split_items
      .map((i) => ({ id: Number(i.id), quantity: Number(i.quantity) }))
      .filter((i) => i.id && i.quantity > 0);
  } else if (Array.isArray(order_item_ids) && order_item_ids.length > 0) {
    itemsToSplit = order_item_ids.map((id) => ({
      id: Number(id),
      quantity: null,
    }));
  }

  if (!table_id || itemsToSplit.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng chọn ít nhất 1 món/ly để tách hóa đơn!",
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const firstItemId = itemsToSplit[0].id;
    const [itemBillRows] = await conn.query(
      `
      SELECT b.*
      FROM orders_order_items o
      JOIN bills_payments b ON o.bill_id = b.id
      WHERE o.id = ? AND b.table_id = ? AND b.is_paid = FALSE
      LIMIT 1
      `,
      [firstItemId, table_id],
    );

    if (itemBillRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({
        success: false,
        message: "Không tìm thấy hóa đơn gốc hợp lệ!",
      });
    }

    const oldBill = itemBillRows[0];
    if (bill_id && Number(bill_id) !== Number(oldBill.id)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Vui lòng chỉ chọn các món thuộc cùng 1 hóa đơn để tách!",
      });
    }

    const [allOldItems] = await conn.query(
      `
      SELECT o.id, o.menu_item_id, o.quantity, o.custom_notes, o.status, m.price
      FROM orders_order_items o
      JOIN menu_items m ON o.menu_item_id = m.id
      WHERE o.bill_id = ?
      `,
      [oldBill.id],
    );

    const totalOldQty = allOldItems.reduce(
      (sum, i) => sum + Number(i.quantity),
      0,
    );
    const wasBilling = computeBillFlags(oldBill, allOldItems).is_billing;
    let totalSplitQty = 0;
    let splitAmount = 0;
    const validatedSplits = [];

    for (const reqItem of itemsToSplit) {
      const dbItem = allOldItems.find((i) => Number(i.id) === reqItem.id);
      if (!dbItem) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "Có món chọn tách không thuộc cùng hóa đơn gốc!",
        });
      }

      const qtyToMove =
        reqItem.quantity === null ? Number(dbItem.quantity) : reqItem.quantity;
      if (qtyToMove <= 0 || qtyToMove > Number(dbItem.quantity)) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: "Số lượng ly/món tách không hợp lệ!",
        });
      }

      totalSplitQty += qtyToMove;
      splitAmount += Number(dbItem.price) * qtyToMove;
      validatedSplits.push({ dbItem, qtyToMove });
    }

    if (totalSplitQty >= totalOldQty) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Hóa đơn #${oldBill.display_number || oldBill.id} phải giữ lại ít nhất 1 món/ly!`,
      });
    }

    const createdBill = await insertBillWithDisplayNumber(conn, {
      tableId: table_id,
      subtotal: splitAmount,
      finalAmount: splitAmount,
    });
    const newBillId = createdBill.billId;
    const newBillDisplayNumber = createdBill.displayNumber;

    // HĐ tách mới không kế thừa yêu cầu thu tiền. Chỉ giữ yêu cầu của HĐ gốc
    // nếu trước khi tách nó đang Đỏ; trạng thái khác phải báo thu lại.

    for (const { dbItem, qtyToMove } of validatedSplits) {
      if (qtyToMove === Number(dbItem.quantity)) {
        await conn.query(
          "UPDATE orders_order_items SET bill_id = ? WHERE id = ?",
          [newBillId, dbItem.id],
        );
      } else {
        await conn.query(
          "UPDATE orders_order_items SET quantity = quantity - ? WHERE id = ?",
          [qtyToMove, dbItem.id],
        );
        const [copy] = await conn.query(
          `
          INSERT INTO orders_order_items (table_id, bill_id, menu_item_id, quantity, custom_notes, status)
          VALUES (?, ?, ?, ?, ?, ?)
          `,
          [
            table_id,
            newBillId,
            dbItem.menu_item_id,
            qtyToMove,
            dbItem.custom_notes || "",
            dbItem.status,
          ],
        );
        await conn.query(
          `UPDATE orders_order_items n
           JOIN orders_order_items o ON o.id = ?
           SET n.cooking_started_at = o.cooking_started_at,
               n.cooking_batch = o.cooking_batch,
               n.cooked_at = o.cooked_at
           WHERE n.id = ?`,
          [dbItem.id, copy.insertId],
        );
      }
    }

    await conn.query(
      "UPDATE bills_payments SET subtotal = GREATEST(0, subtotal - ?), final_amount = GREATEST(0, final_amount - ?) WHERE id = ?",
      [splitAmount, splitAmount, oldBill.id],
    );
    if (!wasBilling) {
      await conn.query(
        "UPDATE bills_payments SET payment_method = NULL, cash_request_snapshot = NULL WHERE id = ?",
        [oldBill.id],
      );
    }

    await conn.commit();

    const io = getIO();
    io.to("pos_cashier").emit("table:updated", {
      action: "SPLIT_BILL",
      table_id,
      new_bill_id: newBillId,
      new_bill_display_number: newBillDisplayNumber,
    });
    io.to(`table_${table_id}`).emit("table:updated", {
      action: "SPLIT_BILL",
      table_id,
      new_bill_id: newBillId,
      new_bill_display_number: newBillDisplayNumber,
    });

    res.json({
      success: true,
      message: `Đã tách thành hóa đơn mới #${newBillDisplayNumber}!`,
      new_bill_id: newBillId,
      new_bill_display_number: newBillDisplayNumber,
      split_amount: splitAmount,
    });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

// 4b. Gộp nhiều hóa đơn (bao gồm hóa đơn gốc & các hóa đơn tách) trên cùng một bàn thành 1 hóa đơn (UC10)
router.post("/merge-bills", staffOnly("ADMIN", "CASHIER", "STAFF"), async (req, res) => {
  const { table_id, bill_ids } = req.body;
  const uniqueIds = Array.isArray(bill_ids)
    ? [
        ...new Set(
          bill_ids
            .map((id) => Number(id))
            .filter((id) => Number.isFinite(id) && id > 0),
        ),
      ]
    : [];

  if (!table_id || uniqueIds.length < 2) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng chọn ít nhất 2 hóa đơn trên cùng bàn để gộp!",
    });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [bills] = await conn.query(
      "SELECT * FROM bills_payments WHERE table_id = ? AND id IN (?) AND (is_paid = FALSE OR is_paid = 0) ORDER BY merge_rank ASC, id ASC",
      [table_id, uniqueIds],
    );

    if (bills.length !== uniqueIds.length) {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        message:
          "Có hóa đơn đã thanh toán hoặc không còn tồn tại, không thể chuyển món!",
      });
    }

    if (bills.length < 2) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Không tìm thấy đủ hóa đơn chưa thanh toán hợp lệ để gộp!",
      });
    }

    const primaryBillId = bills[0].id;
    const primaryBillDisplayNumber =
      bills[0].display_number || primaryBillId;
    const secondaryBillIds = bills.slice(1).map((b) => b.id);

    await conn.query(
      "UPDATE orders_order_items SET table_id = ?, bill_id = ? WHERE bill_id IN (?)",
      [table_id, primaryBillId, secondaryBillIds],
    );

    await conn.query("DELETE FROM bills_payments WHERE id IN (?)", [
      secondaryBillIds,
    ]);

    const mergedSnap = mergeSnapshots(bills);
    if (mergedSnap) {
      await conn.query(
        "UPDATE bills_payments SET payment_method = 'CASH', cash_request_snapshot = ? WHERE id = ?",
        [JSON.stringify(mergedSnap), primaryBillId],
      );
    }

    await mergeDuplicateItemsInBill(conn, primaryBillId);
    await recalculateBillTotals(conn, primaryBillId);

    await conn.commit();

    const io = getIO();
    io.to("pos_cashier").emit("table:updated", {
      action: "MERGE_BILLS",
      table_id,
      primary_bill_id: primaryBillId,
      primary_bill_display_number: primaryBillDisplayNumber,
    });
    io.to(`table_${table_id}`).emit("table:updated", {
      action: "MERGE_BILLS",
      primary_bill_id: primaryBillId,
      primary_bill_display_number: primaryBillDisplayNumber,
    });

    res.json({
      success: true,
      message: `Đã gộp các hóa đơn đã chọn về Hóa đơn #${primaryBillDisplayNumber}!`,
      primary_bill_id: primaryBillId,
      primary_bill_display_number: primaryBillDisplayNumber,
    });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

// 5. Chuyển bàn Chuyển toàn bộ hóa đơn chưa thanh toán & món sang bàn đích đang trống (UC10)
router.post("/transfer", staffOnly("ADMIN", "CASHIER", "STAFF"), async (req, res) => {
  const { source_table_id, target_table_id } = req.body;
  if (
    !source_table_id ||
    !target_table_id ||
    String(source_table_id) === String(target_table_id)
  ) {
    return res
      .status(400)
      .json({ success: false, message: "Vui lòng chọn 2 bàn khác nhau!" });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [srcBills] = await conn.query(
      "SELECT id FROM bills_payments WHERE table_id = ? AND is_paid = FALSE ORDER BY merge_rank ASC, id ASC",
      [source_table_id],
    );
    if (srcBills.length === 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Bàn hiện tại chưa có hóa đơn để chuyển!",
      });
    }

    const [tgtRows] = await conn.query(
      "SELECT status FROM tables WHERE id = ?",
      [target_table_id],
    );
    if (!tgtRows[0]) {
      await conn.rollback();
      return res
        .status(404)
        .json({ success: false, message: "Bàn chuyển đến không tồn tại!" });
    }
    if (tgtRows[0].status !== "EMPTY") {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: "Bàn chuyển đến phải đang trống (EMPTY)!",
      });
    }

    const billIds = srcBills.map((b) => b.id);

    await conn.query("UPDATE bills_payments SET table_id = ? WHERE id IN (?)", [
      target_table_id,
      billIds,
    ]);
    await conn.query(
      "UPDATE orders_order_items SET table_id = ? WHERE bill_id IN (?)",
      [target_table_id, billIds],
    );
    await conn.query("UPDATE tables SET status = 'EMPTY' WHERE id = ?", [
      source_table_id,
    ]);
    await conn.query("UPDATE tables SET status = 'OCCUPIED' WHERE id = ?", [
      target_table_id,
    ]);

    await conn.commit();

    const io = getIO();
    io.to("pos_cashier").emit("table:updated", {
      action: "TRANSFER",
      source_table_id,
      target_table_id,
    });
    for (const table_id of [source_table_id, target_table_id]) {
      io.to(`table_${table_id}`).emit("table:updated", {
        action: "TRANSFER",
        table_id,
        source_table_id,
        target_table_id,
      });
    }
    io.to("kitchen_room").emit("kds:table_changed", {
      action: "TRANSFER",
      source_table_id,
      target_table_id,
    });

    res.json({ success: true, message: "Đã chuyển bàn thành công!" });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
});

// Helper sinh mã Token bảo mật cho từng bàn
function generateSecureTableToken(tableId) {
  const rand = crypto.randomBytes(6).toString("hex").toUpperCase();
  return `QR_${tableId.toUpperCase()}_${rand}`;
}

// 6. Thêm bàn ăn mới theo khu vực & Tự động sinh mã QR Token (UC15 / REQ-07)
router.post("/", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  const rawName = req.body.table_number || req.body.table_name || "";
  const { id, zone, status = "EMPTY" } = req.body;
  if (!rawName.trim() || !zone || !zone.trim()) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng nhập số hiệu bàn và khu vực!",
    });
  }

  const tableNumber = rawName.trim();

  try {
    const [existing] = await pool.query(
      "SELECT id FROM tables WHERE LOWER(TRIM(table_number)) = LOWER(?)",
      [tableNumber],
    );
    if (existing.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Tên "${tableNumber}" đã tồn tại trong sơ đồ! Vui lòng đặt tên khác.`,
      });
    }

    const tableId =
      (id && id.trim()) ||
      `tb-${Date.now().toString().slice(-4)}-${crypto.randomBytes(2).toString("hex")}`;
    const qrToken = generateSecureTableToken(tableId);

    await pool.query(
      "INSERT INTO tables (id, table_number, zone, status, qr_token) VALUES (?, ?, ?, ?, ?)",
      [tableId, tableNumber, zone.trim(), status, qrToken],
    );

    getIO()
      .to("pos_cashier")
      .emit("table:updated", { action: "CREATE", table_id: tableId });
    res.json({
      success: true,
      message: `Đã thêm ${tableNumber} (${zone.trim()}) và sinh mã QR!`,
      table: {
        id: tableId,
        table_number: tableNumber,
        zone: zone.trim(),
        status,
        qr_token: qrToken,
      },
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      message: "Mã bàn hoặc số hiệu bàn đã tồn tại!",
    });
  }
});

// 7. Cập nhật thông tin bàn & trạng thái (UC15)
router.put("/:id", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  const rawName = req.body.table_number || req.body.table_name || "";
  const { zone, status } = req.body;
  const tableNumber = rawName.trim();

  if (!tableNumber || !zone || !zone.trim()) {
    return res.status(400).json({
      success: false,
      message: "Vui lòng nhập đầy đủ số hiệu bàn và khu vực!",
    });
  }

  try {
    const [existing] = await pool.query(
      "SELECT id FROM tables WHERE LOWER(TRIM(table_number)) = LOWER(?) AND id != ?",
      [tableNumber, req.params.id],
    );
    if (existing.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Tên "${tableNumber}" đã tồn tại ở bàn khác!`,
      });
    }

    await pool.query(
      "UPDATE tables SET table_number = ?, zone = ?, status = ? WHERE id = ?",
      [tableNumber, zone.trim(), status, req.params.id],
    );
    getIO()
      .to("pos_cashier")
      .emit("table:updated", { action: "UPDATE", table_id: req.params.id });
    res.json({ success: true, message: "Đã cập nhật thông tin bàn!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 8. Xóa bàn ăn — Giữ tối thiểu 30 bàn tiêu chuẩn của quán (UC15)
router.delete("/:id", verifyJWT, authorizeRoles("ADMIN"), async (req, res) => {
  try {
    const [[{ total }]] = await pool.query(
      "SELECT COUNT(*) AS total FROM tables",
    );
    if (total <= 30) {
      return res.status(400).json({
        success: false,
        message:
          "Quán cần duy trì tối thiểu 30 bàn tiêu chuẩn, không thể xóa thêm!",
      });
    }

    const [rows] = await pool.query("SELECT status FROM tables WHERE id = ?", [
      req.params.id,
    ]);
    if (rows.length === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy bàn!" });
    }
    if (rows[0].status !== "EMPTY") {
      return res.status(400).json({
        success: false,
        message: "Không thể xóa bàn đang có khách phục vụ hoặc chờ tính tiền!",
      });
    }

    await pool.query("DELETE FROM tables WHERE id = ?", [req.params.id]);
    getIO()
      .to("pos_cashier")
      .emit("table:updated", { action: "DELETE", table_id: req.params.id });
    res.json({ success: true, message: "Đã xóa bàn thành công!" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// 9. Làm mới Table Token bảo mật cho bàn (Hỗ trợ cả 2 đường dẫn refresh-token & regenerate-qr)
async function handleRefreshToken(req, res) {
  const { id } = req.params;
  const newToken = generateSecureTableToken(id);
  try {
    const [result] = await pool.query(
      "UPDATE tables SET qr_token = ? WHERE id = ?",
      [newToken, id],
    );
    if (result.affectedRows === 0) {
      return res
        .status(404)
        .json({ success: false, message: "Không tìm thấy bàn!" });
    }
    res.json({
      success: true,
      message: "Đã cấp mới Table Token bảo mật!",
      qr_token: newToken,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
}

router.post(
  "/:id/refresh-token",
  verifyJWT,
  authorizeRoles("ADMIN"),
  handleRefreshToken,
);
router.post(
  "/:id/regenerate-qr",
  verifyJWT,
  authorizeRoles("ADMIN"),
  handleRefreshToken,
);

module.exports = router;
