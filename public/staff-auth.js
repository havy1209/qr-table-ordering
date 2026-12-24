// Tự gắn token đăng nhập vào mọi request /api của trang nhân viên
(function () {
  const originalFetch = window.fetch.bind(window);
  window.fetch = (url, options = {}) => {
    const token = window.getStaffToken && window.getStaffToken();
    if (token && typeof url === "string" && url.startsWith("/api/")) {
      const headers = new Headers(options.headers || {});
      if (!headers.has("Authorization")) headers.set("Authorization", "Bearer " + token);
      options = { ...options, headers };
    }
    return originalFetch(url, options);
  };
})();

// Đổi mật khẩu / khóa tài khoản: đăng xuất mọi trang đang dùng phiên cũ
let lastToken = "";
setInterval(async () => {
  const isReport = location.pathname === "/report.html";
  // Báo cáo đọc token từ bộ nhớ trình duyệt, tab khác có thể đã xóa trước
  const token = (window.getStaffToken && window.getStaffToken()) || (isReport ? lastToken : "");
  lastToken = token;
  if (!token) return;
  let res;
  try {
    res = await window.fetch("/api/admin/me", { headers: { Authorization: "Bearer " + token } });
  } catch (e) {
    return; // mất mạng thì giữ nguyên phiên
  }
  if (res.status !== 401) return;

  const wasAdmin =
    localStorage.getItem("admin_token") === token ||
    (isReport && new URLSearchParams(location.search).get("from") === "admin");
  [localStorage, sessionStorage].forEach((store) => {
    Object.keys(store).forEach((key) => {
      if ((store.getItem(key) || "").includes(token)) store.removeItem(key);
    });
  });
  if (wasAdmin) {
    localStorage.removeItem("admin_user");
    localStorage.removeItem("vres_admin_expires_at");
  }
  // Trang báo cáo không có form đăng nhập nên chuyển về trang đăng nhập
  if (isReport) {
    location.href = wasAdmin ? "/admin.html" : "/cashier.html";
  } else {
    location.reload();
  }
}, 5000);
