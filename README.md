# VRes — Hệ thống đặt món tại bàn bằng QR

Khách gọi món bằng điện thoại; Bếp nhận món theo thời gian thực; Thu ngân xử lý thanh toán; Admin quản lý hoạt động của quán.

Công nghệ: Node.js, Express, Socket.IO, MySQL, JWT, Nodemailer, Cloudinary và VietQR. Giao diện viết bằng HTML, CSS và JavaScript thuần trong `public/`.

> Lưu ý: Đây là dự án đồ án/demo. Xem [Checklist trước khi vận hành thật](#checklist-trước-khi-vận-hành-thật) trước khi dùng với khách hàng hoặc dữ liệu production.

## Mục lục

- [Tính năng](#tính-năng)
- [Luồng nghiệp vụ](#luồng-nghiệp-vụ)
- [Cài đặt và chạy](#cài-đặt-và-chạy)
- [Hướng dẫn sử dụng](#hướng-dẫn-sử-dụng)
- [Demo nhanh](#demo-nhanh)
- [API và cấu trúc](#api-và-cấu-trúc)
- [Checklist trước khi vận hành thật](#checklist-trước-khi-vận-hành-thật)

## Tính năng

### Trang và quyền truy cập

- Trang chủ — `/`: hiển thị trạng thái server; không cần đăng nhập.
- Khách gọi món — `/diner.html/b/T01`: không cần đăng nhập.
- Bếp & Bar (KDS) — `/kds.html`: vai trò `ADMIN` hoặc `KITCHEN`.
- POS phục vụ — `/pos.html`: nhân viên.
- Thu ngân — `/cashier.html`: vai trò `ADMIN` hoặc `CASHIER`.
- Quản trị — `/admin.html`: vai trò `ADMIN`.
- Tạo/in mã QR — `/qr.html`: không cần đăng nhập.
- Báo cáo doanh thu — `/report.html`: vai trò `ADMIN` hoặc `CASHIER`.

### Khách hàng

- Quét QR vào đúng bàn, hoặc chọn bàn từ sơ đồ.
- Xem thực đơn theo danh mục, tìm món, xem số đã bán và món bán chạy.
- Giỏ hàng, ghi chú từng món, chọn Tại chỗ hoặc Mang về.
- Theo dõi trạng thái món theo thời gian thực.
- Hủy hoặc giảm số lượng món khi bếp chưa nhận nấu.
- Chat và gọi nhân viên.
- Áp mã giảm giá, báo trả tiền mặt hoặc tạo mã VietQR.
- Xem, in hóa đơn; gửi E-Receipt từ hóa đơn đã thanh toán bằng Gmail đúng định dạng @gmail.com và QR/token đúng bàn.
- Đánh giá bữa ăn và từng món.

### Bếp & Bar (KDS)

- Nhận món mới ngay, có âm báo.
- Chuyển trạng thái Chờ → Đang nấu → Sẵn sàng, đồng hồ đếm thời gian và cảnh báo trễ.
- Báo hết hàng hoặc mở bán lại món.

### POS phục vụ

- Sơ đồ bàn theo trạng thái.
- Chuyển bàn (bàn đích phải trống), gộp bàn (gộp chung hoặc giữ hóa đơn riêng).
- Tách hóa đơn theo món/số lượng, gộp nhiều hóa đơn cùng bàn.
- Chat trực tiếp với khách, xem lại tin nhắn trong 12 giờ.
- Nút Làm mới chỉ làm sạch khung chat trên POS hiện tại; chọn Xem lại lịch sử để tải lại tin nhắn trong 12 giờ gần nhất. Tin nhắn không bị xóa khỏi database.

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

## Luồng nghiệp vụ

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

Quy tắc cần biết

- Chỉ thanh toán được khi mọi món trong hóa đơn đã xong.
- Thu tiền mặt yêu cầu khách đã bấm báo thu tiền. Nếu sau đó gọi thêm món thì phải báo lại.
- Trạng thái bàn: `EMPTY` (trống), `OCCUPIED` (đang phục vụ), `BILLING` (chờ tính tiền).
- Trả hết hóa đơn, bàn được giữ đến khi khách làm mới hoặc rời trang.
- Số hóa đơn khách nhìn thấy được cấp riêng theo thứ tự; ID nội bộ vẫn dùng để liên kết dữ liệu và có thể không liên tục.
- Món đã có người đặt khi xóa sẽ chuyển vào Lưu trữ.

## Cài đặt và chạy

Yêu cầu: Node.js 18 trở lên, MySQL 8, MariaDB hoặc TiDB.

### Cơ sở dữ liệu

Chuẩn bị database MySQL/MariaDB có sẵn các bảng và dữ liệu cần thiết, rồi điền thông tin kết nối vào `.env`. Server tự tạo một số bảng và cột phụ (chat, đánh giá, thời gian nấu...) khi chạy.

> Quan trọng: Không chạy ứng dụng local với `.env` trỏ tới database production khi thử các thao tác ghi dữ liệu. Gọi món, thanh toán và chỉnh sửa dữ liệu sẽ tác động tới database được cấu hình.

File `sql.txt` là script dựng lại toàn bộ dữ liệu mẫu cho database test: script xóa 10 bảng trước khi tạo lại. Tạo database test `vres_db_test` trước khi chạy, hoặc sửa dòng `USE` thành đúng tên database test. Chỉ chạy trên database test có thể xóa; tuyệt đối không dùng trên production. Script tạo token QR mới khi chạy. Trước khi chạy, thay `REPLACE_WITH_BCRYPT_HASH` bằng hash bcrypt của mật khẩu test mới; mật khẩu của các tài khoản trong script sẽ là mật khẩu bạn dùng để tạo hash. Không dùng lại hash hoặc mật khẩu production. GitHub chỉ lưu file, không tự chạy SQL.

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

# VietQR: điền mã ngân hàng và số tài khoản nhận tiền thật
VIETQR_BANK_ID=
VIETQR_ACCOUNT_NO=
VIETQR_ACCOUNT_NAME=
VIETQR_WEBHOOK_SECRET=doi_chuoi_nay

# true: chỉ dùng demo; hiện nút giả lập thanh toán QR cho khách
# false: khách chuyển khoản thật, Thu ngân xác nhận nếu chưa cấu hình webhook ngân hàng
DEMO_MODE=false

# Email E-Receipt (bỏ trống thì email vẫn được lưu nhưng không gửi thư thật)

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
npm install
npm start       # chạy thường
npm run dev     # tự khởi động lại khi sửa code
```

Mở `http://localhost:3000`. Kiểm tra kết nối database tại `/api/health`.

### Tài khoản demo

> Mật khẩu dưới đây dành cho môi trường demo. Hãy đổi mật khẩu trước khi triển khai hoặc dùng tài khoản trên môi trường thật.

- Admin — tài khoản `admin`, mật khẩu `123456`.
- Thu ngân — tài khoản `cashier01`, mật khẩu `123456`.
- Bếp — tài khoản `kitchen01`, mật khẩu `123456`.
- Nhân viên — tài khoản `staff01`, mật khẩu `123456`.

Đổi hoặc cấp lại mật khẩu cho tài khoản trong Admin → Nhân sự.

## Hướng dẫn sử dụng

### Chuẩn bị bàn và mã QR

1. Mở `/qr.html` để tạo hoặc in mã QR bàn.
2. Đặt mã QR tương ứng tại bàn. Khách quét mã để vào đúng bàn và bắt đầu gọi món.

### Khách gọi món và thanh toán

1. Quét QR tại bàn, chọn món, số lượng và ghi chú nếu cần, rồi gửi đơn.
2. Theo dõi trạng thái món trên trang khách. Có thể hủy hoặc giảm món khi món còn chờ bếp xử lý.
3. Khi món đã sẵn sàng, chọn thanh toán tiền mặt hoặc VietQR.
4. Với tiền mặt, gửi yêu cầu để thu ngân xác nhận. Với VietQR, mở mã bằng ứng dụng ngân hàng và kiểm tra thông tin trước khi chuyển.
5. Trong cấu hình hiện tại, VietQR không tự báo giao dịch về web; thu ngân cần kiểm tra giao dịch và xác nhận trên trang Thu ngân.

### Bếp cập nhật món

1. Đăng nhập `/kds.html` bằng tài khoản có vai trò `KITCHEN`.
2. Chọn món đang chờ và cập nhật lần lượt sang Đang nấu rồi Sẵn sàng.
3. Nếu món tạm hết, dùng chức năng báo hết món; khi có lại thì mở bán lại.

### POS chuyển, gộp bàn và tách hóa đơn

1. Đăng nhập `/pos.html`, chọn bàn cần thao tác.
2. Dùng Chuyển bàn để chuyển sang bàn trống; dùng Gộp bàn để nhập bàn hoặc chuyển hóa đơn sang bàn khác.
3. Dùng Tách hóa đơn để chọn món hoặc số lượng cần tách; dùng Gộp hóa đơn để nhập các hóa đơn cùng bàn.
4. Xem lại bàn và hóa đơn sau khi xác nhận thao tác.
5. Nếu gộp bàn theo kiểu giữ riêng hóa đơn, từng hóa đơn giữ trạng thái màu của mình. Khách đang mở bàn nguồn sẽ được yêu cầu quét QR ở bàn đích; khách ở bàn đích sẽ thấy hóa đơn được cập nhật.

### Thu ngân nhận thanh toán

1. Đăng nhập `/cashier.html`, chọn bàn và hóa đơn cần thu.
2. Với tiền mặt, chỉ xác nhận sau khi đã nhận tiền.
3. Với VietQR, tạo mã cho hóa đơn; kiểm tra giao dịch trong ứng dụng ngân hàng rồi mới xác nhận trên web.
4. Sau khi xác nhận thanh toán, có thể xem/in hóa đơn hoặc gửi lại E-Receipt nếu đã cấu hình email.

### Gửi E-Receipt từ trang khách

1. Mở hóa đơn đã thanh toán, chọn Gửi E-Receipt và nhập Gmail đúng định dạng @gmail.com.
2. Email được lưu vào hóa đơn; trang Thu ngân đang mở sẽ nhận cập nhật.
3. Nếu SMTP chưa cấu hình, trang báo mô phỏng đã gửi; email vẫn được lưu.

### Màu hóa đơn ở trang Thu ngân

- Vàng: còn món chưa làm xong.
- Xanh: đã xong hết món, chưa báo tính tiền hoặc cần báo lại.
- Đỏ: đã xong hết món và khách đã báo trả tiền mặt.

- Đỏ → tách món: hóa đơn gốc giữ Đỏ, hóa đơn mới Xanh.
- Xanh → tách món: cả hai hóa đơn Xanh.
- Vàng → tách món: hóa đơn còn món chưa xong là Vàng; hóa đơn đã xong hết là Xanh.
- Đỏ → gọi thêm món: chuyển sang Vàng.
- Đỏ → Vàng → bếp làm xong: chuyển sang Xanh; khách cần báo tính tiền lại.
- Đỏ → Vàng → tách món Vàng đi: hóa đơn gốc Xanh, hóa đơn mới Vàng.
- Gộp Đỏ + Đỏ: hóa đơn gộp Đỏ.
- Gộp Đỏ + Vàng: hóa đơn gộp Vàng.
- Gộp Đỏ + Xanh → tách tiếp: hóa đơn Xanh và khách cần báo tính tiền lại.
- Gộp bàn, giữ riêng hóa đơn: mỗi hóa đơn giữ nguyên màu.

### Admin quản lý

- Món ăn & Danh mục: thêm hoặc sửa món, danh mục và trạng thái còn/hết món. Tải ảnh lên cần cấu hình Cloudinary.
- Bàn: quản lý bàn và tạo lại mã QR khi cần.
- Voucher: tạo, sửa, bật/tắt và kiểm tra hạn sử dụng trước khi demo.
- Nhân sự: tạo/cập nhật tài khoản, phân quyền và cấp lại mật khẩu.
- Đánh giá: xem đánh giá và phản hồi khách.

### Xem báo cáo

Mở `/report.html` bằng tài khoản `ADMIN` hoặc `CASHIER`, chọn khoảng ngày, ca và phương thức thanh toán để lọc doanh thu.

## Demo nhanh

> Chỉ chạy thử trên database demo/test. Không xác nhận thanh toán thật khi làm theo hướng dẫn này.

1. Mở `/kds.html` (đăng nhập `kitchen01`) và `/cashier.html` (`cashier01`).
2. Mở `/diner.html/b/T01`, chọn món và gửi đơn.
3. Ở KDS, chuyển món sang Đang nấu rồi Sẵn sàng.
4. Ở trang khách, áp mã `VRES20` (giảm 10%, tối đa 20.000đ, đơn từ 50.000đ, hết hạn 31/12/2027) rồi báo trả tiền mặt.
5. Ở Thu ngân, xác nhận thu tiền.
6. Vào `/report.html` xem doanh thu.

Để quét QR bằng điện thoại, mở `/qr.html` qua địa chỉ IP trong mạng LAN (vd `http://192.168.1.10:3000/qr.html`), không dùng `localhost`. Ảnh QR có thể cần Internet.

## API và cấu trúc

### API chính

- Đăng nhập: `POST /api/admin/login`, `GET /api/admin/me`
- Quản trị: `/api/admin/dashboard`, `/users`, `/staff`, `/vouchers`, `/reviews` (các đường dẫn sau nằm dưới `/api/admin`)
- Thực đơn:
  - `GET/POST /api/menu`, `PUT/DELETE /api/menu/:id`, `PATCH /api/menu/:id/availability`
  - `/api/menu/categories`, `/api/menu/archived`, `POST /api/menu/upload-image`
- Bàn:
  - `GET/POST /api/table`, `GET /api/table/:id/session`, `POST /api/table/transfer`
  - `/merge`, `/split-bill`, `/merge-bills`, `/:id/regenerate-qr`
- Đơn món: `POST /api/orders/submit`, `GET /api/orders/active`, `POST /api/orders/cancel-item`, `/kitchen-cancel`
- Thanh toán:
  - `POST /api/payment/apply-voucher`, `/request-cash`, `/vietqr`, `/counter-checkout`, `/force-confirm`, `/vietqr-webhook`
  - `GET /api/payment/ereceipt/history`, `/ereceipt/:billId`
- Báo cáo: `GET /api/reports/revenue?from=&to=&shift=&payment_method=`

API cần đăng nhập dùng header `Authorization: Bearer <token>`.

- JWT có thời hạn 12 giờ ở máy chủ.
- Các giao diện Admin, Bếp, POS và Thu ngân tự kết thúc phiên sau 8 giờ.
- Khi đăng xuất hoặc hết phiên, giao diện xóa token đã lưu trong trình duyệt. JWT không được lưu ở máy chủ để xóa trực tiếp.
- Khóa phiên trên trình duyệt: Admin `admin_token`, Bếp `kds_token`, POS `pos_token`, Thu ngân `cashier_token`.
- Để thử màn hình hết phiên Admin, xóa `admin_token` trong Local Storage của đúng domain rồi tải lại trang. Ứng dụng chuyển về màn hình đăng nhập và hiện thông báo “Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.” Việc này chỉ đăng xuất trình duyệt hiện tại, không thu hồi JWT ở máy chủ.

### Socket.IO

- Client gửi: `join:room`, `diner:join`, `kds:update_status`, `chat:send_message`, `chat:history`.
- Server phát: `kds:new_order`, `order:status_updated`, `table:updated`, `payment:success`, `payment:cash_requested`, `menu:updated`, `chat:receive_message`.

### Cấu trúc thư mục

```
├── server.js              # Khởi tạo server, gắn route, trang chủ
├── public/                # Giao diện web, ảnh trong uploads/
└── src/
    ├── config/            # database, socket, cloudinary
    ├── middlewares/       # JWT, phân quyền, kiểm tra đơn
    └── modules/           # admin, menu, table, order, payment, report
```

### Phân quyền

- Chuyển, gộp, tách bàn: `ADMIN`, `CASHIER`.
- Xác nhận đã nhận tiền: `ADMIN`, `CASHIER` (trừ khi `DEMO_MODE=true`).
- Xem báo cáo doanh thu: `ADMIN`, `CASHIER`.
- Cập nhật món, báo hết món: `ADMIN`, `KITCHEN`.
- Webhook VietQR: yêu cầu chữ ký HMAC hợp lệ và đủ số tiền.

Đổi mật khẩu hoặc khóa tài khoản khiến máy chủ từ chối token cũ. Các trang phát hiện việc này, xóa token liên quan khỏi trình duyệt và yêu cầu đăng nhập lại trong vài giây.

Khi `NODE_ENV=production`, server không khởi động nếu thiếu `JWT_SECRET`.

## Checklist trước khi vận hành thật

- `GET /api/table` công khai và trả về `qr_token` của mọi bàn.
- Gọi món, báo thu tiền chưa bắt buộc token bàn.
- Phòng Socket.io và gửi chat chưa xác thực.
- Webhook chưa theo định dạng của một cổng thanh toán cụ thể.
- Size/topping và `/kitchen-cancel` chưa có trên giao diện.
- Xóa bàn chỉ được khi còn hơn 30 bàn; dữ liệu mẫu có 2 bàn.
