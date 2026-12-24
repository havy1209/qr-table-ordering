const { Server } = require("socket.io");
const pool = require("./database");

// Bảng lưu live chat để POS vào sau vẫn xem được
async function ensureChatTable() {
  try {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS chat_messages (
         id BIGINT AUTO_INCREMENT PRIMARY KEY,
         msg_id VARCHAR(64) NOT NULL UNIQUE,
         table_id VARCHAR(32) NOT NULL,
         table_number VARCHAR(50),
         sender VARCHAR(20) NOT NULL,
         message TEXT NOT NULL,
         sent_time VARCHAR(10),
         created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
       ) DEFAULT CHARSET=utf8mb4`,
    );
  } catch (err) {
    console.warn("Không tạo được bảng chat_messages:", err.message);
  }
}

// Tự thêm cột mới nếu DB chưa có (mã 1060 = cột đã tồn tại)
async function ensureSchema() {
  for (const sql of [
    "ALTER TABLE orders_order_items ADD COLUMN cooking_started_at BIGINT NULL",
    "ALTER TABLE orders_order_items ADD COLUMN cooking_batch VARCHAR(80) NULL",
    "ALTER TABLE orders_order_items ADD COLUMN cooked_at BIGINT NULL",
    "ALTER TABLE tables ADD COLUMN paid_hold_at DATETIME NULL",
  ]) {
    try {
      await pool.query(sql);
    } catch (err) {
      if (err.errno !== 1060) console.warn("Không thêm được cột:", err.message);
    }
  }
}

// Bàn đã trả hết bill: chờ bao lâu sau khi khách rời trang thì trả về Trống
const HOLD_CLOSE_MS = 15 * 1000; // đóng tab (F5 kịp kết nối lại)
const HOLD_LOST_MS = 4 * 60 * 1000; // mất mạng: 1 phút chờ sẵn + 4 phút = 5 phút
const holdTimers = new Map();

function cancelHoldReset(tableId) {
  clearTimeout(holdTimers.get(tableId));
  holdTimers.delete(tableId);
}

function scheduleHoldReset(tableId, delay) {
  cancelHoldReset(tableId);
  const timer = setTimeout(() => {
    holdTimers.delete(tableId);
    if ([...dinerSockets.values()].some((d) => d.tableId === tableId)) return;
    resetPaidTable(tableId).catch((err) =>
      console.error("Lỗi trả bàn:", err.message),
    );
  }, delay);
  timer.unref();
  holdTimers.set(tableId, timer);
}

// Chỉ reset khi DB xác nhận: bàn đang giữ sau thanh toán và không còn bill chưa trả
async function resetPaidTable(tableId) {
  const [result] = await pool.query(
    `UPDATE tables SET status = 'EMPTY', paid_hold_at = NULL
     WHERE id = ? AND paid_hold_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM bills_payments b
                       WHERE b.table_id = ? AND b.is_paid = FALSE)`,
    [tableId, tableId],
  );
  if (!result.affectedRows) return false;
  cancelHoldReset(String(tableId));
  chatTables.delete(String(tableId));
  try {
    await pool.query("DELETE FROM chat_messages WHERE table_id = ?", [
      String(tableId),
    ]);
  } catch (e) {
    console.error("Lỗi xóa chat:", e.message);
  }
  const data = { action: "SESSION_RESET", table_id: tableId, status: "EMPTY" };
  io.to("pos_cashier")
    .to("admin_room")
    .to(`table_${tableId}`)
    .emit("table:updated", data);
  return true;
}

let io = null;

// Bàn mới chỉ chat, chưa gọi món: table_id -> id tin nhắn đầu tiên của lượt khách
const chatTables = new Map();
// Trang diner đang mở: socket id -> { tableId }
const dinerSockets = new Map();
// Mất kết nối quá thời gian này thì coi như khách đã rời bàn
const DISCONNECT_GRACE_MS = 60 * 1000;

async function hasUnpaidBill(tableId) {
  const [rows] = await pool.query(
    "SELECT id FROM bills_payments WHERE table_id = ? AND is_paid = FALSE LIMIT 1",
    [tableId],
  );
  return rows.length > 0;
}

function emitTableChanged(data) {
  io.to("pos_cashier").to("admin_room").emit("table:updated", data);
}

// Bắt đầu đếm; đã đếm rồi thì giữ mốc cũ
function startLeaveTimer(socketId) {
  const diner = dinerSockets.get(socketId);
  if (!diner || diner.timer) return;
  diner.timer = setTimeout(() => {
    leaveDiner(socketId).catch((err) =>
      console.error("Lỗi trả bàn:", err.message),
    );
  }, DISCONNECT_GRACE_MS);
  diner.timer.unref();
}

// Khách thoát / F5: trả bàn về trống nếu chưa gọi món và không còn ai mở trang
async function leaveDiner(socketId, closedTab = false) {
  const diner = dinerSockets.get(socketId);
  if (!diner) return;
  clearTimeout(diner.timer);
  dinerSockets.delete(socketId);

  const { tableId } = diner;
  const stillHere = () =>
    [...dinerSockets.values()].some((d) => d.tableId === tableId);
  if (stillHere()) return;
  scheduleHoldReset(tableId, closedTab ? HOLD_CLOSE_MS : HOLD_LOST_MS);
  if (!chatTables.has(tableId)) return;

  const ordered = await hasUnpaidBill(tableId);
  if (!chatTables.has(tableId) || stillHere()) return;
  const firstSeq = chatTables.get(tableId);
  chatTables.delete(tableId);
  if (ordered) return;

  if (firstSeq) {
    await pool.query(
      "DELETE FROM chat_messages WHERE table_id = ? AND id >= ?",
      [tableId, firstSeq],
    );
  }
  emitTableChanged({
    action: "CHAT_RESET",
    table_id: tableId,
    from_seq: firstSeq,
  });
}

// Dùng cho API sơ đồ bàn: bàn đã có hóa đơn thì trạng thái do hóa đơn quyết định
function isChatActive(tableId, hasBills) {
  if (hasBills) chatTables.delete(String(tableId));
  return chatTables.has(String(tableId));
}

function initSocket(server) {
  ensureChatTable();
  ensureSchema();
  io = new Server(server, {
    cors: {
      origin: "*",
      methods: ["GET", "POST", "PATCH"],
    },
  });

  io.on("connection", (socket) => {
    // Client tham gia phòng (kitchen_room hoặc table_tb-01)
    socket.on("join:room", (roomName) => {
      socket.join(roomName);
      console.log(`[Socket] Client ${socket.id} joined room: ${roomName}`);
    });

    // Bếp cập nhật trạng thái món -> lưu vào MySQL & sync ngược lại khách (UC07 -> UC03)
    socket.on(
      "kds:update_status",
      async ({ order_id, table_id, status, cooking_batch, token }) => {
        try {
          const { verifySession } = require("../middlewares/auth.middleware");
          const user = await verifySession(token);
          if (!["ADMIN", "KITCHEN", "STAFF"].includes(String(user.role).toUpperCase())) return;

          // 1. Cập nhật trạng thái món trong MySQL
          await pool.query(
            "UPDATE orders_order_items SET status = ? WHERE id = ?",
            [status, order_id],
          );

          // Mốc thời gian nấu lấy theo giờ server
          if (status === "COOKING") {
            await pool.query(
              `UPDATE orders_order_items
             SET cooking_started_at = COALESCE(cooking_started_at, ?),
                 cooking_batch = COALESCE(cooking_batch, ?)
             WHERE id = ?`,
              [Date.now(), cooking_batch || null, order_id],
            );
          } else if (status === "READY") {
            await pool.query(
              "UPDATE orders_order_items SET cooked_at = ? WHERE id = ?",
              [Date.now(), order_id],
            );
          }
          // Đồng bộ các màn hình bếp khác
          socket.to("kitchen_room").emit("kds:table_changed", { table_id });

          // 2. Lấy tên món ăn để gửi thông báo hiển thị trên màn hình khách
          const [rows] = await pool.query(
            `SELECT m.name FROM orders_order_items o 
                     JOIN menu_items m ON o.menu_item_id = m.id 
                     WHERE o.id = ?`,
            [order_id],
          );

          const itemName = rows.length > 0 ? rows[0].name : "Món ăn";
          console.log(
            `[Socket] Order ${order_id} (${itemName}) changed to ${status}`,
          );

          // 3. Bắn thông báo real-time về đúng bàn của khách & Admin
          io.to(`table_${table_id}`).emit("order:status_updated", {
            order_id,
            name: itemName,
            status,
          });
          io.to("admin_room").emit("order:status_updated", {
            order_id,
            table_id,
            name: itemName,
            status,
          });
        } catch (err) {
          console.error("❌ Lỗi cập nhật trạng thái KDS:", err.message);
        }
      },
    );

    // Trang diner báo đang mở bàn nào (không đổi trạng thái bàn)
    socket.on("diner:join", (data) => {
      if (!data?.table_id) return;
      clearTimeout(dinerSockets.get(socket.id)?.timer);
      cancelHoldReset(String(data.table_id));
      dinerSockets.set(socket.id, { tableId: String(data.table_id) });
    });

    socket.on("disconnect", () => {
      // Tắt ngang / mất mạng: chờ khách kết nối lại
      startLeaveTimer(socket.id);
    });

    // Khách gửi yêu cầu phục vụ / Live Chat tới Thu ngân (UC05 -> UC09)
    socket.on(
      "chat:send_message",
      async ({ msg_id, table_id, table_number, sender, message }) => {
        const payload = {
          msg_id:
            msg_id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          table_id,
          table_number: table_number || table_id,
          sender, // 'CUSTOMER' hoặc 'STAFF'
          message,
          time: new Date().toLocaleTimeString("vi-VN", {
            timeZone: "Asia/Ho_Chi_Minh",
            hour: "2-digit",
            minute: "2-digit",
          }),
        };

        // Lưu trước khi phát; nếu lưu lỗi thì tin vẫn được gửi như cũ
        try {
          const [result] = await pool.query(
            `INSERT IGNORE INTO chat_messages
               (msg_id, table_id, table_number, sender, message, sent_time)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              payload.msg_id,
              String(table_id),
              String(payload.table_number),
              sender,
              String(message),
              payload.time,
            ],
          );
          payload.seq = result.insertId;
        } catch (err) {
          console.error("Lỗi lưu chat:", err.message);
        }

        // Khách chat ở bàn chưa có hóa đơn -> bàn "đang phục vụ"
        if (sender === "CUSTOMER" && table_id) {
          try {
            const key = String(table_id);
            if (!(await hasUnpaidBill(key)) && !chatTables.has(key)) {
              chatTables.set(key, payload.seq || 0);
              emitTableChanged({ action: "CHAT_ACTIVE", table_id: key });
            }
          } catch (err) {
            console.error("Lỗi cập nhật bàn đang chat:", err.message);
          }
        }

        // Gửi gộp trong 1 lệnh emit duy nhất để Socket.IO tự loại trùng room
        io.to("pos_cashier")
          .to(`table_${table_id}`)
          .emit("chat:receive_message", payload);
      },
    );

    // POS tải lại tin nhắn cũ (chỉ nhân viên đã đăng nhập)
    socket.on("chat:history", async (data, reply) => {
      if (typeof reply !== "function") return;
      try {
        const { verifySession } = require("../middlewares/auth.middleware");
        const user = await verifySession(data?.token);
        const role = String(user.role || "").toUpperCase();
        if (!["ADMIN", "STAFF", "CASHIER"].includes(role)) {
          return reply({ success: false });
        }
        // Chỉ lấy tin trong 12 giờ gần nhất
        const [rows] = await pool.query(
          `SELECT id AS seq, msg_id, table_id, table_number, sender, message,
                  sent_time AS time
           FROM chat_messages
           WHERE created_at >= NOW() - INTERVAL 12 HOUR
           ORDER BY id ASC`,
        );
        reply({ success: true, messages: rows });
      } catch (err) {
        console.error("Lỗi tải lịch sử chat:", err.message);
        reply({ success: false });
      }
    });
  });

  return io;
}

function getIO() {
  if (!io) {
    throw new Error("Socket.io chưa được khởi tạo!");
  }
  return io;
}

module.exports = {
  initSocket,
  getIO,
  leaveDiner,
  isChatActive,
  resetPaidTable,
};
