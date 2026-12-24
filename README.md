# QR Table Ordering System (VRes)

Hệ thống gọi món tại bàn bằng mã QR: khách tự đặt món trên điện thoại, bếp nhận món theo thời gian thực, thu ngân tính tiền và admin quản lý quán.

**Công nghệ:** Node.js, Express, Socket.io, MySQL (mysql2), JWT, bcryptjs, Nodemailer, Cloudinary, VietQR. Giao diện là HTML/CSS/JS thuần trong `public/`.

## 1. Các phân hệ

| Đường dẫn | Phân hệ | Đăng nhập |
|---|---|---|
| `/` | Trang chọn phân hệ, hiển thị trạng thái server | Không |
| `/diner.html/b/T01` | Khách gọi món tại bàn | Không |
| `/kds.html` | Màn hình Bếp & Bar | ADMIN, KITCHEN |
| `/pos.html` | POS phục vụ | Nhân viên |
| `/cashier.html` | Thu ngân | ADMIN, CASHIER |
| `/admin.html` | Quản trị | ADMIN |
| `/qr.html` | Tạo và in mã QR bàn | Không |
| `/report.html` | Báo cáo doanh thu (mở từ Admin hoặc Thu ngân) | ADMIN, CASHIER |

## 2. Chức năng

### Khách hàng
- Quét QR vào đúng bàn, hoặc chọn bàn từ sơ đồ.
- Xem thực đơn theo danh mục, tìm món, xem số đã bán và món bán chạy.
- Giỏ hàng, ghi chú từng món, chọn **Tại chỗ** hoặc **Mang về**.
- Theo dõi trạng thái món theo thời gian thực.
- Hủy hoặc giảm số lượng món khi bếp chưa nhận nấu.
- Chat và gọi nhân viên.
- Áp mã giảm giá, báo trả tiền mặt hoặc tạo mã VietQR.
- Xem, in hóa đơn, nhận E-Receipt qua email.
- Đánh giá bữa ăn và từng món.

### Bếp & Bar (KDS)
- Nhận món mới ngay, có âm báo.
- Chuyển trạng thái **Chờ → Đang nấu → Sẵn sàng**, đồng hồ đếm thời gian và cảnh báo trễ.
- Báo hết hàng hoặc mở bán lại món.

### POS phục vụ
- Sơ đồ bàn theo trạng thái.
- Chuyển bàn (bàn đích phải trống), gộp bàn (gộp chung hoặc giữ hóa đơn riêng).
- Tách hóa đơn theo món/số lượng, gộp nhiều hóa đơn cùng bàn.
- Chat trực tiếp với khách, xem lại tin nhắn trong 12 giờ.

### Thu ngân
- Thu tiền mặt, xác nhận chuyển khoản VietQR.
- Áp/gỡ voucher, in hóa đơn.
- Lịch sử E-Receipt và gửi lại email.

### Admin
- Dashboard: tình trạng bàn, món đang chế biến, doanh thu hôm nay, top 5 món.
- Món ăn: thêm, sửa, tải ảnh, gắn nhãn (Mới, Gợi ý, Chay), lưu trữ và khôi phục.
- Danh mục: thêm, sửa, xóa, sắp xếp thứ tự.
- Bàn: thêm, sửa, xóa, đổi mã QR.
- Nhân sự: tạo, sửa, khóa, đổi mật khẩu, phân quyền.
- Voucher: tạo, sửa, bật/tắt, giới hạn lượt dùng.
- Đánh giá: xem, phản hồi, xóa.

### Báo cáo doanh thu
Lọc theo ngày, ca và phương thức thanh toán. Ca sáng 06–14h, chiều 14–22h, tối 22–06h. Ngày làm việc tính từ 06h đến trước 06h hôm sau.

## 3. Luồng hoạt động

```mermaid
flowchart LR
  A[Khách quét QR] --> B[Gọi món: PENDING]
  B --> C[Bếp nấu: COOKING]
  C --> D[Xong: READY]
  D --> E{Thanh toán}
  E -->|Tiền mặt| F[Khách báo thu tiền] --> G[Thu ngân xác nhận]
  E -->|VietQR| H[Quét mã] --> I[Webhook hoặc thu ngân xác nhận]
  G --> J[Đóng hóa đơn, trả bàn]
  I --> J
```

**Quy tắc cần biết**
- Chỉ thanh toán được khi mọi món trong hóa đơn đã xong.
- Thu tiền mặt yêu cầu khách đã bấm báo thu tiền. Nếu sau đó gọi thêm món thì phải báo lại.
- Trạng thái bàn: `EMPTY` (trống), `OCCUPIED` (đang phục vụ), `BILLING` (chờ tính tiền).
- Trả hết hóa đơn, bàn được giữ đến khi khách làm mới hoặc rời trang.
- Món đã có người đặt khi xóa sẽ chuyển vào Lưu trữ.

## 4. Cài đặt

**Yêu cầu:** Node.js 18 trở lên, MySQL 8 hoặc MariaDB.

```bash
- Số hóa đơn khách nhìn thấy được cấp riêng theo thứ tự; ID nội bộ vẫn dùng để liên kết dữ liệu và có thể không liên tục.
npm install
```

### Tạo database
```bash
mysql -u root -p -e "CREATE DATABASE qr_ordering CHARACTER SET utf8mb4"
mysql -u root -p --default-character-set=utf8mb4 qr_ordering -e "source schema.sql"
mysql -u root -p --default-character-set=utf8mb4 qr_ordering -e "source database-upgrade.sql"
```
- Đặt `database-upgrade.sql` cạnh `schema.sql`. Chỉ chạy **một lần** trên database mới.
- Giữ `--default-character-set=utf8mb4` để tiếng Việt không bị lỗi font.
- Một số cột và bảng khác (chat, đánh giá, thời gian nấu...) server tự tạo khi chạy.

### File `.env` (đặt ở thư mục gốc)
```env
PORT=3000

DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=root
DB_PASSWORD=
DB_NAME=qr_ordering
DB_SSL=false

JWT_SECRET=doi_thanh_chuoi_ngau_nhien_dai

# VietQR: phải điền tài khoản thật, nếu không sẽ dùng số mẫu
VIETQR_BANK_ID=MB
VIETQR_ACCOUNT_NO=
VIETQR_WEBHOOK_SECRET=doi_chuoi_nay

# true: cho phép khách bấm giả lập "đã chuyển khoản" (chỉ dùng khi demo)
DEMO_MODE=false

# Email E-Receipt (bỏ trống thì chỉ ghi log, không gửi)
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=

# Upload ảnh món
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=
```
`NODE_ENV=production` sẽ tự bật SSL cho kết nối database.

### Chạy
```bash
npm start       # chạy thường
npm run dev     # tự khởi động lại khi sửa code
```
Mở `http://localhost:3000`. Kiểm tra kết nối database tại `/api/health`.

### Tài khoản demo
| Tài khoản | Mật khẩu | Vai trò |
|---|---|---|
| `admin` | `123456` | ADMIN |
| `thungan01` | `123456` | CASHIER |
| `bep01` | `123456` | KITCHEN |

Đổi mật khẩu từ dòng lệnh: `node scripts/set-password.js admin MatKhauMoi`. Nếu database cũ từng đăng nhập bằng cửa hậu, hãy chạy lệnh này cho từng tài khoản.

## 5. Demo nhanh
1. Mở `/kds.html` (đăng nhập `bep01`) và `/cashier.html` (`thungan01`).
2. Mở `/diner.html/b/T01`, chọn món và gửi đơn.
3. Ở KDS, chuyển món sang Đang nấu rồi Sẵn sàng.
4. Ở trang khách, áp mã `GIAM10` (giảm 10%, tối đa 20.000đ, đơn từ 50.000đ, hết hạn 31/12/2026) rồi báo trả tiền mặt.
5. Ở Thu ngân, xác nhận thu tiền.
6. Vào `/report.html` xem doanh thu.

Để quét QR bằng điện thoại, mở `/qr.html` qua địa chỉ IP trong mạng LAN (vd `http://192.168.1.10:3000/qr.html`), không dùng `localhost`. Ảnh QR có thể cần Internet.

## 6. API chính

| Nhóm | Endpoint |
|---|---|
| Đăng nhập | `POST /api/admin/login`, `GET /api/admin/me` |
| Quản trị | `/api/admin/dashboard`, `/users`, `/staff`, `/vouchers`, `/reviews` (dưới `/api/admin`) |
| Thực đơn | `GET/POST /api/menu`, `PUT/DELETE /api/menu/:id`, `PATCH /api/menu/:id/availability`, `/api/menu/categories`, `/api/menu/archived`, `POST /api/menu/upload-image` |
| Bàn | `GET/POST /api/table`, `GET /api/table/:id/session`, `POST /api/table/transfer`, `/merge`, `/split-bill`, `/merge-bills`, `/:id/regenerate-qr` |
| Đơn món | `POST /api/orders/submit`, `GET /api/orders/active`, `POST /api/orders/cancel-item`, `/kitchen-cancel` |
| Thanh toán | `POST /api/payment/apply-voucher`, `/request-cash`, `/vietqr`, `/counter-checkout`, `/force-confirm`, `/vietqr-webhook`; `GET /api/payment/ereceipt/history`, `/ereceipt/:billId` |
| Báo cáo | `GET /api/reports/revenue?from=&to=&shift=&payment_method=` |

API cần đăng nhập dùng header `Authorization: Bearer <token>` (token hết hạn sau 12 giờ).

**Socket.io:** client gửi `join:room`, `diner:join`, `kds:update_status`, `chat:send_message`, `chat:history`. Server phát `kds:new_order`, `order:status_updated`, `table:updated`, `payment:success`, `payment:cash_requested`, `menu:updated`, `chat:receive_message`.

## 7. Cấu trúc thư mục
```
├── server.js              # Khởi tạo server, gắn route, trang chủ
├── schema.sql             # Bảng gốc và dữ liệu mẫu
├── database-upgrade.sql   # Cột/bảng bổ sung và tài khoản demo
├── public/                # Giao diện web, ảnh trong uploads/
└── src/
    ├── config/            # database, socket, cloudinary
    ├── middlewares/       # JWT, phân quyền, kiểm tra đơn
    └── modules/           # admin, menu, table, order, payment, report
```

## 8. Phân quyền và giới hạn

| Thao tác | Yêu cầu |
|---|---|
| Chuyển, gộp, tách bàn | ADMIN, CASHIER |
| Xác nhận đã nhận tiền | ADMIN, CASHIER (trừ khi `DEMO_MODE=true`) |
| Báo cáo doanh thu | ADMIN, CASHIER |
| Cập nhật món, báo hết món | ADMIN, KITCHEN |
| Webhook VietQR | Chữ ký HMAC bắt buộc và đủ số tiền |

Đổi mật khẩu hoặc khóa tài khoản sẽ đăng xuất mọi trang đang dùng tài khoản đó trong vài giây.

Khi `NODE_ENV=production`, server không khởi động nếu thiếu `JWT_SECRET`.

**Còn cần làm trước khi vận hành thật**
- `GET /api/table` công khai và trả về `qr_token` của mọi bàn.
- Gọi món, báo thu tiền chưa bắt buộc token bàn.
- Phòng Socket.io và gửi chat chưa xác thực.
- Webhook chưa theo định dạng của một cổng thanh toán cụ thể.
- Size/topping và `/kitchen-cancel` chưa có trên giao diện.
- Xóa bàn chỉ được khi còn hơn 30 bàn; dữ liệu mẫu có 2 bàn.
