const mysql = require("mysql2/promise");

const useSsl =
  String(process.env.DB_SSL || "").toLowerCase() === "true" ||
  process.env.NODE_ENV === "production";

const pool = mysql.createPool({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "schema",
  ...(useSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  waitForConnections: true,
  connectionLimit: 5,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
});

pool
  .query("SELECT 1")
  .then(() => {
    console.log(
      `✅ Đã kết nối MySQL [${process.env.DB_NAME || "schema"}] tại ${process.env.DB_HOST || "127.0.0.1"}:${process.env.DB_PORT || 3306}`,
    );
  })
  .catch((err) => {
    console.error("❌ Lỗi kết nối MySQL:", err?.message || err);
  });

module.exports = pool;
