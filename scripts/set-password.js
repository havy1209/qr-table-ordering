// Đặt/đổi mật khẩu cho tài khoản đã có: node scripts/set-password.js admin MatKhauMoi
require("dotenv").config();
const bcrypt = require("bcryptjs");
const pool = require("../src/config/database");

(async () => {
  const [username, password] = process.argv.slice(2);
  if (!username || !password) throw new Error("Cách dùng: node scripts/set-password.js <tài khoản> <mật khẩu>");
  const hash = await bcrypt.hash(password, 10);
  const [r] = await pool.query("UPDATE users SET password_hash = ? WHERE username = ?", [hash, username]);
  console.log(r.affectedRows ? "Đã đổi mật khẩu" : "Không tìm thấy tài khoản");
})()
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(() => pool.end());
