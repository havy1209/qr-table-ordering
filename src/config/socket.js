const { Server } = require("socket.io");
const pool = require("./database");

let io = null;

function initSocket(server) {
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
    socket.on("kds:update_status", async ({ order_id, table_id, status }) => {
      try {
        // 1. Cập nhật trạng thái món trong MySQL
        await pool.query(
          "UPDATE orders_order_items SET status = ? WHERE id = ?",
          [status, order_id],
        );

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
    });

    socket.on("disconnect", () => {
      // disconnected
    });

    // Khách gửi yêu cầu phục vụ / Live Chat tới Thu ngân (UC05 -> UC09)
    socket.on(
      "chat:send_message",
      ({ msg_id, table_id, table_number, sender, message }) => {
        const payload = {
          msg_id:
            msg_id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          table_id,
          table_number: table_number || table_id,
          sender, // 'CUSTOMER' hoặc 'STAFF'
          message,
          time: new Date().toLocaleTimeString("vi-VN", {
            hour: "2-digit",
            minute: "2-digit",
          }),
        };

        // Gửi gộp trong 1 lệnh emit duy nhất để Socket.IO tự loại trùng room
        io.to("pos_cashier")
          .to(`table_${table_id}`)
          .emit("chat:receive_message", payload);
      },
    );
  });

  return io;
}

function getIO() {
  if (!io) {
    throw new Error("Socket.io chưa được khởi tạo!");
  }
  return io;
}

module.exports = { initSocket, getIO };
