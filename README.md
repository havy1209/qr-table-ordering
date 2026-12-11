# HỆ THỐNG QUẢN LÝ BÀN & ĐẶT MÓN TẠI BÀN (QR TABLE ORDERING SYSTEM)
**Đồ án môn học / Khóa luận tốt nghiệp CNTT**
**Kiến trúc:** Node.js (Express), Socket.io (WebSocket), Clean Architecture, In-Memory / MySQL Ready.

---

## 🚀 HƯỚNG DẪN CÀI ĐẶT & CHẠY THỬ (VS CODE)

### 1. Cài đặt thư viện
Mở Terminal tại thư mục dự án trong VS Code:
```bash
npm install
```

### 2. Khởi chạy Server
```bash
npm start
```
Server sẽ chạy mặc định tại cổng `http://localhost:3000`.

---

## 📱 TRẢI NGHIỆM DEMO CÁC PHÂN HỆ

Mở song song 2 tab trình duyệt:
1. **Giao diện Khách hàng tại bàn (Mobile PWA):**
   - URL: `http://localhost:3000/diner.html`
   - Chức năng: Đặt món kèm ghi chú, xem giỏ hàng, nhận thông báo tiến độ món theo thời gian thực (Real-time), tạo mã thanh toán VietQR động.
2. **Màn hình Bếp KDS (Kitchen Display System):**
   - URL: `http://localhost:3000/kds.html`
   - Chức năng: Nhận vé món tức thì khi khách bấm đặt, chuông reo, đồng hồ đếm giờ, chuyển trạng thái "Đang nấu" -> "Sẵn sàng".

---

## 📂 CẤU TRÚC THƯ MỤC CHUẨN
- `public/`: Chứa giao diện web tĩnh phục vụ demo.
- `src/config/`: Cấu hình CSDL và Socket server.
- `src/middlewares/`: Middleware kiểm tra Token, phân quyền RBAC và Validation DTO.
- `src/modules/`: Phân chia module nghiệp vụ độc lập (Table, Menu, Order, Payment).
- `schema.sql`: Kịch bản tạo bảng CSDL quan hệ chuẩn hóa 100% theo SRS.
